// Imports endurance activities from a Strava bulk export (Settings -> My
// Account -> Download or Delete Your Account -> Request your archive).
//
//   node scripts/import-strava-export.mjs <export-dir-or-csv>            # dry run
//   node scripts/import-strava-export.mjs <export-dir-or-csv> --commit   # write
//
// Flags:
//   --commit            actually write (default is a dry run that reports only)
//   --profile=<key>      profileKey to own the rows (default "default")
//   --enrich             on an adopted row, fill fields that are NULL today
//                        (elevation, duration). Never overwrites a real value.
//   --details-only       only fill stravaData on rows already imported; no
//                        inserts, no adoptions
//   --distance=auto|mi|km|m     override unit detection
//   --elevation=auto|ft|m
//   --date-tz=utc|local  how to read "Activity Date" (default utc, which is
//                        what Strava exports; the names Strava generates
//                        -- "Lunch Walk" -- are local and confirm it)
//   --tz=<IANA>          the local zone for that reading (default America/New_York)
//   --match-dist=<frac>  distance tolerance when adopting (default 0.15)
//   --since=YYYY-MM-DD   ignore activities before this date (app-local)
//   --until=YYYY-MM-DD   ignore activities after this date
//
// Outcomes per activity, which is what keeps re-runs from doubling:
//   SKIP    stravaActivityId already on a row, detail already stored
//   DETAIL  already imported, but stravaData is still empty -> fill it (and
//           append the Strava description to the importer's own auto-note)
//   ADOPT   a hand-logged row for the same day/type/distance exists -> stamp
//           the id onto it so the next run sees SKIP
//   INSERT  genuinely new -> create the row
//
// Snowboard and AlpineSki land on the snowboarding/skiing sport routines with
// runs / vertical / distance in sportData.extras, never in distanceMi (which
// would count ride miles as on-foot miles). Strava's "Elevation Gain" on a
// snow day is the lift ride up; vertical is "Elevation Loss".
//
// Everything else goes in RoutineLog.stravaData, including what is derived
// from the activity's GPX: a simplified route, mile splits for on-foot
// activities, and individual runs split out of a snow day.
//
// Units are not guessed. Strava has shipped several shapes of activities.csv
// and they disagree on km vs miles and metres vs feet, so the importer
// calibrates against activities already in the DB for the same dates and
// refuses to write if it cannot work out the scale.

import "dotenv/config";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, basename, dirname } from "node:path";
import { gunzipSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "../generated/prisma/index.js";

const prisma = new PrismaClient();

const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith("--"));
const COMMIT = args.includes("--commit");
const ENRICH = args.includes("--enrich");
const DETAILS_ONLY = args.includes("--details-only");
const flag = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const PROFILE = flag("profile", "default");
const TZ = flag("tz", "America/New_York");
const DATE_TZ = flag("date-tz", "utc");
const DIST_UNIT = flag("distance", "auto");
const ELEV_UNIT = flag("elevation", "auto");
const MATCH_DIST = Number(flag("match-dist", "0.15"));
const SINCE = flag("since", null);
const UNTIL = flag("until", null);

if (!target) {
  console.error("usage: node scripts/import-strava-export.mjs <export-dir-or-csv> [--commit]");
  process.exit(1);
}

const ENDURANCE_ROUTINE = "endurance-synthetic";
const MI_PER_KM = 0.621371;
const FT_PER_M = 3.28084;
const M_PER_MI = 1609.344;
const MPH_PER_MPS = 2.23694;
const ROUTE_POINTS = 300;

const SNOW_TYPES = {
  snowboard: { routineId: "sports-snowboarding-synthetic", sport: "snowboarding" },
  alpineski: { routineId: "sports-skiing-synthetic", sport: "skiing" },
};

// ---------------------------------------------------------------- csv

/** Strava activity names contain commas, quotes and the occasional newline,
 *  so this is a real parser rather than a split on ",". */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === ",") { row.push(cell); cell = ""; continue; }
    if (ch === "\r") continue;
    if (ch === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; continue; }
    cell += ch;
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim()));
}

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");

/** Returns every column index whose header matches one of the aliases.
 *  Strava repeats "Distance" and "Elapsed Time" with different units, so the
 *  caller gets all of them and calibration decides which one is real. */
function columnsFor(header, aliases) {
  const want = aliases.map(norm);
  const out = [];
  header.forEach((h, i) => { if (want.includes(norm(h))) out.push(i); });
  return out;
}

function findCsv(path) {
  const st = statSync(path);
  if (!st.isDirectory()) return path;
  const stack = [path];
  const found = [];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      let s;
      try { s = statSync(full); } catch { continue; }
      if (s.isDirectory()) stack.push(full);
      else if (/^activities\.csv$/i.test(entry)) found.push(full);
    }
  }
  if (!found.length) throw new Error(`no activities.csv found under ${path}`);
  return found[0];
}

// ---------------------------------------------------------------- dates

function tzOffsetMs(ts, tz) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hour12: false,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    })
      .formatToParts(new Date(ts))
      .filter((p) => p.type !== "literal")
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
  return asUtc - ts;
}

/** Wall-clock in a named zone -> the UTC instant. Two passes because the
 *  offset depends on the instant we are still solving for. */
function wallTimeToUtc(y, mo, d, h, mi, s, tz) {
  const naive = Date.UTC(y, mo - 1, d, h, mi, s);
  let ts = naive;
  for (let i = 0; i < 2; i++) ts = naive - tzOffsetMs(ts, tz);
  return new Date(ts);
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Strava has used "Nov 15, 2026, 1:00:00 PM", "2026-11-15 17:00:00" and
 *  "15 Nov 2026, 13:00:00" across export vintages. */
function parseStravaDate(raw) {
  const s = String(raw).trim();
  if (!s) return null;
  let y, mo, d, h = 0, mi = 0, sec = 0;

  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (m) { [, y, mo, d, h, mi, sec] = m.map(Number); sec ||= 0; }

  if (y === undefined) {
    m = s.match(/^([A-Za-z]{3,})\s+(\d{1,2}),?\s+(\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?/);
    if (m) {
      mo = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1;
      d = +m[2]; y = +m[3]; h = +m[4]; mi = +m[5]; sec = +(m[6] ?? 0);
      if (m[7]) {
        const pm = /p/i.test(m[7]);
        if (pm && h < 12) h += 12;
        if (!pm && h === 12) h = 0;
      }
    }
  }

  if (y === undefined) {
    m = s.match(/^(\d{1,2})\s+([A-Za-z]{3,})\s+(\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (m) {
      d = +m[1]; mo = MONTHS.indexOf(m[2].slice(0, 3).toLowerCase()) + 1;
      y = +m[3]; h = +m[4]; mi = +m[5]; sec = +(m[6] ?? 0);
    }
  }

  if (y === undefined || !mo) return null;
  return DATE_TZ === "utc"
    ? new Date(Date.UTC(y, mo - 1, d, h, mi, sec))
    : wallTimeToUtc(y, mo, d, h, mi, sec, TZ);
}

const ymdInTz = (date, tz) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);

// ---------------------------------------------------------------- gpx

/** Strava ships .gpx (sometimes gzipped); FIT/TCX uploads are skipped. */
function readTrack(file) {
  if (!file || !existsSync(file)) return null;
  let xml;
  if (/\.gpx$/i.test(file)) xml = readFileSync(file, "utf8");
  else if (/\.gpx\.gz$/i.test(file)) xml = gunzipSync(readFileSync(file)).toString("utf8");
  else return null;
  const pts = [];
  const re = /<trkpt\b([^>]*)>([\s\S]*?)<\/trkpt>/g;
  let m;
  while ((m = re.exec(xml))) {
    const lat = /lat="([-\d.]+)"/.exec(m[1]);
    const lon = /lon="([-\d.]+)"/.exec(m[1]);
    const ele = /<ele>([-\d.]+)<\/ele>/.exec(m[2]);
    const time = /<time>([^<]+)<\/time>/.exec(m[2]);
    if (!lat || !lon) continue;
    pts.push({ lat: +lat[1], lon: +lon[1], ele: ele ? +ele[1] : null, t: time ? Date.parse(time[1]) / 1000 : null });
  }
  return pts.length >= 2 ? pts : null;
}

function haversineM(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

const round = (v, places) => Math.round(v * 10 ** places) / 10 ** places;

/** GPS altitude jitters by metres point to point; a ±2-point mean keeps
 *  per-mile gain and run detection from counting noise as climbing. */
function smoothElevation(pts) {
  return pts.map((_, i) => {
    let sum = 0, n = 0;
    for (let j = Math.max(0, i - 2); j <= Math.min(pts.length - 1, i + 2); j++) {
      if (pts[j].ele != null) { sum += pts[j].ele; n++; }
    }
    return n ? sum / n : null;
  });
}

function climbBetween(ele, a, b) {
  let gain = 0, loss = 0;
  for (let i = a + 1; i <= b; i++) {
    if (ele[i] == null || ele[i - 1] == null) continue;
    const d = ele[i] - ele[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  return { gainFt: Math.round(gain * FT_PER_M), lossFt: Math.round(loss * FT_PER_M) };
}

/** Standing still, GPS wanders ~0.5 m/s point to point; a 4-point span
 *  averages that out before the moving test. */
function movingSecBetween(pts, cum, a, b) {
  let sec = 0;
  for (let i = a + 1; i <= b; i++) {
    const dt = pts[i].t != null && pts[i - 1].t != null ? pts[i].t - pts[i - 1].t : 0;
    if (dt <= 0) continue;
    const lo = Math.max(0, i - 2), hi = Math.min(pts.length - 1, i + 2);
    const span = pts[hi].t != null && pts[lo].t != null ? pts[hi].t - pts[lo].t : 0;
    const mps = span > 0 ? (cum[hi] - cum[lo]) / span : 0;
    if (mps >= 0.6) sec += dt;
  }
  return sec;
}

/** Top speed over a 4-point span so a single GPS jump can't post 90 mph. */
function topMphBetween(pts, cum, a, b) {
  let top = 0;
  for (let i = Math.max(a, 2); i <= Math.min(b, pts.length - 3); i++) {
    const t0 = pts[i - 2].t, t1 = pts[i + 2].t;
    if (t0 == null || t1 == null || t1 <= t0) continue;
    const mph = ((cum[i + 2] - cum[i - 2]) / (t1 - t0)) * MPH_PER_MPS;
    if (mph < 80 && mph > top) top = mph;
  }
  return top ? round(top, 1) : null;
}

/** Descents of at least 150 ft between lift rides, found with 30 m of
 *  hysteresis so a flat traverse or a short uphill skate doesn't split a run. */
function snowRuns(pts, cum, ele) {
  const H = 30, MIN_DROP = 45;
  const runs = [];
  let peak = -1, trough = -1, descending = false;
  const close = () => {
    if (peak >= 0 && trough > peak && ele[peak] - ele[trough] >= MIN_DROP) {
      const sec = pts[trough].t != null && pts[peak].t != null ? Math.round(pts[trough].t - pts[peak].t) : null;
      runs.push({
        startSec: pts[peak].t != null && pts[0].t != null ? Math.round(pts[peak].t - pts[0].t) : null,
        sec,
        verticalFt: Math.round((ele[peak] - ele[trough]) * FT_PER_M),
        distanceMi: round((cum[trough] - cum[peak]) / M_PER_MI, 2),
        topMph: topMphBetween(pts, cum, peak, trough),
      });
    }
  };
  for (let i = 0; i < pts.length; i++) {
    if (ele[i] == null) continue;
    if (!descending) {
      if (peak < 0 || ele[i] > ele[peak]) peak = i;
      else if (ele[i] <= ele[peak] - H) { descending = true; trough = i; }
    } else if (ele[i] < ele[trough]) {
      trough = i;
    } else if (ele[i] >= ele[trough] + H) {
      close();
      descending = false;
      peak = i;
      trough = -1;
    }
  }
  if (descending) close();
  return runs;
}

/** officialM: Strava's own distance. Raw GPS jitter reads a few percent long,
 *  so on-foot tracks are scaled to it and the splits add up to the real total. */
function analyzeTrack(pts, isSnow, officialM, officialMovingSec) {
  let cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + haversineM(pts[i - 1], pts[i]));
  if (!isSnow && officialM > 0 && cum[cum.length - 1] > 0) {
    const k = officialM / cum[cum.length - 1];
    cum = cum.map((c) => c * k);
  }
  const total = cum[cum.length - 1];
  const ele = smoothElevation(pts);

  const route = [];
  const step = Math.max(total / ROUTE_POINTS, 5);
  let next = 0;
  for (let i = 0; i < pts.length; i++) {
    if (cum[i] < next && i !== pts.length - 1) continue;
    route.push([round(pts[i].lat, 5), round(pts[i].lon, 5), ele[i] == null ? null : Math.round(ele[i] * FT_PER_M)]);
    next = cum[i] + step;
  }

  const out = { trackPoints: pts.length, route };
  if (isSnow) {
    out.snowRuns = snowRuns(pts, cum, ele);
    return out;
  }

  const splits = [];
  let start = 0, mark = M_PER_MI;
  const split = (a, b) => ({
    mi: round((cum[b] - cum[a]) / M_PER_MI, 2),
    movingSec: movingSecBetween(pts, cum, a, b),
    ...climbBetween(ele, a, b),
  });
  for (let i = 1; i < pts.length; i++) {
    while (cum[i] >= mark) {
      splits.push(split(start, i));
      start = i;
      mark += M_PER_MI;
    }
  }
  if ((total - cum[start]) / M_PER_MI >= 0.05) splits.push(split(start, pts.length - 1));
  const rawMoving = splits.reduce((a, x) => a + x.movingSec, 0);
  const k = officialMovingSec > 0 && rawMoving > 0 ? officialMovingSec / rawMoving : 1;
  for (const x of splits) x.movingSec = Math.round(x.movingSec * k);
  if (splits.length) out.splits = splits;
  return out;
}

// ---------------------------------------------------------------- types

// Strava has one "Run" and one "Swim"; this app splits each into six and three.
// These point at the type the existing rows actually use, so an import lands in
// the same bucket the charts and rungs already read.
const TYPE_MAP = {
  walk: "actype_walk",
  hike: "actype_hike",
  run: "actype_easy_run",
  trailrun: "actype_trail_run",
  virtualrun: "actype_easy_run",
  ride: "actype_bike",
  virtualride: "actype_bike",
  ebikeride: "actype_bike",
  mountainbikeride: "actype_mtb",
  gravelride: "actype_gravel_bike",
  swim: "actype_pool_swim",
  openwaterswim: "actype_ows",
  rowing: "actype_row",
  kayaking: "actype_row",
  snowboard: null,
  alpineski: null,
  workout: null,
  weighttraining: null,
};

const num = (v) => {
  if (v === undefined || v === null) return null;
  const n = Number(String(v).replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? n : null;
};

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Picks which repeated column holds the value and what unit it is in, by
 *  comparing against rows already in the DB for the same dates. */
function calibrate(label, candidates, rows, dbByDay, dbField, scales) {
  const results = [];
  for (const col of candidates) {
    const ratios = [];
    for (const r of rows) {
      if (!r.date) continue;
      const day = ymdInTz(r.date, TZ);
      const existing = (dbByDay.get(day) ?? []).filter((e) => e[dbField] != null && e[dbField] > 0);
      const raw = num(r.cells[col]);
      if (!existing.length || raw == null || raw <= 0) continue;
      for (const e of existing) ratios.push(raw / e[dbField]);
    }
    if (!ratios.length) continue;
    const med = median(ratios);
    for (const [unit, factor] of Object.entries(scales)) {
      // factor converts the source unit into ours, so a correct guess puts
      // med * factor at 1.
      const err = Math.abs(med * factor - 1);
      results.push({ col, unit, factor, med, err, n: ratios.length });
    }
  }
  results.sort((a, b) => a.err - b.err);
  const best = results[0];
  if (!best || best.err > 0.12) {
    return { col: candidates[0] ?? null, unit: null, factor: null, confident: false, tried: results.slice(0, 4), label };
  }
  return { ...best, confident: true, label };
}

// ---------------------------------------------------------------- main

const csvPath = findCsv(target);
const rowsRaw = parseCsv(readFileSync(csvPath, "utf8"));
const header = rowsRaw[0];
const body = rowsRaw.slice(1);

const iId = columnsFor(header, ["Activity ID", "id"])[0];
const iDate = columnsFor(header, ["Activity Date", "start_date", "start_date_local", "date"])[0];
const iName = columnsFor(header, ["Activity Name", "name"])[0];
const iType = columnsFor(header, ["Activity Type", "type", "sport_type"])[0];
const distCols = columnsFor(header, ["Distance", "distance"]);
const elevCols = columnsFor(header, ["Elevation Gain", "total_elevation_gain", "Elevation Gain (m)"]);
const movCols = columnsFor(header, ["Moving Time", "moving_time"]);
const elapCols = columnsFor(header, ["Elapsed Time", "elapsed_time"]);

if (iId === undefined || iDate === undefined || iType === undefined || !distCols.length) {
  console.error(`\nCould not find the columns I need in ${csvPath}`);
  console.error(`header was:\n  ${header.join(" | ")}`);
  console.error(`\nfound: id=${iId} date=${iDate} type=${iType} distance=[${distCols}]`);
  process.exit(1);
}

const parsed = body.map((cells) => ({
  cells,
  id: String(cells[iId] ?? "").trim(),
  date: parseStravaDate(cells[iDate]),
  name: iName !== undefined ? String(cells[iName] ?? "").trim() : "",
  rawType: iType !== undefined ? String(cells[iType] ?? "").trim() : "",
})).filter((r) => r.id && r.date);

// Existing endurance rows, keyed by local day, for calibration and adoption.
const dbRows = await prisma.$queryRawUnsafe(
  `SELECT id, "performedAt", "distanceMi", "durationSec", "elevationGainFt", "activityTypeId", "stravaActivityId", notes
   FROM "RoutineLog" WHERE "profileKey" = $1 AND "activityTypeId" IS NOT NULL
   ORDER BY "performedAt"`, PROFILE);
const dbByDay = new Map();
for (const r of dbRows) {
  const day = ymdInTz(r.performedAt, TZ);
  if (!dbByDay.has(day)) dbByDay.set(day, []);
  dbByDay.get(day).push(r);
}
const stampedRows = await prisma.$queryRawUnsafe(
  `SELECT id, "stravaActivityId", notes, ("stravaData" IS NOT NULL) AS "hasDetail"
   FROM "RoutineLog" WHERE "profileKey" = $1 AND "stravaActivityId" IS NOT NULL`, PROFILE);
const stampedById = new Map(stampedRows.map((r) => [r.stravaActivityId, r]));

const snowRoutineIds = Object.values(SNOW_TYPES).map((t) => t.routineId);
const existingSnowRoutines = new Set((await prisma.$queryRawUnsafe(
  `SELECT id FROM "Routine" WHERE id = ANY($1::text[])`, snowRoutineIds)).map((r) => r.id));
const snowRows = await prisma.$queryRawUnsafe(
  `SELECT id, "routineId", "performedAt", "durationSec", "sportData", "stravaActivityId"
   FROM "RoutineLog" WHERE "profileKey" = $1 AND "routineId" = ANY($2::text[])`, PROFILE, snowRoutineIds);
const snowByDay = new Map();
for (const r of snowRows) {
  const day = ymdInTz(r.performedAt, TZ);
  if (!snowByDay.has(day)) snowByDay.set(day, []);
  snowByDay.get(day).push(r);
}
const snowSpots = await prisma.$queryRawUnsafe(
  `SELECT id, name, latitude, longitude FROM "ActivitySpot"
   WHERE "activitySlug" IN ('snowboarding', 'skiing') AND latitude IS NOT NULL AND longitude IS NOT NULL`);
function nearestSnowSpot(start) {
  if (!start) return null;
  let best = null;
  for (const sp of snowSpots) {
    const d = haversineM({ lat: start[0], lon: start[1] }, { lat: sp.latitude, lon: sp.longitude });
    if (d <= 8000 && (!best || d < best.d)) best = { ...sp, d };
  }
  return best;
}

const families = await prisma.$queryRawUnsafe(`SELECT id, "familyId" FROM "ActivityType"`);
const familyOf = new Map(families.map((f) => [f.id, f.familyId]));

const dist = DIST_UNIT === "auto"
  ? calibrate("distance", distCols, parsed, dbByDay, "distanceMi", { mi: 1, km: MI_PER_KM, m: MI_PER_KM / 1000 })
  : { col: distCols[0], unit: DIST_UNIT, factor: { mi: 1, km: MI_PER_KM, m: MI_PER_KM / 1000 }[DIST_UNIT], confident: true, label: "distance" };

const elev = elevCols.length
  ? (ELEV_UNIT === "auto"
      ? calibrate("elevation", elevCols, parsed, dbByDay, "elevationGainFt", { ft: 1, m: FT_PER_M })
      : { col: elevCols[0], unit: ELEV_UNIT, factor: { ft: 1, m: FT_PER_M }[ELEV_UNIT], confident: true, label: "elevation" })
  : { col: null, unit: null, factor: null, confident: true, label: "elevation" };

// Durations are always seconds in every export seen, so no calibration — but
// prefer moving time, which is what the existing rows hold.
const durCol = movCols[0] ?? elapCols[0] ?? null;

console.log(`\nfile:     ${csvPath}`);
console.log(`rows:     ${parsed.length} activities parsed of ${body.length} lines`);
console.log(`profile:  ${PROFILE}`);
console.log(`dates:    read as ${DATE_TZ === "utc" ? "UTC" : TZ} wall time`);
console.log(`columns:  distance="${header[dist.col]}"[${dist.col}]${elev.col != null ? ` elevation="${header[elev.col]}"[${elev.col}]` : " elevation=(none)"}${durCol != null ? ` duration="${header[durCol]}"[${durCol}]` : " duration=(none)"}`);
console.log(`units:    distance=${dist.unit ?? "UNKNOWN"}${dist.confident ? "" : " (NOT CONFIDENT)"}  elevation=${elev.unit ?? (elev.col == null ? "n/a" : "UNKNOWN")}${elev.confident ? "" : " (NOT CONFIDENT)"}`);

if (!dist.confident) {
  console.error(`\nAborting: could not establish the distance unit.`);
  console.error(`Best attempts (err is distance from a perfect 1.0 match against rows already in the DB):`);
  for (const t of dist.tried) console.error(`   col="${header[t.col]}" as ${t.unit}: median ratio ${t.med.toFixed(4)} -> err ${t.err.toFixed(4)} over ${t.n} overlaps`);
  console.error(`\nPass --distance=mi|km|m to say which it is.`);
  process.exit(1);
}

// A 0 in this export means "no sensor for it" far more often than it means a
// true zero — a walk with no barometer reports 0.0 elevation gain. Writing
// that over a NULL would turn "unknown" into a claim.
const nz = (v) => (v == null || v === 0 ? null : v);
const toMi = (raw) => nz(raw == null ? null : Math.round(raw * dist.factor * 100) / 100);
const toFt = (raw) => nz(raw == null || elev.factor == null ? null : Math.round(raw * elev.factor));

// The detail block of activities.csv is SI throughout (m, m/s, s). Distance and
// elevation gain are calibrated above; these ride on the same elevation factor.
const col = (...aliases) => columnsFor(header, aliases)[0];
const DETAIL_COLS = {
  description: col("Activity Description", "description"),
  privateNote: col("Activity Private Note", "private_note"),
  gear: col("Activity Gear", "gear"),
  file: col("Filename", "filename"),
  maxSpeed: col("Max Speed", "max_speed"),
  avgSpeed: col("Average Speed", "average_speed"),
  elevLoss: col("Elevation Loss"),
  elevLow: col("Elevation Low", "elev_low"),
  elevHigh: col("Elevation High", "elev_high"),
  maxGrade: col("Max Grade"),
  steps: col("Total Steps"),
  rpe: col("Perceived Exertion"),
  gradeAdjusted: col("Grade Adjusted Distance"),
  runs: col("Number of Runs"),
  uphillSec: col("Uphill Time"),
  downhillSec: col("Downhill Time"),
  otherSec: col("Other Time"),
  downhillDist: col("Downhill Distance"),
};
const moving = movCols[movCols.length - 1];
const elapsed = elapCols[elapCols.length - 1];
const exportDir = dirname(csvPath);

const cellNum = (r, i) => (i === undefined || String(r.cells[i] ?? "").trim() === "" ? null : num(r.cells[i]));
const cellText = (r, i) => (i === undefined ? null : String(r.cells[i] ?? "").trim() || null);
const metresToMi = (m) => nz(m == null ? null : round(m / M_PER_MI, 2));
const metresToFt = (m) => (m == null || elev.factor == null ? null : Math.round(m * elev.factor));

let tracksRead = 0, tracksMissing = 0;
function stravaDetails(r, isSnow) {
  const n = (k) => cellNum(r, DETAIL_COLS[k]);
  const mph = (v) => nz(v == null ? null : round(v * MPH_PER_MPS, 1));
  const out = {
    v: 1,
    name: r.name || null,
    type: r.rawType,
    description: cellText(r, DETAIL_COLS.description),
    privateNote: cellText(r, DETAIL_COLS.privateNote),
    gear: cellText(r, DETAIL_COLS.gear),
    movingSec: nz(cellNum(r, moving)),
    elapsedSec: nz(cellNum(r, elapsed)),
    maxSpeedMph: mph(n("maxSpeed")),
    avgSpeedMph: mph(n("avgSpeed")),
    elevLossFt: nz(metresToFt(n("elevLoss"))),
    elevHighFt: metresToFt(n("elevHigh")),
    elevLowFt: metresToFt(n("elevLow")),
    maxGradePct: nz(n("maxGrade")),
    steps: nz(n("steps")),
    perceivedExertion: nz(n("rpe")),
    gradeAdjustedMi: metresToMi(n("gradeAdjusted")),
  };
  if (isSnow) {
    out.snow = Object.fromEntries(Object.entries({
      runs: nz(n("runs")),
      verticalFt: out.elevLossFt,
      downhillMi: metresToMi(n("downhillDist")),
      downhillSec: nz(n("downhillSec")),
      uphillSec: nz(n("uphillSec")),
      otherSec: nz(n("otherSec")),
    }).filter(([, v]) => v != null));
  }
  const rel = cellText(r, DETAIL_COLS.file);
  const pts = rel ? readTrack(join(exportDir, rel)) : null;
  const officialMi = toMi(num(r.cells[dist.col]));
  if (pts) { tracksRead++; Object.assign(out, analyzeTrack(pts, isSnow, officialMi ? officialMi * M_PER_MI : 0, out.movingSec ?? 0)); out.start = [round(pts[0].lat, 4), round(pts[0].lon, 4)]; }
  else if (rel) tracksMissing++;
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v != null));
}

const autoNote = (name) => (name ? `Imported from Strava: ${name}` : "Imported from Strava");
const noteWith = (name, description) => (description ? `${autoNote(name)}\n\n${description}` : autoNote(name));

const decisions = [];
// A hand-logged row can only be adopted once per run: two Strava activities on
// the same day at the same distance would otherwise both stamp it, and the
// unique index means the second write silently replaces the first.
const claimed = new Set();
for (const r of parsed) {
  const typeKey = norm(r.rawType);
  const snow = SNOW_TYPES[typeKey] ?? null;
  const activityTypeId = TYPE_MAP[typeKey];
  if (!snow && activityTypeId === undefined) { decisions.push({ r, kind: "UNMAPPED", why: `unknown Strava type "${r.rawType}"` }); continue; }
  if (!snow && activityTypeId === null) { decisions.push({ r, kind: "IGNORED", why: `"${r.rawType}" is not an endurance type here` }); continue; }
  if (snow && !existingSnowRoutines.has(snow.routineId)) { decisions.push({ r, kind: "IGNORED", why: `add ${snow.sport} as a sport in the app first` }); continue; }

  const rangeDay = ymdInTz(r.date, TZ);
  if (SINCE && rangeDay < SINCE) { decisions.push({ r, kind: "OUT_OF_RANGE", why: "before --since=" + SINCE }); continue; }
  if (UNTIL && rangeDay > UNTIL) { decisions.push({ r, kind: "OUT_OF_RANGE", why: "after --until=" + UNTIL }); continue; }

  const stamped = stampedById.get(r.id);
  if (stamped) {
    if (stamped.hasDetail) decisions.push({ r, kind: "SKIP", why: "already imported" });
    else decisions.push({ r, kind: "DETAIL", match: stamped, details: stravaDetails(r, !!snow) });
    continue;
  }

  if (snow) {
    const day = ymdInTz(r.date, TZ);
    const details = stravaDetails(r, true);
    const gpsRuns = details.snowRuns ?? [];
    const extras = Object.fromEntries(Object.entries({
      runs: details.snow?.runs ?? (gpsRuns.length || null),
      verticalFt: details.snow?.verticalFt ?? (gpsRuns.reduce((a, x) => a + x.verticalFt, 0) || null),
      distanceMi: toMi(num(r.cells[dist.col])),
    }).filter(([, v]) => v != null));
    const spot = nearestSnowSpot(details.start);
    const row = { snow, day, extras, sec: details.elapsedSec ?? null, spot };
    const match = (snowByDay.get(day) ?? []).find((e) => e.routineId === snow.routineId && !e.stravaActivityId && !claimed.has(e.id));
    if (match) { claimed.add(match.id); decisions.push({ r, kind: "ADOPT", row, match, details, isSnow: true }); }
    else decisions.push({ r, kind: "INSERT", row, details, isSnow: true });
    continue;
  }

  const mi = toMi(num(r.cells[dist.col]));
  const ft = elev.col == null ? null : toFt(num(r.cells[elev.col]));
  const sec = durCol == null ? null : nz(num(r.cells[durCol]));
  const day = ymdInTz(r.date, TZ);

  const sameDay = (dbByDay.get(day) ?? []).filter((e) => !e.stravaActivityId && !claimed.has(e.id));
  const fam = familyOf.get(activityTypeId);
  const candidates = sameDay
    .filter((e) => familyOf.get(e.activityTypeId) === fam)
    .map((e) => ({ e, delta: e.distanceMi != null && mi != null ? Math.abs(e.distanceMi - mi) : Infinity }))
    .filter((c) => c.delta <= Math.max(MATCH_DIST * (mi ?? 0), 0.1))
    .sort((a, b) => a.delta - b.delta);

  const row = { activityTypeId, mi, ft, sec, day };
  const details = stravaDetails(r, false);
  if (candidates.length) {
    claimed.add(candidates[0].e.id);
    decisions.push({ r, kind: "ADOPT", row, match: candidates[0].e, delta: candidates[0].delta, details });
  }
  else decisions.push({ r, kind: "INSERT", row, details });
}

const by = (k) => decisions.filter((d) => d.kind === k);
const pad = (s, n) => String(s ?? "").padEnd(n).slice(0, n);

const snowLine = (d) => {
  const e = d.row.extras;
  const gps = d.details.snowRuns ? ` · ${d.details.snowRuns.length} runs in the GPS track` : "";
  return `${e.runs ?? "-"} runs ${e.verticalFt ?? "-"}ft ${e.distanceMi ?? "-"}mi${gps}${d.row.spot ? ` @ ${d.row.spot.name}` : ""}`;
};
const detailLine = (x) => [
  x.route ? `route ${x.route.length}pts` : null,
  x.splits ? `${x.splits.length} splits` : null,
  x.snowRuns ? `${x.snowRuns.length} snow runs` : null,
  x.steps ? `${x.steps} steps` : null,
  x.perceivedExertion ? `RPE ${x.perceivedExertion}` : null,
  x.description ? "description" : null,
].filter(Boolean).join(", ");

for (const kind of ["INSERT", "ADOPT", "DETAIL", "SKIP", "IGNORED", "UNMAPPED", "OUT_OF_RANGE"]) {
  const list = by(kind);
  if (!list.length) continue;
  console.log(`\n--- ${kind}  (${list.length})`);
  for (const d of list.slice(0, kind === "INSERT" || kind === "ADOPT" ? 400 : kind === "DETAIL" ? 8 : 12)) {
    const base = `  ${ymdInTz(d.r.date, TZ)}  ${pad(d.r.rawType, 10)} ${pad(d.r.name, 28)}`;
    if (d.isSnow) {
      console.log(`${base} ${snowLine(d)}  -> ${d.row.snow.sport}${kind === "ADOPT" ? ` (existing ${d.match.id})` : ""}`);
    } else if (kind === "DETAIL") {
      console.log(`${base}  ${detailLine(d.details)}`);
    } else if (kind === "ADOPT") {
      const fills = [];
      if (d.match.elevationGainFt == null && d.row.ft != null) fills.push(`elev=${d.row.ft}ft`);
      if (d.match.durationSec == null && d.row.sec != null) fills.push(`dur=${d.row.sec}s`);
      console.log(`${base} ${String(d.row.mi ?? "-").padStart(6)}mi  <- existing ${d.match.id} (${d.match.distanceMi}mi, off by ${d.delta.toFixed(2)})${fills.length ? `  [${ENRICH ? "fill" : "would fill"} ${fills.join(" ")}]` : ""}`);
    } else if (kind === "INSERT") {
      console.log(`${base} ${String(d.row.mi ?? "-").padStart(6)}mi ${String(d.row.ft ?? "-").padStart(5)}ft ${String(d.row.sec ?? "-").padStart(6)}s  -> ${d.row.activityTypeId}`);
    } else {
      console.log(`${base}  ${d.why}`);
    }
  }
  const shown = kind === "INSERT" || kind === "ADOPT" ? 400 : kind === "DETAIL" ? 8 : 12;
  if (list.length > shown) console.log(`  ... and ${list.length - shown} more`);
}

const inserts = DETAILS_ONLY ? [] : by("INSERT");
const adopts = DETAILS_ONLY ? [] : by("ADOPT");
const detailFills = by("DETAIL");
const totalMi = inserts.filter((d) => !d.isSnow).reduce((a, d) => a + (d.row.mi ?? 0), 0);

console.log(`\n=== summary ===${DETAILS_ONLY ? "  (--details-only: inserts and adoptions listed above will not be written)" : ""}`);
console.log(`  insert ${inserts.length} new rows  (${totalMi.toFixed(1)} mi)`);
console.log(`  adopt  ${adopts.length} existing hand-logged rows${ENRICH ? " (filling null fields)" : ""}`);
console.log(`  detail ${detailFills.length} already-imported rows getting stravaData`);
console.log(`  snow   ${inserts.filter((d) => d.isSnow).length} new + ${adopts.filter((d) => d.isSnow).length} adopted snow days`);
console.log(`  skip   ${by("SKIP").length} already imported`);
console.log(`  gps    ${tracksRead} tracks read${tracksMissing ? `, ${tracksMissing} listed but not readable (missing, FIT or TCX)` : ""}`);
console.log(`  ignore ${by("IGNORED").length} non-endurance  ·  ${by("UNMAPPED").length} unmapped type`);
console.log(`  range  ${by("OUT_OF_RANGE").length} outside ${SINCE ?? "-inf"} .. ${UNTIL ?? "+inf"}`);

if (!COMMIT) {
  console.log(`\nDRY RUN — nothing written. Re-run with --commit to apply.`);
  if (!ENRICH && adopts.some((d) => (d.match.elevationGainFt == null && d.row.ft != null) || (d.match.durationSec == null && d.row.sec != null))) {
    console.log(`Add --enrich to also fill the null fields marked above (it never overwrites a value you typed).`);
  }
  await prisma.$disconnect();
  process.exit(0);
}

let wrote = 0, stamped = 0, filled = 0;
// One statement per activity over a remote connection blows through Prisma's
// 5s interactive-transaction default long before the rows run out.
const TX_OPTS = { timeout: 180_000, maxWait: 20_000 };
let detailed = 0;
await prisma.$transaction(async (tx) => {
  const setDetail = (id, details) =>
    tx.$executeRawUnsafe(`UPDATE "RoutineLog" SET "stravaData" = $1::jsonb WHERE id = $2 AND "stravaData" IS NULL`, JSON.stringify(details), id);

  for (const d of detailFills) {
    await setDetail(d.match.id, d.details);
    // Only the importer's own auto-note is extended; anything typed stays as-is.
    if (d.details.description && d.match.notes === autoNote(d.r.name)) {
      await tx.$executeRawUnsafe(`UPDATE "RoutineLog" SET notes = $1 WHERE id = $2`, noteWith(d.r.name, d.details.description), d.match.id);
    }
    detailed++;
  }

  for (const d of adopts) {
    await tx.$executeRawUnsafe(`UPDATE "RoutineLog" SET "stravaActivityId" = $1 WHERE id = $2`, d.r.id, d.match.id);
    await setDetail(d.match.id, d.details);
    stamped++;
    if (!ENRICH) continue;
    const sets = [];
    const vals = [];
    if (d.isSnow) {
      const sd = d.match.sportData && typeof d.match.sportData === "object" ? d.match.sportData : { sport: d.row.snow.sport };
      const had = sd.extras && typeof sd.extras === "object" ? sd.extras : {};
      const extras = { ...d.row.extras, ...had };
      if (JSON.stringify(extras) !== JSON.stringify(had)) { sets.push(`"sportData" = $${vals.length + 1}::jsonb`); vals.push(JSON.stringify({ ...sd, extras })); }
    } else if (d.match.elevationGainFt == null && d.row.ft != null) { sets.push(`"elevationGainFt" = $${vals.length + 1}`); vals.push(d.row.ft); }
    if (d.match.durationSec == null && d.row.sec != null) { sets.push(`"durationSec" = $${vals.length + 1}`); vals.push(d.row.sec); }
    if (!sets.length) continue;
    await tx.$executeRawUnsafe(`UPDATE "RoutineLog" SET ${sets.join(", ")} WHERE id = $${vals.length + 1}`, ...vals, d.match.id);
    filled++;
  }

  for (const d of inserts) {
    const id = `strava_${d.r.id}_${randomUUID().slice(0, 8)}`;
    const note = noteWith(d.r.name, d.details.description);
    if (d.isSnow) {
      await tx.$executeRawUnsafe(
        `INSERT INTO "RoutineLog"
          (id, "routineId", "performedAt", notes, "durationSec", "sportData", "activitySpotId", location,
           "stravaActivityId", "stravaData", "profileKey", "createdAt")
         VALUES ($1,$2,$3::timestamp,$4,$5,$6::jsonb,$7,$8,$9,$10::jsonb,$11,NOW())`,
        id,
        d.row.snow.routineId,
        d.r.date.toISOString(),
        note,
        d.row.sec,
        JSON.stringify({ sport: d.row.snow.sport, sessionType: "resort", extras: d.row.extras }),
        d.row.spot?.id ?? null,
        d.row.spot?.name ?? null,
        d.r.id,
        JSON.stringify(d.details),
        PROFILE,
      );
    } else {
      await tx.$executeRawUnsafe(
        `INSERT INTO "RoutineLog"
          (id, "routineId", "performedAt", notes, "durationSec", "distanceMi", "elevationGainFt",
           "activityTypeId", "stravaActivityId", "stravaData", "profileKey", "createdAt")
         VALUES ($1,$2,$3::timestamp,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,NOW())`,
        id,
        ENDURANCE_ROUTINE,
        d.r.date.toISOString(),
        note,
        d.row.sec,
        d.row.mi,
        d.row.ft,
        d.row.activityTypeId,
        d.r.id,
        JSON.stringify(d.details),
        PROFILE,
      );
    }
    wrote++;
  }
}, TX_OPTS);

console.log(`\nWROTE: ${wrote} inserted, ${stamped} adopted${ENRICH ? `, ${filled} enriched` : ""}, ${detailed} given Strava detail.`);
if (wrote + stamped > 0) {
  console.log(`Re-run the same command to confirm it reports 0 INSERT and ${wrote + stamped} more SKIP.`);
}
await prisma.$disconnect();

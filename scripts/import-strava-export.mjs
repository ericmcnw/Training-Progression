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
// Three outcomes per activity, which is what keeps re-runs from doubling:
//   SKIP    stravaActivityId already on a row -> nothing to do
//   ADOPT   a hand-logged row for the same day/type/distance exists -> stamp
//           the id onto it so the next run sees SKIP
//   INSERT  genuinely new -> create the row
//
// Units are not guessed. Strava has shipped several shapes of activities.csv
// and they disagree on km vs miles and metres vs feet, so the importer
// calibrates against activities already in the DB for the same dates and
// refuses to write if it cannot work out the scale.

import "dotenv/config";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "../generated/prisma/index.js";

const prisma = new PrismaClient();

const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith("--"));
const COMMIT = args.includes("--commit");
const ENRICH = args.includes("--enrich");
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
const alreadyStamped = new Set(dbRows.map((r) => r.stravaActivityId).filter(Boolean));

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

const decisions = [];
// A hand-logged row can only be adopted once per run: two Strava activities on
// the same day at the same distance would otherwise both stamp it, and the
// unique index means the second write silently replaces the first.
const claimed = new Set();
for (const r of parsed) {
  const typeKey = norm(r.rawType);
  const activityTypeId = TYPE_MAP[typeKey];
  if (activityTypeId === undefined) { decisions.push({ r, kind: "UNMAPPED", why: `unknown Strava type "${r.rawType}"` }); continue; }
  if (activityTypeId === null) { decisions.push({ r, kind: "IGNORED", why: `"${r.rawType}" is not an endurance type here` }); continue; }

  const rangeDay = ymdInTz(r.date, TZ);
  if (SINCE && rangeDay < SINCE) { decisions.push({ r, kind: "OUT_OF_RANGE", why: "before --since=" + SINCE }); continue; }
  if (UNTIL && rangeDay > UNTIL) { decisions.push({ r, kind: "OUT_OF_RANGE", why: "after --until=" + UNTIL }); continue; }

  if (alreadyStamped.has(r.id)) { decisions.push({ r, kind: "SKIP", why: "already imported" }); continue; }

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
  if (candidates.length) {
    claimed.add(candidates[0].e.id);
    decisions.push({ r, kind: "ADOPT", row, match: candidates[0].e, delta: candidates[0].delta });
  }
  else decisions.push({ r, kind: "INSERT", row });
}

const by = (k) => decisions.filter((d) => d.kind === k);
const pad = (s, n) => String(s ?? "").padEnd(n).slice(0, n);

for (const kind of ["INSERT", "ADOPT", "SKIP", "IGNORED", "UNMAPPED", "OUT_OF_RANGE"]) {
  const list = by(kind);
  if (!list.length) continue;
  console.log(`\n--- ${kind}  (${list.length})`);
  for (const d of list.slice(0, kind === "INSERT" || kind === "ADOPT" ? 400 : 12)) {
    const base = `  ${ymdInTz(d.r.date, TZ)}  ${pad(d.r.rawType, 10)} ${pad(d.r.name, 28)}`;
    if (kind === "ADOPT") {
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
  if (list.length > (kind === "INSERT" || kind === "ADOPT" ? 400 : 12)) console.log(`  ... and ${list.length - (kind === "INSERT" || kind === "ADOPT" ? 400 : 12)} more`);
}

const inserts = by("INSERT");
const adopts = by("ADOPT");
const totalMi = inserts.reduce((a, d) => a + (d.row.mi ?? 0), 0);

console.log(`\n=== summary ===`);
console.log(`  insert ${inserts.length} new rows  (${totalMi.toFixed(1)} mi)`);
console.log(`  adopt  ${adopts.length} existing hand-logged rows${ENRICH ? " (filling null fields)" : ""}`);
console.log(`  skip   ${by("SKIP").length} already imported`);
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
await prisma.$transaction(async (tx) => {
  for (const d of adopts) {
    await tx.$executeRawUnsafe(`UPDATE "RoutineLog" SET "stravaActivityId" = $1 WHERE id = $2`, d.r.id, d.match.id);
    stamped++;
    if (!ENRICH) continue;
    const sets = [];
    const vals = [];
    if (d.match.elevationGainFt == null && d.row.ft != null) { sets.push(`"elevationGainFt" = $${vals.length + 1}`); vals.push(d.row.ft); }
    if (d.match.durationSec == null && d.row.sec != null) { sets.push(`"durationSec" = $${vals.length + 1}`); vals.push(d.row.sec); }
    if (!sets.length) continue;
    await tx.$executeRawUnsafe(`UPDATE "RoutineLog" SET ${sets.join(", ")} WHERE id = $${vals.length + 1}`, ...vals, d.match.id);
    filled++;
  }
  for (const d of inserts) {
    const note = d.r.name ? `Imported from Strava: ${d.r.name}` : "Imported from Strava";
    await tx.$executeRawUnsafe(
      `INSERT INTO "RoutineLog"
        (id, "routineId", "performedAt", notes, "durationSec", "distanceMi", "elevationGainFt",
         "activityTypeId", "stravaActivityId", "profileKey", "createdAt")
       VALUES ($1,$2,$3::timestamp,$4,$5,$6,$7,$8,$9,$10,NOW())`,
      `strava_${d.r.id}_${randomUUID().slice(0, 8)}`,
      ENDURANCE_ROUTINE,
      d.r.date.toISOString(),
      note,
      d.row.sec,
      d.row.mi,
      d.row.ft,
      d.row.activityTypeId,
      d.r.id,
      PROFILE,
    );
    wrote++;
  }
}, TX_OPTS);

console.log(`\nWROTE: ${wrote} inserted, ${stamped} adopted${ENRICH ? `, ${filled} enriched` : ""}.`);
if (wrote + stamped > 0) {
  console.log(`Re-run the same command to confirm it reports 0 INSERT and ${wrote + stamped} more SKIP.`);
}
await prisma.$disconnect();

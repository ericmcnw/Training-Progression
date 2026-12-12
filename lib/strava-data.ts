// Typed read of RoutineLog.stravaData, written by scripts/import-strava-export.mjs.
// The blob is deserialized storage, so every field is checked on the way in.

export type StravaSplit = { mi: number; movingSec: number; gainFt: number; lossFt: number };

export type StravaSnowRun = {
  startSec: number | null;
  sec: number | null;
  verticalFt: number;
  distanceMi: number;
  topMph: number | null;
};

export type StravaSnowTotals = {
  runs?: number;
  verticalFt?: number;
  downhillMi?: number;
  downhillSec?: number;
  uphillSec?: number;
  otherSec?: number;
};

/** [lat, lon, eleFt | null] */
export type StravaRoutePoint = [number, number, number | null];

export type StravaDetail = {
  name?: string;
  type?: string;
  description?: string;
  privateNote?: string;
  gear?: string;
  movingSec?: number;
  elapsedSec?: number;
  maxSpeedMph?: number;
  avgSpeedMph?: number;
  elevLossFt?: number;
  elevHighFt?: number;
  elevLowFt?: number;
  maxGradePct?: number;
  steps?: number;
  perceivedExertion?: number;
  gradeAdjustedMi?: number;
  route?: StravaRoutePoint[];
  splits?: StravaSplit[];
  snowRuns?: StravaSnowRun[];
  snow?: StravaSnowTotals;
};

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const numOrNull = (v: unknown): number | null => (isNum(v) ? v : null);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
const num = (v: unknown): number | undefined => (isNum(v) ? v : undefined);

function parseRoute(raw: unknown): StravaRoutePoint[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: StravaRoutePoint[] = [];
  for (const p of raw) {
    if (!Array.isArray(p) || !isNum(p[0]) || !isNum(p[1])) continue;
    out.push([p[0], p[1], numOrNull(p[2])]);
  }
  return out.length >= 2 ? out : undefined;
}

function parseSplits(raw: unknown): StravaSplit[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw
    .filter((s): s is Record<string, unknown> => !!s && typeof s === "object")
    .filter((s) => isNum(s.mi) && isNum(s.movingSec))
    .map((s) => ({ mi: s.mi as number, movingSec: s.movingSec as number, gainFt: num(s.gainFt) ?? 0, lossFt: num(s.lossFt) ?? 0 }));
  return out.length ? out : undefined;
}

function parseSnowRuns(raw: unknown): StravaSnowRun[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw
    .filter((s): s is Record<string, unknown> => !!s && typeof s === "object")
    .filter((s) => isNum(s.verticalFt) && isNum(s.distanceMi))
    .map((s) => ({
      startSec: numOrNull(s.startSec),
      sec: numOrNull(s.sec),
      verticalFt: s.verticalFt as number,
      distanceMi: s.distanceMi as number,
      topMph: numOrNull(s.topMph),
    }));
  return out.length ? out : undefined;
}

function parseSnowTotals(raw: unknown): StravaSnowTotals | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  const out: StravaSnowTotals = {
    runs: num(o.runs),
    verticalFt: num(o.verticalFt),
    downhillMi: num(o.downhillMi),
    downhillSec: num(o.downhillSec),
    uphillSec: num(o.uphillSec),
    otherSec: num(o.otherSec),
  };
  return Object.values(out).some((v) => v !== undefined) ? out : undefined;
}

export function parseStravaData(raw: unknown): StravaDetail | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  return {
    name: str(o.name),
    type: str(o.type),
    description: str(o.description),
    privateNote: str(o.privateNote),
    gear: str(o.gear),
    movingSec: num(o.movingSec),
    elapsedSec: num(o.elapsedSec),
    maxSpeedMph: num(o.maxSpeedMph),
    avgSpeedMph: num(o.avgSpeedMph),
    elevLossFt: num(o.elevLossFt),
    elevHighFt: num(o.elevHighFt),
    elevLowFt: num(o.elevLowFt),
    maxGradePct: num(o.maxGradePct),
    steps: num(o.steps),
    perceivedExertion: num(o.perceivedExertion),
    gradeAdjustedMi: num(o.gradeAdjustedMi),
    route: parseRoute(o.route),
    splits: parseSplits(o.splits),
    snowRuns: parseSnowRuns(o.snowRuns),
    snow: parseSnowTotals(o.snow),
  };
}

/** Haversine miles along the route — for the elevation profile's x axis. */
export function routeCumulativeMi(route: StravaRoutePoint[]): number[] {
  const rad = Math.PI / 180;
  const out = [0];
  for (let i = 1; i < route.length; i++) {
    const [la1, lo1] = route[i - 1];
    const [la2, lo2] = route[i];
    const h =
      Math.sin(((la2 - la1) * rad) / 2) ** 2 +
      Math.cos(la1 * rad) * Math.cos(la2 * rad) * Math.sin(((lo2 - lo1) * rad) / 2) ** 2;
    out.push(out[i - 1] + (2 * 3958.8 * Math.asin(Math.sqrt(h))));
  }
  return out;
}

export function formatPace(secPerMi: number): string {
  const total = Math.round(secPerMi);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export function formatClock(sec: number): string {
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

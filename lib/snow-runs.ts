import { toAppYmd } from "@/lib/dates";

// One named run on the mountain, stored under RoutineLog.sportData.runList
// for snowboarding and skiing logs. `laps` is how many times it was ridden
// that day, so a repeated trail is one row, not ten.
export type SnowRun = {
  name: string;
  distanceMi?: number;
  laps: number;
};

/** Draft-state row: strings so half-typed numbers survive re-renders. */
export type SnowRunDraft = { name: string; distanceMi: string; laps: string };

export const SNOW_RUN_SPORTS = new Set(["snowboarding", "skiing"]);

export function parseSnowRuns(raw: unknown): SnowRun[] {
  if (!Array.isArray(raw)) return [];
  const out: SnowRun[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const name = typeof r.name === "string" ? r.name.trim() : "";
    const laps = typeof r.laps === "number" && Number.isFinite(r.laps) && r.laps >= 1 ? Math.floor(r.laps) : 1;
    const distanceMi =
      typeof r.distanceMi === "number" && Number.isFinite(r.distanceMi) && r.distanceMi > 0 ? r.distanceMi : undefined;
    if (!name && distanceMi === undefined) continue;
    out.push({ name, laps, ...(distanceMi !== undefined ? { distanceMi } : {}) });
  }
  return out;
}

const draftText = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

/** Drafts round-trip through localStorage, so rows are re-checked here. */
export function normalizeSnowRunDrafts(raw: unknown): SnowRunDraft[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r): r is Record<string, unknown> => !!r && typeof r === "object")
    .map((r) => ({ name: draftText(r.name), distanceMi: draftText(r.distanceMi), laps: draftText(r.laps) || "1" }));
}

export function snowRunsFromDrafts(drafts: SnowRunDraft[]): SnowRun[] {
  return parseSnowRuns(
    normalizeSnowRunDrafts(drafts).map((d) => ({
      name: d.name,
      distanceMi: d.distanceMi.trim() === "" ? undefined : Number(d.distanceMi),
      laps: d.laps.trim() === "" ? 1 : Number(d.laps),
    })),
  );
}

export function snowRunDrafts(runs: SnowRun[]): SnowRunDraft[] {
  return runs.map((r) => ({
    name: r.name,
    distanceMi: r.distanceMi !== undefined ? String(r.distanceMi) : "",
    laps: String(r.laps),
  }));
}

export function snowRunTotals(runs: SnowRun[]): { laps: number; distanceMi: number } {
  let laps = 0;
  let distanceMi = 0;
  for (const r of runs) {
    laps += r.laps;
    distanceMi += (r.distanceMi ?? 0) * r.laps;
  }
  return { laps, distanceMi: Math.round(distanceMi * 100) / 100 };
}

export type SnowDayTotals = { laps: number; distanceMi: number; verticalFt: number };

const positiveNumber = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
};

// A tracker's day totals (Strava, Slopes) beat the run-list sum: lift-served
// laps rarely have per-run distances, and vertical only exists as a day total.
export function snowDayTotals(sportData: unknown): SnowDayTotals {
  const sd = sportData && typeof sportData === "object" ? (sportData as Record<string, unknown>) : {};
  const extras = sd.extras && typeof sd.extras === "object" ? (sd.extras as Record<string, unknown>) : {};
  const fromRuns = snowRunTotals(parseSnowRuns(sd.runList));
  return {
    laps: fromRuns.laps || Math.floor(positiveNumber(extras.runs) ?? 0),
    distanceMi: positiveNumber(extras.distanceMi) ?? fromRuns.distanceMi,
    verticalFt: Math.round(positiveNumber(extras.verticalFt) ?? 0),
  };
}

export const SNOW_TOTAL_KEYS = new Set(["runs", "verticalFt", "distanceMi"]);

export function formatVerticalFt(ft: number): string {
  return `${ft.toLocaleString("en-US")} ft`;
}

export type SnowRunStat = { name: string; laps: number; days: number; distanceMi?: number; lastAt: Date };

export type SnowRunSummary = {
  days: number;
  laps: number;
  distanceMi: number;
  verticalFt: number;
  biggestDay: { at: Date; laps: number; verticalFt: number } | null;
  runs: SnowRunStat[];
};

export function summarizeSnowRuns(logs: Array<{ performedAt: Date; sportData: unknown }>): SnowRunSummary {
  const byName = new Map<string, SnowRunStat>();
  const dayKeys = new Set<string>();
  let laps = 0;
  let distanceMi = 0;
  let verticalFt = 0;
  let biggestDay: SnowRunSummary["biggestDay"] = null;
  const newestFirst = [...logs].sort((a, b) => b.performedAt.getTime() - a.performedAt.getTime());
  for (const log of newestFirst) {
    const runs = parseSnowRuns((log.sportData as Record<string, unknown> | null)?.runList);
    const totals = snowDayTotals(log.sportData);
    if (totals.laps === 0 && totals.distanceMi === 0 && totals.verticalFt === 0) continue;
    dayKeys.add(toAppYmd(log.performedAt));
    laps += totals.laps;
    distanceMi += totals.distanceMi;
    verticalFt += totals.verticalFt;
    const bigger = biggestDay
      ? totals.verticalFt > biggestDay.verticalFt || (totals.verticalFt === biggestDay.verticalFt && totals.laps > biggestDay.laps)
      : true;
    if (bigger) biggestDay = { at: log.performedAt, laps: totals.laps, verticalFt: totals.verticalFt };
    const seenToday = new Set<string>();
    for (const run of runs) {
      if (!run.name) continue;
      const key = run.name.toLowerCase();
      const stat = byName.get(key) ?? { name: run.name, laps: 0, days: 0, lastAt: log.performedAt };
      stat.laps += run.laps;
      if (!seenToday.has(key)) stat.days++;
      seenToday.add(key);
      if (stat.distanceMi === undefined && run.distanceMi !== undefined) stat.distanceMi = run.distanceMi;
      byName.set(key, stat);
    }
  }
  const runs = [...byName.values()].sort((a, b) => b.laps - a.laps || b.lastAt.getTime() - a.lastAt.getTime());
  return { days: dayKeys.size, laps, distanceMi: Math.round(distanceMi * 10) / 10, verticalFt, biggestDay, runs };
}

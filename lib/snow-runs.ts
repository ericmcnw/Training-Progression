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

export type SnowRunStat = { name: string; laps: number; days: number; distanceMi?: number; lastAt: Date };

export type SnowRunSummary = {
  days: number;
  laps: number;
  distanceMi: number;
  biggestDay: { at: Date; laps: number } | null;
  runs: SnowRunStat[];
};

export function summarizeSnowRuns(logs: Array<{ performedAt: Date; sportData: unknown }>): SnowRunSummary {
  const byName = new Map<string, SnowRunStat>();
  const dayKeys = new Set<string>();
  let laps = 0;
  let distanceMi = 0;
  let biggestDay: SnowRunSummary["biggestDay"] = null;
  const newestFirst = [...logs].sort((a, b) => b.performedAt.getTime() - a.performedAt.getTime());
  for (const log of newestFirst) {
    const runs = parseSnowRuns((log.sportData as Record<string, unknown> | null)?.runList);
    if (runs.length === 0) continue;
    const totals = snowRunTotals(runs);
    dayKeys.add(toAppYmd(log.performedAt));
    laps += totals.laps;
    distanceMi += totals.distanceMi;
    if (!biggestDay || totals.laps > biggestDay.laps) biggestDay = { at: log.performedAt, laps: totals.laps };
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
  return { days: dayKeys.size, laps, distanceMi: Math.round(distanceMi * 10) / 10, biggestDay, runs };
}

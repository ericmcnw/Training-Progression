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

export function snowRunsFromDrafts(drafts: SnowRunDraft[]): SnowRun[] {
  return parseSnowRuns(
    drafts.map((d) => ({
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

import { prisma } from "@/lib/prisma";
import { addDaysYmd, getAppDayRange, toAppYmd } from "@/lib/dates";
import { getWeekBoundsSunday } from "@/lib/week";

const MAX_PAIN_LINES = 3;
// Categorical slots 1–3, stepped for the dark surface (validated CVD-safe as
// an adjacent trio). Assigned by injury start date so a line keeps its colour
// when another injury resolves.
const PAIN_LINE_COLORS = ["#338ced", "#e76624", "#00a888"];

export type ConsistencyWeek = { startYmd: string; endYmd: string; daysDone: number; isCurrent: boolean };

export type PainLine = {
  id: string;
  name: string;
  color: string;
  /** Mean of daily means per week, aligned with `weeks`; null = no reading. */
  weekly: Array<number | null>;
};

export type MobilityConsistencyData = {
  weeks: ConsistencyWeek[];
  pain: PainLine[];
  takeaway: string | null;
};

const round1 = (v: number) => Math.round(v * 10) / 10;
const avg = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);

function firstWeekStartFor(weeks: number, now: Date) {
  const currentWeekStart = getWeekBoundsSunday(now).startYmd;
  return { currentWeekStart, firstWeekStart: addDaysYmd(currentWeekStart, -(weeks - 1) * 7) };
}

export type PainReadings = Awaited<ReturnType<typeof loadPainReadings>>;

/** Independent of the session list, so pages can fetch it alongside their logs. */
export async function loadPainReadings(params: { weeks: number; now: Date }) {
  const { firstWeekStart } = firstWeekStartFor(params.weeks, params.now);
  const injuries = await prisma.activeInjury.findMany({
    where: { status: { not: "RESOLVED" } },
    select: { id: true, name: true, startedAt: true, zones: { select: { zoneId: true } } },
    orderBy: { startedAt: "asc" },
  });
  const zoneIds = [...new Set(injuries.flatMap((i) => i.zones.map((z) => z.zoneId)))];
  const painLogs = zoneIds.length
    ? await prisma.painLog.findMany({
        where: { zoneId: { in: zoneIds }, loggedAt: { gte: getAppDayRange(firstWeekStart).start } },
        select: { zoneId: true, level: true, loggedAt: true },
      })
    : [];
  return { injuries, painLogs };
}

export function buildMobilityConsistency(params: {
  sessionDates: Date[];
  weeks: number;
  now: Date;
  readings: PainReadings;
}): MobilityConsistencyData {
  const { currentWeekStart, firstWeekStart } = firstWeekStartFor(params.weeks, params.now);
  const { injuries, painLogs } = params.readings;

  const doneYmds = new Set(params.sessionDates.map((d) => toAppYmd(d)));
  const weeks: ConsistencyWeek[] = [];
  for (let i = 0; i < params.weeks; i++) {
    const startYmd = addDaysYmd(firstWeekStart, i * 7);
    const endYmd = addDaysYmd(startYmd, 6);
    let daysDone = 0;
    for (let d = 0; d < 7; d++) if (doneYmds.has(addDaysYmd(startYmd, d))) daysDone++;
    weeks.push({ startYmd, endYmd, daysDone, isCurrent: startYmd === currentWeekStart });
  }

  const weekIndexOf = (ymd: string) => {
    const idx = Math.floor((Date.parse(`${ymd}T00:00:00Z`) - Date.parse(`${firstWeekStart}T00:00:00Z`)) / (7 * 86400000));
    return idx >= 0 && idx < weeks.length ? idx : -1;
  };

  const lines: Array<PainLine & { readings: number }> = injuries.map((injury, idx) => {
    const zones = new Set(injury.zones.map((z) => z.zoneId));
    const byDay = new Map<string, number[]>();
    let readings = 0;
    for (const log of painLogs) {
      if (!zones.has(log.zoneId) || log.loggedAt < injury.startedAt) continue;
      const ymd = toAppYmd(log.loggedAt);
      const list = byDay.get(ymd) ?? [];
      list.push(log.level);
      byDay.set(ymd, list);
      readings++;
    }
    const dailyByWeek: number[][] = weeks.map(() => []);
    for (const [ymd, levels] of byDay) {
      const wi = weekIndexOf(ymd);
      if (wi >= 0) dailyByWeek[wi].push(avg(levels)!);
    }
    return {
      id: injury.id,
      name: injury.name,
      color: PAIN_LINE_COLORS[idx % PAIN_LINE_COLORS.length],
      weekly: dailyByWeek.map((days) => {
        const v = avg(days);
        return v === null ? null : round1(v);
      }),
      readings,
    };
  });
  const pain = lines
    .filter((l) => l.readings > 0)
    .sort((a, b) => b.readings - a.readings)
    .slice(0, MAX_PAIN_LINES)
    .map(({ readings: _readings, ...line }) => line);

  return { weeks, pain, takeaway: buildTakeaway(weeks, pain) };
}

function buildTakeaway(weeks: ConsistencyWeek[], pain: PainLine[]): string | null {
  const full = weeks.filter((w) => !w.isCurrent);
  const weeksWithData = full.filter((w) => w.daysDone > 0).length;
  if (weeksWithData === 0) return null;
  if (weeksWithData < 3) {
    return `Only ${weeksWithData} week${weeksWithData === 1 ? "" : "s"} with mobility in this range, too few to show a trend.`;
  }
  const perWeek = (ws: ConsistencyWeek[]) => avg(ws.map((w) => w.daysDone)) ?? 0;
  const days = (v: number) => `${v.toFixed(1)} day${v.toFixed(1) === "1.0" ? "" : "s"} a week`;
  const fullIdx = weeks.map((w, i) => (w.isCurrent ? -1 : i)).filter((i) => i >= 0);

  if (full.length < 8) {
    return `${days(perWeek(full))} over the last ${full.length} full weeks.`;
  }
  const recentIdx = fullIdx.slice(-4);
  const priorIdx = fullIdx.slice(-8, -4);
  const recent = perWeek(recentIdx.map((i) => weeks[i]));
  const prior = perWeek(priorIdx.map((i) => weeks[i]));
  const shift =
    prior === 0 ? "up from none" : Math.abs(recent - prior) < 0.3 ? `about the same as ${prior.toFixed(1)}` : `${recent > prior ? "up" : "down"} from ${prior.toFixed(1)}`;
  let text = `Last 4 full weeks: ${days(recent)}, ${shift} the 4 before.`;

  const top = pain[0];
  if (top) {
    const mean = (idxs: number[]) => avg(idxs.map((i) => top.weekly[i]).filter((v): v is number => v !== null));
    const pr = mean(recentIdx);
    const pp = mean(priorIdx);
    if (pr !== null && pp !== null) {
      text +=
        Math.abs(pr - pp) < 0.3
          ? ` ${top.name} pain held at about ${pr.toFixed(1)}.`
          : ` ${top.name} pain averaged ${pr.toFixed(1)}, ${pr < pp ? "down" : "up"} from ${pp.toFixed(1)}.`;
    }
  }
  return text;
}

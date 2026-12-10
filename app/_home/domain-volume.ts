import { prisma } from "@/lib/prisma";
import { addDaysYmd, formatAppDateTime, toAppYmd, todayAppYmd } from "@/lib/dates";
import { effectiveRoutineDomain } from "@/lib/routines";
import { getLogDisplayName } from "@/lib/routine-display";
import { getWeekBoundsSunday } from "@/lib/week";
import { resolveChartRange, type ChartRangeKey } from "@/lib/activities/chart-range";
import type { DomainSeries, DomainTone, DomainWeek } from "./types";
import { DOMAIN_LABEL } from "./tokens";

const DOMAIN_ORDER: DomainTone[] = ["strength", "cardio", "mobility", "sport", "lifestyle"];

// Past 12 weekly bars the per-row tracks get too thin to tap, so longer
// ranges bucket by calendar month instead.
const MAX_WEEKLY_BARS = 12;

export type DomainVolumeBucket = "week" | "month";

export type DomainVolume = {
  range: ChartRangeKey;
  bucket: DomainVolumeBucket;
  series: DomainSeries[];
};

export type DomainVolumeLog = {
  id: string;
  routineId: string;
  performedAt: Date;
  sportData?: unknown;
  activityType?: { name: string } | null;
  routine: {
    name: string;
    domain: string | null;
    kind: string;
    subtype: string | null;
    activityType?: { name: string } | null;
  };
};

type Period = { startYmd: string; endYmd: string };

function weeklyPeriods(currentWeekStart: string, count: number): Period[] {
  const out: Period[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const startYmd = addDaysYmd(currentWeekStart, -i * 7);
    out.push({ startYmd, endYmd: addDaysYmd(startYmd, 6) });
  }
  return out;
}

function monthlyPeriods(today: string, count: number): Period[] {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7)) - 1;
  const out: Period[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const start = new Date(Date.UTC(year, month - i, 1));
    const end = new Date(Date.UTC(year, month - i + 1, 0));
    out.push({ startYmd: start.toISOString().slice(0, 10), endYmd: end.toISOString().slice(0, 10) });
  }
  return out;
}

export function timeLabel(date: Date): string {
  return formatAppDateTime(date, { hour: "numeric", minute: "2-digit" });
}

export function buildDomainVolumeSeries(
  logs: DomainVolumeLog[],
  periods: Period[],
  currentWeekStart: string,
): DomainSeries[] {
  const currentWeekEnd = addDaysYmd(currentWeekStart, 6);
  const byDomain = new Map<DomainTone, Array<{ log: DomainVolumeLog; ymd: string }>>();
  for (const log of logs) {
    const domain = effectiveRoutineDomain(log.routine.domain, log.routine.kind, log.routine.subtype) as DomainTone;
    const list = byDomain.get(domain) ?? [];
    list.push({ log, ymd: toAppYmd(log.performedAt) });
    byDomain.set(domain, list);
  }

  return DOMAIN_ORDER.map((domain) => {
    const domainLogs = byDomain.get(domain) ?? [];
    const weeks: DomainWeek[] = periods.map((p) => {
      const inPeriod = domainLogs.filter((d) => d.ymd >= p.startYmd && d.ymd <= p.endYmd);
      return {
        weekStartYmd: p.startYmd,
        weekEndYmd: p.endYmd,
        count: inPeriod.length,
        logs: inPeriod.map(({ log, ymd }) => ({
          logId: log.id,
          routineId: log.routineId,
          routineName: getLogDisplayName(log),
          performedYmd: ymd,
          performedTimeLabel: timeLabel(log.performedAt),
        })),
      };
    });
    return {
      domain,
      label: DOMAIN_LABEL[domain] ?? domain,
      totalThisWeek: domainLogs.filter((d) => d.ymd >= currentWeekStart && d.ymd <= currentWeekEnd).length,
      weeks,
    };
  }).filter((s) => s.weeks.some((w) => w.count > 0));
}

export async function loadDomainVolume(rangeValue: string | undefined): Promise<DomainVolume> {
  const today = todayAppYmd();
  const currentWeekStart = getWeekBoundsSunday(new Date()).startYmd;
  const { range, weeks } = await resolveChartRange(rangeValue);

  let bucket: DomainVolumeBucket = "week";
  let periods: Period[];
  if (weeks <= MAX_WEEKLY_BARS) {
    periods = weeklyPeriods(currentWeekStart, weeks);
  } else {
    bucket = "month";
    const firstYmd = addDaysYmd(currentWeekStart, -(weeks - 1) * 7);
    const months =
      (Number(today.slice(0, 4)) - Number(firstYmd.slice(0, 4))) * 12 +
      (Number(today.slice(5, 7)) - Number(firstYmd.slice(5, 7))) + 1;
    periods = monthlyPeriods(today, months);
  }

  const logs = await prisma.routineLog.findMany({
    where: { performedAt: { gte: new Date(`${addDaysYmd(periods[0].startYmd, -1)}T00:00:00.000Z`) } },
    orderBy: { performedAt: "asc" },
    select: {
      id: true,
      routineId: true,
      performedAt: true,
      sportData: true,
      activityType: { select: { name: true } },
      routine: {
        select: { name: true, domain: true, kind: true, subtype: true, activityType: { select: { name: true } } },
      },
    },
  });

  return { range, bucket, series: buildDomainVolumeSeries(logs, periods, currentWeekStart) };
}

export function defaultDomainVolumePeriods(currentWeekStart: string): Period[] {
  return weeklyPeriods(currentWeekStart, MAX_WEEKLY_BARS);
}

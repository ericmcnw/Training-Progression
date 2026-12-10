import { prisma } from "@/lib/prisma";
import { addDaysYmd, toAppYmd, todayAppYmd } from "@/lib/dates";
import type { RoutineFrequencyUnit } from "@/generated/prisma";

export type HabitHitRate = {
  routineId: string;
  name: string;
  targetLabel: string;
  /** "day" | "week" | "month" — the window noun, singular. */
  windowNoun: string;
  hit: number;
  total: number;
  /** Oldest → newest, the in-progress window only when already met. */
  windows: Array<{ startYmd: string; endYmd: string; count: number; hit: boolean }>;
};

export type HabitHitRateData = {
  habits: HabitHitRate[];
  untargeted: Array<{ routineId: string; name: string; done: number }>;
  takeaway: string | null;
};

type Goal = {
  id: string;
  isActive: boolean;
  targetCount: number;
  targetInterval: number;
  targetUnit: RoutineFrequencyUnit;
  createdAt: Date;
  routines: Array<{ routineId: string }>;
};

function compactTargetLabel(goal: Goal): string {
  const { targetCount: c, targetInterval: k, targetUnit: u } = goal;
  if (u === "DAY" && k === 1 && c === 1) return "daily";
  const unit = u === "DAY" ? "day" : u === "WEEK" ? "wk" : "mo";
  return k === 1 ? `${c}×/${unit}` : `${c}× per ${k} ${u === "DAY" ? "days" : u === "WEEK" ? "weeks" : "months"}`;
}

// Window boundaries match the streak math in lib/frequency-state.ts:
// Sun–Sat weeks and calendar months, rolling N-day windows for DAY targets.
function windowsBetween(goal: Goal, fromYmd: string, today: string): Array<{ startYmd: string; endYmd: string }> {
  const k = Math.max(1, goal.targetInterval);
  const out: Array<{ startYmd: string; endYmd: string }> = [];
  if (goal.targetUnit === "WEEK") {
    const dow = new Date(`${today}T00:00:00.000Z`).getUTCDay();
    let start = addDaysYmd(today, -dow);
    while (addDaysYmd(start, 7 * k - 1) >= fromYmd) {
      out.unshift({ startYmd: start, endYmd: addDaysYmd(start, 7 * k - 1) });
      start = addDaysYmd(start, -7 * k);
    }
  } else if (goal.targetUnit === "MONTH") {
    const y = Number(today.slice(0, 4));
    const m = Number(today.slice(5, 7)) - 1;
    for (let i = 0; ; i++) {
      const startYmd = new Date(Date.UTC(y, m - i * k, 1)).toISOString().slice(0, 10);
      const endYmd = new Date(Date.UTC(y, m - i * k + k, 0)).toISOString().slice(0, 10);
      if (endYmd < fromYmd) break;
      out.unshift({ startYmd, endYmd });
    }
  } else {
    let end = today;
    while (end >= fromYmd) {
      out.unshift({ startYmd: addDaysYmd(end, -(k - 1)), endYmd: end });
      end = addDaysYmd(end, -k);
    }
  }
  return out;
}

export async function loadHabitHitRates(params: {
  routines: Array<{ id: string; name: string }>;
  weeks: number;
}): Promise<HabitHitRateData> {
  const today = todayAppYmd();
  const rangeStart = addDaysYmd(today, -(params.weeks * 7 - 1));
  const ids = params.routines.map((r) => r.id);

  const links = await prisma.frequencyGoalRoutine.findMany({
    where: { routineId: { in: ids }, role: "PRIMARY", goal: { isActive: true } },
    select: {
      routineId: true,
      goal: {
        select: {
          id: true,
          isActive: true,
          targetCount: true,
          targetInterval: true,
          targetUnit: true,
          createdAt: true,
          routines: { where: { role: "SUBSTITUTE" }, select: { routineId: true } },
        },
      },
    },
  });
  // Same pick as routineFrequencyTarget: the per-routine fg_ goal wins.
  const goalByRoutine = new Map<string, Goal>();
  for (const link of links) {
    const existing = goalByRoutine.get(link.routineId);
    if (!existing || (!existing.id.startsWith("fg_") && link.goal.id.startsWith("fg_"))) {
      goalByRoutine.set(link.routineId, link.goal);
    }
  }

  const countedIds = new Set(ids);
  for (const g of goalByRoutine.values()) for (const s of g.routines) countedIds.add(s.routineId);
  const logs = await prisma.routineLog.findMany({
    where: { routineId: { in: [...countedIds] }, performedAt: { gte: new Date(`${addDaysYmd(rangeStart, -62)}T00:00:00.000Z`) } },
    select: { routineId: true, performedAt: true },
  });
  const ymdsByRoutine = new Map<string, Set<string>>();
  for (const log of logs) {
    const set = ymdsByRoutine.get(log.routineId) ?? new Set<string>();
    set.add(toAppYmd(log.performedAt));
    ymdsByRoutine.set(log.routineId, set);
  }

  const habits: HabitHitRate[] = [];
  const untargeted: HabitHitRateData["untargeted"] = [];
  for (const routine of params.routines) {
    const goal = goalByRoutine.get(routine.id);
    const own = ymdsByRoutine.get(routine.id) ?? new Set<string>();
    if (!goal) {
      const done = [...own].filter((y) => y >= rangeStart && y <= today).length;
      if (done > 0) untargeted.push({ routineId: routine.id, name: routine.name, done });
      continue;
    }
    const days = new Set(own);
    for (const s of goal.routines) for (const y of ymdsByRoutine.get(s.routineId) ?? []) days.add(y);

    const goalStart = toAppYmd(goal.createdAt);
    const windows = windowsBetween(goal, rangeStart, today)
      .map((w) => {
        let count = 0;
        for (let d = w.startYmd; d <= w.endYmd && d <= today; d = addDaysYmd(d, 1)) if (days.has(d)) count++;
        return { ...w, count, hit: count >= goal.targetCount };
      })
      .filter((w) => {
        if (w.startYmd < rangeStart || w.endYmd < goalStart) return false;
        // A window still open, or one the goal only partly lived through,
        // counts when met and is left out otherwise.
        if (w.endYmd >= today || w.startYmd < goalStart) return w.hit;
        return true;
      });
    if (windows.length === 0) continue;

    habits.push({
      routineId: routine.id,
      name: routine.name,
      targetLabel: compactTargetLabel(goal),
      windowNoun: goal.targetUnit === "DAY" ? (goal.targetInterval === 1 ? "day" : "window") : goal.targetUnit === "WEEK" ? (goal.targetInterval === 1 ? "week" : "window") : (goal.targetInterval === 1 ? "month" : "window"),
      hit: windows.filter((w) => w.hit).length,
      total: windows.length,
      windows,
    });
  }

  habits.sort((a, b) => b.hit / b.total - a.hit / a.total || b.total - a.total || a.name.localeCompare(b.name));
  untargeted.sort((a, b) => b.done - a.done);

  return { habits, untargeted, takeaway: buildTakeaway(habits) };
}

function buildTakeaway(habits: HabitHitRate[]): string | null {
  if (habits.length === 0) return null;
  const totalWindows = habits.reduce((s, h) => s + h.total, 0);
  if (totalWindows < 3) return "Too few finished weeks in this range to judge hit rates yet.";
  const pct = (h: HabitHitRate) => Math.round((h.hit / h.total) * 100);
  if (habits.length === 1) {
    const h = habits[0];
    return `${h.name}: target met ${h.hit} of ${h.total} ${h.windowNoun}s (${pct(h)}%).`;
  }
  const lowest = habits[habits.length - 1];
  const onTarget = habits.filter((h) => pct(h) >= 80).length;
  return `${onTarget} of ${habits.length} habits met their target at least 80% of the time. Lowest: ${lowest.name} at ${pct(lowest)}%.`;
}

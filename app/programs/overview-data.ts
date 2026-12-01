import { prisma } from "@/lib/prisma";
import { addDaysYmd, diffYmdDays, toAppYmd, todayAppYmd } from "@/lib/dates";
import {
  buildMilestoneGate,
  loadPainGateReadings,
  loadTrackActivity,
  type MilestoneGateView,
} from "@/app/focus/data";
import { mondayOfYmd, planItemName, weekPlanLines, PLAN_ITEM_SELECT, type WeekPlanLine } from "@/lib/program-plan";
import { evaluateFrequencyGate, evaluatePainGate } from "@/lib/focus-gates";
import { gradeSort, isSendOutcome } from "@/lib/climb-types";

const PAIN_WINDOW_DAYS = 28;
const LIMITER_RECENT_DAYS = 7;
const LIMITER_MIN_LEVEL = 3;

export type OverviewStep = {
  id: string;
  label: string;
  targetText: string | null;
  done: boolean;
  /** Set when an open step belongs to an earlier phase and came along. */
  carriedFrom: string | null;
  /** Auto-evaluated condition (pain/frequency), read from logs. */
  autoGate: MilestoneGateView | null;
  /** The latest logged fact behind this step ("Last: 40 lb × 8, 7 · Oct 20"). */
  evidence: string | null;
};

export type Notable = { key: string; ymd: string; title: string; detail: string | null; tone: "win" | "mark" };

export type OverviewPhase = {
  id: string;
  name: string;
  description: string | null;
  status: string;
  number: number;
  steps: OverviewStep[];
  /** What unlocks this phase: its first step, when that step is auto-evaluated. */
  entry: { stepId: string; label: string; summary: string | null; met: boolean | null } | null;
};

export type PainDay = { ymd: string; level: number | null };

export type PainSignal = {
  injuryName: string;
  zoneLabel: string;
  primaryZoneId: string | null;
  todayLevel: number | null;
  days: PainDay[];
  latest: { level: number; ymd: string } | null;
  /** Consecutive most-recent logged days at the latest level. */
  steadyDays: number;
  /** The worst day in the window, when it differs from the latest level. */
  peak: { level: number; ymd: string } | null;
  /** Upcoming phase conditions read from this pain log. */
  gates: Array<{ number: number; phaseName: string; threshold: number; days: number; met: boolean; summary: string | null }>;
};

export type Limiter = { injuryName: string; zoneLabel: string; level: number; steadyDays: number };

export type Readout =
  | {
      kind: "weekly";
      key: string;
      title: string;
      headline: string;
      meta: string | null;
      unit: string;
      /** Rolling 7-day buckets, oldest → newest; the last one ends today. */
      values: number[];
      target: { value: number; label: string; met: boolean } | null;
    }
  | { kind: "stat"; key: string; title: string; headline: string; meta: string | null };

export type WeekRoutine = { id: string; name: string; thisWeek: number; lastYmd: string | null };

export type ProgramOverviewData = {
  phases: OverviewPhase[];
  currentIndex: number | null;
  currentSteps: OverviewStep[];
  next: {
    phaseId: string;
    name: string;
    entry: OverviewPhase["entry"];
    openSteps: number;
    /** Plan items set to ask at phase end, and the ones set to stop. */
    askItems: Array<{ id: string; name: string }>;
    dropItems: string[];
  } | null;
  pain: PainSignal | null;
  limiters: Limiter[];
  readouts: Readout[];
  week: { routines: WeekRoutine[]; plan: WeekPlanLine[] };
  notable: Notable[];
};

function steadyRun(days: PainDay[]) {
  const logged = days.filter((d): d is { ymd: string; level: number } => d.level != null);
  const last = logged.at(-1);
  if (!last) return { latest: null, steadyDays: 0 };
  let count = 0;
  for (let i = logged.length - 1; i >= 0 && logged[i].level === last.level; i -= 1) count += 1;
  return { latest: last, steadyDays: count };
}

async function dailyMaxPain(zoneIds: string[], sinceYmd: string) {
  if (zoneIds.length === 0) return new Map<string, number>();
  const rows = await prisma.painLog.findMany({
    where: { zoneId: { in: zoneIds }, loggedAt: { gte: new Date(`${sinceYmd}T00:00:00.000Z`) } },
    select: { level: true, loggedAt: true },
  });
  const byDay = new Map<string, number>();
  for (const row of rows) {
    const ymd = toAppYmd(row.loggedAt);
    byDay.set(ymd, Math.max(byDay.get(ymd) ?? 0, row.level));
  }
  return byDay;
}

export async function getProgramOverview(programId: string): Promise<ProgramOverviewData | null> {
  const today = todayAppYmd();
  const program = await prisma.focus.findFirst({
    where: { id: programId },
    select: {
      linkedInjuryId: true,
      pursuitKey: true,
      objectiveKind: true,
      startYmd: true,
      createdAt: true,
      stages: {
        orderBy: { sortOrder: "asc" },
        select: { id: true, name: true, description: true, status: true, startedAt: true },
      },
      routineLinks: { orderBy: { sortOrder: "asc" }, select: { routine: { select: { id: true, name: true, isActive: true } } } },
      planItems: { where: { isActive: true }, orderBy: { sortOrder: "asc" }, select: PLAN_ITEM_SELECT },
    },
  });
  if (!program) return null;

  const milestones = await prisma.progressionMilestone.findMany({
    where: { ownerKind: "FOCUS", ownerId: programId, status: { not: "SKIPPED" } },
    orderBy: { sortOrder: "asc" },
    select: {
      id: true, stageId: true, label: true, targetText: true, status: true, achievedAt: true,
      scopeKind: true, scopeRef: true, gateKind: true, gateNote: true,
      gatePainZoneId: true, gatePainThreshold: true, gatePainDays: true,
      gateFreqPerWeek: true, gateFreqWeeks: true,
    },
  });
  const activeStage = program.stages.find((stage) => stage.status === "ACTIVE") ?? null;
  const phaseStartYmd = activeStage?.startedAt ? toAppYmd(activeStage.startedAt) : null;
  const sinceYmd = program.startYmd ?? toAppYmd(program.createdAt);
  const exerciseIds = Array.from(
    new Set([
      ...milestones.filter((m) => m.scopeKind === "EXERCISE" && m.scopeRef).map((m) => m.scopeRef!),
      ...program.planItems.map((item) => item.exerciseId).filter((id): id is string => id != null),
    ]),
  );
  const [readingsByZone, activityByRoutine, exerciseHistory, evidenceByStep] = await Promise.all([
    loadPainGateReadings(milestones),
    loadTrackActivity(milestones, today),
    loadExerciseHistory(exerciseIds),
    loadRoutineEvidence(milestones.filter((m) => m.status === "ACTIVE"), phaseStartYmd),
  ]);
  // Several steps can share one exercise or routine (a ladder). The logged fact
  // belongs to the rung being worked, so later rungs stay quiet.
  const currentRung = new Set<string>();
  const seenScopes = new Set<string>();
  for (const m of milestones) {
    if (m.status !== "ACTIVE") continue;
    const scope = `${m.scopeKind}:${m.scopeRef}`;
    if (!seenScopes.has(scope)) currentRung.add(m.id);
    seenScopes.add(scope);
  }
  const evidenceOf = (m: (typeof milestones)[number]) => {
    if (!currentRung.has(m.id)) return null;
    if (m.scopeKind === "EXERCISE" && m.scopeRef) {
      const last = exerciseHistory.get(m.scopeRef)?.sessions.at(-1);
      if (!last) return "Not logged yet";
      const stale = phaseStartYmd != null && last.ymd < phaseStartYmd;
      return `${stale ? "Not yet this phase · last" : "Last:"} ${formatSets(last.sets)} · ${formatShort(last.ymd)}`;
    }
    return evidenceByStep.get(m.id) ?? null;
  };
  const gateOf = (m: (typeof milestones)[number]) => {
    if (m.gateKind !== "PAIN" && m.gateKind !== "FREQUENCY") return null;
    return buildMilestoneGate(m, readingsByZone, activityByRoutine, today);
  };
  const toStep = (m: (typeof milestones)[number], carriedFrom: string | null): OverviewStep => ({
    id: m.id,
    label: m.label,
    targetText: m.targetText,
    done: m.status === "ACHIEVED",
    carriedFrom,
    autoGate: m.status === "ACHIEVED" ? null : gateOf(m),
    evidence: evidenceOf(m),
  });

  const phases: OverviewPhase[] = program.stages.map((stage, index) => {
    const own = milestones.filter((m) => m.stageId === stage.id);
    const first = own[0];
    const gated = first && (first.gateKind === "PAIN" || first.gateKind === "FREQUENCY") ? first : null;
    const verdict = gated ? gateOf(gated) : null;
    return {
      id: stage.id,
      name: stage.name,
      description: stage.description,
      status: stage.status,
      number: index + 1,
      steps: own.filter((m) => m !== gated).map((m) => toStep(m, null)),
      entry: gated ? { stepId: gated.id, label: gated.label, summary: verdict?.summary ?? null, met: verdict?.met ?? null } : null,
    };
  });

  const activeIdx = phases.findIndex((p) => p.status === "ACTIVE");
  const currentIndex = phases.length === 0 ? null : activeIdx >= 0 ? activeIdx : Math.max(0, phases.findIndex((p) => p.status === "PLANNED"));

  let currentSteps: OverviewStep[];
  if (currentIndex == null) {
    currentSteps = milestones.map((m) => toStep(m, null));
  } else {
    const current = phases[currentIndex];
    const earlier = phases.slice(0, currentIndex);
    const carried = earlier.flatMap((phase) =>
      phase.steps.filter((step) => !step.done).map((step) => ({ ...step, carriedFrom: phase.name })),
    );
    const known = new Set(phases.map((p) => p.id));
    const loose = milestones.filter((m) => !m.stageId || !known.has(m.stageId)).map((m) => toStep(m, null));
    currentSteps = [...current.steps, ...carried, ...loose];
  }

  const upcoming = currentIndex != null ? phases[currentIndex + 1] : undefined;
  const next = upcoming
    ? {
        phaseId: upcoming.id,
        name: upcoming.name,
        entry: upcoming.entry,
        openSteps: currentSteps.filter((s) => !s.done).length,
        askItems: program.planItems.filter((i) => i.phaseEnd === "ASK").map((i) => ({ id: i.id, name: planItemName(i) })),
        dropItems: program.planItems.filter((i) => i.phaseEnd === "DROP").map((i) => planItemName(i)),
      }
    : null;

  const sincePain = addDaysYmd(today, -(PAIN_WINDOW_DAYS - 1));
  const [pain, limiters] = await Promise.all([
    program.linkedInjuryId ? loadPainSignal(program.linkedInjuryId, sincePain, today, milestones, phases, readingsByZone) : null,
    loadLimiters(program.linkedInjuryId, today),
  ]);

  const nextEntry = upcoming?.entry ? milestones.find((m) => m.id === upcoming.entry!.stepId) ?? null : null;
  const isEndurance = program.pursuitKey === "endurance" || program.objectiveKind === "ENDURANCE";
  const [week, readouts, sendMarks, distanceMarks, painMarks] = await Promise.all([
    loadWeek(program, today),
    loadReadouts(program, nextEntry && upcoming ? { step: nextEntry, phaseNumber: upcoming.number } : null, activityByRoutine, today),
    program.pursuitKey === "climbing" ? loadHardestSendMarks(sinceYmd) : Promise.resolve([]),
    isEndurance ? loadDistanceMarks(sinceYmd) : Promise.resolve([]),
    program.linkedInjuryId ? loadPainLowMarks(program.linkedInjuryId, sinceYmd) : Promise.resolve([]),
  ]);

  const notable: Notable[] = [
    ...milestones
      .filter((m) => m.status === "ACHIEVED" && m.achievedAt)
      .map((m) => ({ key: `step-${m.id}`, ymd: toAppYmd(m.achievedAt!), title: m.label, detail: "Step done", tone: "win" as const })),
    ...program.stages
      .filter((stage) => stage.startedAt)
      .map((stage) => ({ key: `phase-${stage.id}`, ymd: toAppYmd(stage.startedAt!), title: `Started: ${stage.name}`, detail: null, tone: "mark" as const })),
    ...exerciseBests(exerciseHistory, sinceYmd),
    ...sendMarks,
    ...distanceMarks,
    ...painMarks,
  ]
    .filter((n) => n.ymd >= sinceYmd && n.ymd <= today)
    .sort((a, b) => b.ymd.localeCompare(a.ymd))
    .slice(0, NOTABLE_LIMIT);

  return { phases, currentIndex, currentSteps, next, pain, limiters, readouts, week, notable };
}

const NOTABLE_LIMIT = 8;

type HistorySet = { reps: number | null; seconds: number | null; weightLb: number | null };
type ExerciseHistory = { name: string; sessions: Array<{ ymd: string; sets: HistorySet[] }> };

async function loadExerciseHistory(exerciseIds: string[]) {
  const byExercise = new Map<string, ExerciseHistory>();
  if (exerciseIds.length === 0) return byExercise;
  const rows = await prisma.sessionExercise.findMany({
    where: { exerciseId: { in: exerciseIds } },
    orderBy: { routineLog: { performedAt: "asc" } },
    select: {
      exerciseId: true,
      exercise: { select: { name: true } },
      routineLog: { select: { performedAt: true } },
      sets: { orderBy: { setNumber: "asc" }, select: { reps: true, seconds: true, weightLb: true } },
    },
  });
  for (const row of rows) {
    if (row.sets.length === 0) continue;
    const entry = byExercise.get(row.exerciseId) ?? { name: row.exercise.name, sessions: [] };
    entry.sessions.push({ ymd: toAppYmd(row.routineLog.performedAt), sets: row.sets });
    byExercise.set(row.exerciseId, entry);
  }
  return byExercise;
}

function formatSets(sets: HistorySet[]) {
  const amount = (set: HistorySet) => (set.reps != null ? String(set.reps) : set.seconds != null ? `${set.seconds}s` : "");
  const weights = new Set(sets.map((set) => set.weightLb ?? 0));
  if (weights.size === 1) {
    const weight = sets[0].weightLb;
    const amounts = sets.map(amount).filter(Boolean).join(", ");
    return weight ? `${weight} lb × ${amounts}` : amounts;
  }
  return sets.map((set) => `${set.weightLb ? set.weightLb : "BW"}×${amount(set)}`).join(", ");
}

// A best is measured against the exercise's whole history, never the program
// window: a number only counts as new if it was never reached before.
function exerciseBests(history: Map<string, ExerciseHistory>, sinceYmd: string): Notable[] {
  const marks: Notable[] = [];
  for (const [exerciseId, { name, sessions }] of history) {
    const weighted = sessions.some((session) => session.sets.some((set) => (set.weightLb ?? 0) > 0));
    const timed = !weighted && sessions.some((session) => session.sets.some((set) => set.seconds != null));
    const top = (sets: HistorySet[]) =>
      Math.max(0, ...sets.map((set) => (weighted ? set.weightLb ?? 0 : timed ? set.seconds ?? 0 : set.reps ?? 0)));
    const unit = weighted ? " lb" : timed ? "s" : " reps";
    let best = 0;
    let from: number | null = null;
    let lastYmd: string | null = null;
    for (const session of sessions) {
      const value = top(session.sets);
      if (best > 0 && value > best && session.ymd >= sinceYmd) {
        from ??= best;
        lastYmd = session.ymd;
      }
      best = Math.max(best, value);
    }
    // One entry per exercise: where it stood coming in → where it stands now.
    if (from != null && lastYmd) {
      marks.push({ key: `best-${exerciseId}`, ymd: lastYmd, title: `${name} ${from} → ${best}${unit}`, detail: "New best", tone: "win" });
    }
  }
  return marks;
}

async function loadHardestSendMarks(sinceYmd: string): Promise<Notable[]> {
  const attempts = await prisma.climbAttempt.findMany({
    orderBy: { sessionLog: { performedAt: "asc" } },
    select: { grade: true, gradeSystem: true, outcome: true, sessionLog: { select: { performedAt: true } } },
  });
  const best = new Map<string, { rank: number; grade: string }>();
  const gains = new Map<string, { from: string; to: string; ymd: string }>();
  for (const attempt of attempts) {
    if (!isSendOutcome(attempt.outcome)) continue;
    const rank = gradeSort(attempt.grade, attempt.gradeSystem);
    const prior = best.get(attempt.gradeSystem);
    if (prior && rank <= prior.rank) continue;
    const ymd = toAppYmd(attempt.sessionLog.performedAt);
    if (prior && prior.rank > 0 && ymd >= sinceYmd) {
      gains.set(attempt.gradeSystem, { from: gains.get(attempt.gradeSystem)?.from ?? prior.grade, to: attempt.grade, ymd });
    }
    best.set(attempt.gradeSystem, { rank, grade: attempt.grade });
  }
  return Array.from(gains, ([system, gain]) => ({
    key: `send-${system}`,
    ymd: gain.ymd,
    title: `Hardest send ${gain.from} → ${gain.to}`,
    detail: "New best",
    tone: "win" as const,
  }));
}

const miles = (value: number) => `${Math.round(value * 10) / 10}`;

async function loadDistanceMarks(sinceYmd: string): Promise<Notable[]> {
  const logs = await prisma.routineLog.findMany({
    where: { distanceMi: { gt: 0 }, OR: [{ routineId: "endurance-synthetic" }, { routine: { kind: "CARDIO" } }] },
    orderBy: { performedAt: "asc" },
    select: { performedAt: true, distanceMi: true, activityType: { select: { name: true } }, routine: { select: { name: true } } },
  });
  const rows = logs.map((log) => ({ ymd: toAppYmd(log.performedAt), mi: log.distanceMi ?? 0, name: log.activityType?.name ?? log.routine.name }));
  const marks: Notable[] = [];

  const longest = new Map<string, number>();
  const gains = new Map<string, { from: number; ymd: string }>();
  for (const row of rows) {
    const prior = longest.get(row.name) ?? 0;
    if (row.mi <= prior) continue;
    if (prior > 0 && row.ymd >= sinceYmd) gains.set(row.name, { from: gains.get(row.name)?.from ?? prior, ymd: row.ymd });
    longest.set(row.name, row.mi);
  }
  for (const [name, gain] of gains) {
    marks.push({ key: `longest-${name}`, ymd: gain.ymd, title: `Longest ${name.toLowerCase()} ${miles(gain.from)} → ${miles(longest.get(name)!)} mi`, detail: "New best", tone: "win" });
  }

  const byWeek = new Map<string, number>();
  for (const row of rows) byWeek.set(mondayOfYmd(row.ymd), (byWeek.get(mondayOfYmd(row.ymd)) ?? 0) + row.mi);
  const thisWeek = mondayOfYmd(todayAppYmd());
  let bestWeek = 0;
  let weekGain = null as { from: number; monday: string } | null;
  for (const [monday, total] of Array.from(byWeek).sort((a, b) => a[0].localeCompare(b[0]))) {
    // The week in progress can still grow, so it is only compared once it ends.
    if (monday === thisWeek) continue;
    if (bestWeek > 0 && total > bestWeek && addDaysYmd(monday, 6) >= sinceYmd) weekGain = { from: weekGain?.from ?? bestWeek, monday };
    bestWeek = Math.max(bestWeek, total);
  }
  if (weekGain) {
    marks.push({ key: "biggest-week", ymd: addDaysYmd(weekGain.monday, 6), title: `Biggest week ${miles(weekGain.from)} → ${miles(bestWeek)} mi`, detail: `Week of ${formatShort(weekGain.monday)}`, tone: "win" });
  }
  return marks;
}

const PAIN_LOW_LOOKBACK_DAYS = 30;
const PAIN_LOW_MIN_READINGS = 7;

// A low only counts when the month before it never got that low, so an
// ordinary good day inside a good stretch stays out of the timeline.
async function loadPainLowMarks(injuryId: string, sinceYmd: string): Promise<Notable[]> {
  const injury = await prisma.activeInjury.findFirst({
    where: { id: injuryId },
    select: { name: true, zones: { select: { zoneId: true } } },
  });
  if (!injury) return [];
  const byDay = await dailyMaxPain(injury.zones.map((z) => z.zoneId), "2000-01-01");
  const days = Array.from(byDay, ([ymd, level]) => ({ ymd, level })).sort((a, b) => a.ymd.localeCompare(b.ymd));
  for (let i = days.length - 1; i >= 0 && days[i].ymd >= sinceYmd; i -= 1) {
    const { ymd, level } = days[i];
    const windowStart = addDaysYmd(ymd, -PAIN_LOW_LOOKBACK_DAYS);
    const before = days.slice(0, i).filter((d) => d.ymd >= windowStart);
    if (before.length < PAIN_LOW_MIN_READINGS || before.some((d) => d.level <= level)) continue;
    const previous = days.slice(0, i).findLast((d) => d.level <= level);
    return [{
      key: `pain-low-${injuryId}`,
      ymd,
      title: `${injury.name} down to ${level}`,
      detail: previous ? `First ${level} or lower since ${formatShort(previous.ymd)}` : "Lowest reading logged",
      tone: "win",
    }];
  }
  return [];
}

async function loadRoutineEvidence(
  steps: Array<{ id: string; scopeKind: string; scopeRef: string | null }>,
  phaseStartYmd: string | null,
) {
  const evidence = new Map<string, string>();
  const routineSteps = steps.filter((step) => step.scopeKind === "ROUTINE" && step.scopeRef);
  if (routineSteps.length === 0) return evidence;
  const logs = await prisma.routineLog.findMany({
    where: { routineId: { in: routineSteps.map((step) => step.scopeRef!) } },
    orderBy: { performedAt: "asc" },
    select: { routineId: true, performedAt: true },
  });
  for (const step of routineSteps) {
    const ymds = logs.filter((log) => log.routineId === step.scopeRef).map((log) => toAppYmd(log.performedAt));
    const last = ymds.at(-1);
    if (!last) {
      evidence.set(step.id, "Not logged yet");
      continue;
    }
    const inPhase = phaseStartYmd ? ymds.filter((ymd) => ymd >= phaseStartYmd).length : null;
    const count = inPhase == null ? "" : `${inPhase} session${inPhase === 1 ? "" : "s"} this phase · `;
    evidence.set(step.id, `${count}last ${formatShort(last)}`);
  }
  return evidence;
}

async function loadPainSignal(
  injuryId: string,
  since: string,
  today: string,
  milestones: Array<{ stageId: string | null; gateKind: string; gatePainZoneId: string | null; gatePainThreshold: number | null; gatePainDays: number | null; status: string }>,
  phases: OverviewPhase[],
  readingsByZone: Map<string, Array<{ ymd: string; level: number }>>,
): Promise<PainSignal | null> {
  const injury = await prisma.activeInjury.findFirst({
    where: { id: injuryId },
    select: { name: true, zones: { orderBy: { zone: { sortOrder: "asc" } }, select: { zone: { select: { id: true, label: true } } } } },
  });
  if (!injury) return null;
  const zoneIds = injury.zones.map((z) => z.zone.id);
  const byDay = await dailyMaxPain(zoneIds, since);
  const days: PainDay[] = Array.from({ length: PAIN_WINDOW_DAYS }, (_, i) => {
    const ymd = addDaysYmd(since, i);
    return { ymd, level: byDay.get(ymd) ?? null };
  });
  const { latest, steadyDays } = steadyRun(days);
  let peak: PainSignal["peak"] = null;
  for (const day of days) {
    if (day.level != null && (!peak || day.level > peak.level)) peak = { level: day.level, ymd: day.ymd };
  }
  if (peak && latest && peak.level <= latest.level) peak = null;

  const phaseName = new Map(phases.map((p) => [p.id, p]));
  const gates = milestones
    .filter(
      (m) =>
        m.gateKind === "PAIN" &&
        m.status !== "ACHIEVED" &&
        m.gatePainZoneId != null &&
        zoneIds.includes(m.gatePainZoneId) &&
        m.gatePainThreshold != null &&
        m.gatePainDays != null &&
        m.stageId != null &&
        phaseName.get(m.stageId)?.status === "PLANNED",
    )
    .map((m) => {
      const verdict = evaluatePainGate(readingsByZone.get(m.gatePainZoneId!) ?? [], m.gatePainThreshold!, m.gatePainDays!, today);
      const phase = phaseName.get(m.stageId!)!;
      return {
        number: phase.number,
        phaseName: `${phase.number} · ${phase.name}`,
        threshold: m.gatePainThreshold!,
        days: m.gatePainDays!,
        met: verdict.met,
        summary: verdict.met ? null : verdict.summary,
      };
    })
    .sort((a, b) => a.number - b.number);

  return {
    injuryName: injury.name,
    zoneLabel: injury.zones.map((z) => z.zone.label).join(", "),
    primaryZoneId: zoneIds[0] ?? null,
    todayLevel: byDay.get(today) ?? null,
    days,
    latest,
    steadyDays,
    peak,
    gates,
  };
}

async function loadLimiters(linkedInjuryId: string | null, today: string): Promise<Limiter[]> {
  const injuries = await prisma.activeInjury.findMany({
    where: { status: { not: "RESOLVED" }, ...(linkedInjuryId ? { id: { not: linkedInjuryId } } : {}) },
    select: { name: true, zones: { select: { zone: { select: { id: true, label: true } } } } },
  });
  const since = addDaysYmd(today, -(PAIN_WINDOW_DAYS - 1));
  const result: Limiter[] = [];
  for (const injury of injuries) {
    const byDay = await dailyMaxPain(injury.zones.map((z) => z.zone.id), since);
    const days = Array.from({ length: PAIN_WINDOW_DAYS }, (_, i) => {
      const ymd = addDaysYmd(since, i);
      return { ymd, level: byDay.get(ymd) ?? null };
    });
    const { latest, steadyDays } = steadyRun(days);
    if (!latest || latest.level < LIMITER_MIN_LEVEL || diffYmdDays(today, latest.ymd) > LIMITER_RECENT_DAYS) continue;
    result.push({
      injuryName: injury.name,
      zoneLabel: injury.zones.map((z) => z.zone.label).join(", "),
      level: latest.level,
      steadyDays,
    });
  }
  return result.sort((a, b) => b.level - a.level);
}

async function loadWeek(
  program: {
    routineLinks: Array<{ routine: { id: string; name: string; isActive: boolean } }>;
    planItems: Parameters<typeof weekPlanLines>[0];
  },
  today: string,
) {
  const monday = mondayOfYmd(today);
  const routines = program.routineLinks.map((l) => l.routine).filter((r) => r.isActive);
  const logs = routines.length
    ? await prisma.routineLog.findMany({
        where: { routineId: { in: routines.map((r) => r.id) }, performedAt: { gte: new Date(`${addDaysYmd(today, -60)}T00:00:00.000Z`) } },
        select: { routineId: true, performedAt: true },
      })
    : [];
  const weekRoutines: WeekRoutine[] = routines.map((routine) => {
    const ymds = logs.filter((l) => l.routineId === routine.id).map((l) => toAppYmd(l.performedAt)).sort();
    return {
      id: routine.id,
      name: routine.name,
      thisWeek: ymds.filter((ymd) => ymd >= monday && ymd <= today).length,
      lastYmd: ymds.at(-1) ?? null,
    };
  });

  return { routines: weekRoutines, plan: await weekPlanLines(program.planItems, today) };
}

const READOUT_WEEKS = 8;

function rollingWeeks(ymds: Array<{ ymd: string; value: number }>, today: string) {
  const values = new Array(READOUT_WEEKS).fill(0) as number[];
  for (const { ymd, value } of ymds) {
    const bucket = Math.floor(diffYmdDays(today, ymd) / 7);
    if (bucket >= 0 && bucket < READOUT_WEEKS) values[READOUT_WEEKS - 1 - bucket] += value;
  }
  return values.map((v) => Math.round(v * 10) / 10);
}

async function loadReadouts(
  program: { pursuitKey: string | null; objectiveKind: string },
  nextEntry: {
    step: { scopeKind: string; scopeRef: string | null; gateKind: string; gateFreqPerWeek: number | null; gateFreqWeeks: number | null };
    phaseNumber: number;
  } | null,
  activityByRoutine: Map<string, { weeklyCounts: number[] }>,
  today: string,
): Promise<Readout[]> {
  const readouts: Readout[] = [];
  const since = new Date(`${addDaysYmd(today, -(READOUT_WEEKS * 7 - 1))}T00:00:00.000Z`);

  const gate = nextEntry?.step;
  if (gate && gate.gateKind === "FREQUENCY" && gate.scopeKind === "ROUTINE" && gate.scopeRef && gate.gateFreqPerWeek != null && gate.gateFreqWeeks != null) {
    const counts = activityByRoutine.get(gate.scopeRef)?.weeklyCounts ?? new Array(READOUT_WEEKS).fill(0);
    const routine = await prisma.routine.findFirst({ where: { id: gate.scopeRef }, select: { name: true } });
    const verdict = evaluateFrequencyGate(counts, gate.gateFreqPerWeek, gate.gateFreqWeeks);
    readouts.push({
      kind: "weekly",
      key: `freq-${gate.scopeRef}`,
      title: `${routine?.name ?? "Sessions"} per week`,
      headline: `${counts.at(-1) ?? 0} in the last 7 days`,
      meta: verdict.summary,
      unit: "sessions",
      values: counts,
      target: { value: gate.gateFreqPerWeek, label: `Phase ${nextEntry.phaseNumber}: ${gate.gateFreqPerWeek}×/wk for ${gate.gateFreqWeeks} wk`, met: verdict.met },
    });
  }

  if (program.pursuitKey === "climbing") {
    const attempts = await prisma.climbAttempt.findMany({
      where: { sessionLog: { performedAt: { gte: since } } },
      select: { grade: true, gradeSystem: true, outcome: true, sessionLog: { select: { performedAt: true } } },
    });
    const sends = attempts.filter((a) => isSendOutcome(a.outcome));
    const hardest = (system: "BOULDER_V" | "YOSEMITE") =>
      sends
        .filter((a) => a.gradeSystem === system)
        .sort((a, b) => gradeSort(b.grade, system) - gradeSort(a.grade, system))[0] ?? null;
    const top = [hardest("BOULDER_V"), hardest("YOSEMITE")].filter((a): a is NonNullable<typeof a> => a != null);
    readouts.push({
      kind: "stat",
      key: "climb-sends",
      title: "Sends",
      headline: `${sends.length} send${sends.length === 1 ? "" : "s"} in ${READOUT_WEEKS} weeks`,
      meta: top.length
        ? `hardest ${top.map((a) => `${a.grade} (${formatShort(toAppYmd(a.sessionLog.performedAt))})`).join(" · ")}`
        : attempts.length
          ? `${attempts.length} climbs logged, none sent`
          : null,
    });
  }

  if (program.pursuitKey === "endurance" || program.objectiveKind === "ENDURANCE") {
    const logs = await prisma.routineLog.findMany({
      where: {
        performedAt: { gte: since },
        distanceMi: { not: null },
        OR: [{ routineId: "endurance-synthetic" }, { routine: { kind: "CARDIO" } }],
      },
      select: { performedAt: true, distanceMi: true, activityType: { select: { name: true } }, routine: { select: { name: true } } },
    });
    const rows = logs.map((l) => ({ ymd: toAppYmd(l.performedAt), value: l.distanceMi ?? 0, name: l.activityType?.name ?? l.routine.name }));
    const values = rollingWeeks(rows, today);
    const longest = rows.sort((a, b) => b.value - a.value)[0] ?? null;
    readouts.push({
      kind: "weekly",
      key: "endurance-miles",
      title: "Miles per week",
      headline: `${values.at(-1) ?? 0} mi in the last 7 days`,
      meta: longest ? `longest ${Math.round(longest.value * 10) / 10} mi · ${longest.name}, ${formatShort(longest.ymd)}` : null,
      unit: "mi",
      values,
      target: null,
    });
  }

  return readouts;
}

const shortFormat = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

function formatShort(ymd: string) {
  return shortFormat.format(new Date(`${ymd}T00:00:00.000Z`));
}


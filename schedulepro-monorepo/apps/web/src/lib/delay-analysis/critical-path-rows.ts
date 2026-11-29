/**
 * Pure row builder for the Delay Analysis tab's Critical Path Impact
 * chart. Every bar, shift and finish marker comes from the scheduling
 * engine's TIA result — there is no browser CPM and no working-day
 * arithmetic here, so the chart can never disagree with the Net EOT shown
 * on Impact Analysis, Waterfall and EOT Summary.
 *
 * Dates are parsed/formatted with the local-date helpers from
 * lib/what-if/calendar.ts; never `toISOString` on a local date.
 */

import type { TiaActivityDates, TiaActivityShift } from "../engine/tia";
import { parseLocalIso } from "../what-if/calendar";

export interface CriticalPathActivity {
  id: string;
  code: string;
  name: string;
  status?: string | null;
  actualFinish?: string | null;
}

export interface CriticalPathRowsInput {
  activities: readonly CriticalPathActivity[];
  baselineCriticalIds: readonly string[];
  impactedCriticalIds: readonly string[];
  baselineActivityDates: readonly TiaActivityDates[];
  impactedActivityDates: readonly TiaActivityDates[];
  activityShifts: readonly TiaActivityShift[];
  // Activities named by a delay event the engine actually analysed.
  directlyAffectedIds: ReadonlySet<string>;
  baselineFinish: string | null;
  impactedFinish: string | null;
}

export interface CriticalPathRowBar {
  startMs: number;
  finishMs: number;
  // Total duration the engine scheduled in that pass; null when the
  // engine did not report it.
  durationDays: number | null;
}

export type CriticalPathRowStatus =
  | "unchanged"
  | "shifted"
  | "newly-critical"
  | "no-longer-critical"
  | "affected";

export interface CriticalPathRow {
  id: string;
  code: string;
  name: string;
  baseline: CriticalPathRowBar | null;
  scenario: CriticalPathRowBar | null;
  status: CriticalPathRowStatus;
  shiftDays: number;
  durationDelta: number;
  onCriticalPath: boolean;
  // Both flags preserved on the row so the renderer can distinguish
  // "was critical AND still critical" (the persistent critical path)
  // from "newly critical" (new) or "no longer critical" (was).
  wasCritical: boolean;
  isCritical: boolean;
  isDirectlyAffected: boolean;
}

export interface CriticalPathRows {
  rows: CriticalPathRow[];
  minMs: number;
  maxMs: number;
  baselineFinishMs: number;
  scenarioFinishMs: number;
  baselineFinish: string;
  scenarioFinish: string;
}

// Same completion rule as the panel's isActivityComplete: status compared
// case-insensitively, and a recorded actualFinish counts on its own.
function isComplete(a: CriticalPathActivity): boolean {
  return (a.status ?? "").toUpperCase() === "COMPLETE" || !!a.actualFinish;
}

function toBar(d: TiaActivityDates | undefined): CriticalPathRowBar | null {
  if (!d || !d.early_start || !d.early_finish) return null;
  return {
    startMs: parseLocalIso(d.early_start).getTime(),
    finishMs: parseLocalIso(d.early_finish).getTime(),
    durationDays: typeof d.duration === "number" ? d.duration : null,
  };
}

/**
 * Build the chart rows. Row set is the union of the baseline and impacted
 * critical sets minus completed activities (their dates are historic facts
 * and can't be on the forward-looking critical path); ids missing from
 * `activities` are skipped. Returns null when there are no rows.
 */
export function buildCriticalPathRows(
  input: CriticalPathRowsInput
): CriticalPathRows | null {
  const activityById = new Map(input.activities.map((a) => [a.id, a]));
  const baselineDates = new Map(
    input.baselineActivityDates.map((d) => [d.id, d])
  );
  const impactedDates = new Map(
    input.impactedActivityDates.map((d) => [d.id, d])
  );
  // Per-activity shift in that activity's OWN calendar, as the engine
  // measured it. No browser fallback: an activity without an entry did
  // not shift.
  const shifts = new Map(
    input.activityShifts.map((s) => [s.id, s.shift_days])
  );
  const originalCriticalIds = new Set(input.baselineCriticalIds);
  const criticalIds = new Set(input.impactedCriticalIds);

  const unionIds = new Set<string>();
  originalCriticalIds.forEach((id) => unionIds.add(id));
  criticalIds.forEach((id) => unionIds.add(id));

  const rows: CriticalPathRow[] = [];
  unionIds.forEach((id) => {
    const act = activityById.get(id);
    if (!act) return;
    if (isComplete(act)) return;

    const baseline = toBar(baselineDates.get(id));
    const scenario = toBar(impactedDates.get(id));
    if (!baseline && !scenario) return;

    const wasCritical = originalCriticalIds.has(id);
    const isCritical = criticalIds.has(id);

    const shiftDays = shifts.get(id) ?? 0;
    const baseDur = baselineDates.get(id)?.duration;
    const impDur = impactedDates.get(id)?.duration;
    const durationDelta =
      typeof baseDur === "number" && typeof impDur === "number"
        ? impDur - baseDur
        : 0;

    let status: CriticalPathRowStatus;
    if (wasCritical && !isCritical) {
      status = "no-longer-critical";
    } else if (!wasCritical && isCritical) {
      status = "newly-critical";
    } else if (shiftDays !== 0 || durationDelta !== 0) {
      status = "shifted";
    } else if (input.directlyAffectedIds.has(id)) {
      // Named in a delay event but the engine left its dates unchanged.
      status = "affected";
    } else {
      status = "unchanged";
    }

    rows.push({
      id,
      code: act.code,
      name: act.name,
      baseline,
      scenario,
      status,
      shiftDays,
      durationDelta,
      onCriticalPath: wasCritical || isCritical,
      wasCritical,
      isCritical,
      isDirectlyAffected: input.directlyAffectedIds.has(id),
    });
  });

  if (rows.length === 0) return null;

  // Sort by earliest start (baseline first, fallback to scenario)
  rows.sort((a, b) => {
    const aStart = a.baseline?.startMs ?? a.scenario?.startMs ?? 0;
    const bStart = b.baseline?.startMs ?? b.scenario?.startMs ?? 0;
    return aStart - bStart;
  });

  // Finish markers are the engine's project finishes — the same fields
  // the sticky headline and summary cards read.
  const baselineFinishMs = input.baselineFinish
    ? parseLocalIso(input.baselineFinish).getTime()
    : 0;
  const scenarioFinishMs = input.impactedFinish
    ? parseLocalIso(input.impactedFinish).getTime()
    : 0;

  // Timeline bounds (include the finish markers so an engine finish
  // beyond the drawn rows still lands on the chart).
  const allMs: number[] = [];
  rows.forEach((r) => {
    if (r.baseline) allMs.push(r.baseline.startMs, r.baseline.finishMs);
    if (r.scenario) allMs.push(r.scenario.startMs, r.scenario.finishMs);
  });
  if (baselineFinishMs > 0) allMs.push(baselineFinishMs);
  if (scenarioFinishMs > 0) allMs.push(scenarioFinishMs);

  return {
    rows,
    minMs: Math.min(...allMs),
    maxMs: Math.max(...allMs),
    baselineFinishMs,
    scenarioFinishMs,
    baselineFinish: input.baselineFinish ?? "—",
    scenarioFinish: input.impactedFinish ?? "—",
  };
}

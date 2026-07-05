/**
 * Schedule Quality Metrics — pure computation.
 *
 * Given activities + dependencies, derive every numeric input needed by
 * scorer.ts. No I/O, no Prisma, no Date manipulation beyond comparison.
 *
 * Performance budget: 10ms for a 5,000-activity schedule. This is the
 * critical path of import-time auto-runs and pre-TIA gate calls, so we
 * keep it allocation-light (single passes, Map lookups, no nested filters).
 */

import {
  FLOAT_BUCKETS,
  HARD_CONSTRAINT_TYPES,
} from "./rules";
import type {
  ActivityInput,
  DependencyInput,
  FloatBucket,
  OpenEndActivity,
  ScheduleQualityMetrics,
} from "./types";

const MILESTONE_TYPES = new Set(["milestone"]);
const SUMMARY_TYPES = new Set(["summary", "loe"]);
const COMPLETE_STATUSES = new Set(["complete", "completed"]);

const isComplete = (act: ActivityInput): boolean =>
  COMPLETE_STATUSES.has((act.status ?? "").toLowerCase());

/** A "real work" activity: not a summary/LOE/WBS rollup. */
const isWorkActivity = (act: ActivityInput): boolean => {
  const t = (act.activityType ?? "task").toLowerCase();
  return !SUMMARY_TYPES.has(t);
};

const isMilestone = (act: ActivityInput): boolean =>
  MILESTONE_TYPES.has((act.activityType ?? "task").toLowerCase()) ||
  (act.duration ?? 0) === 0;

/**
 * Categorize a single float value into one of the FLOAT_BUCKETS by index.
 * Activities with null float (uncalculated) are excluded — they're tracked
 * separately via the metric `criticalActivities` falling to 0 etc.
 */
function bucketIndex(totalFloat: number): number {
  for (let i = 0; i < FLOAT_BUCKETS.length; i += 1) {
    const b = FLOAT_BUCKETS[i];
    const lo = b.fromDays === null ? Number.NEGATIVE_INFINITY : b.fromDays;
    const hi = b.toDays === null ? Number.POSITIVE_INFINITY : b.toDays;
    if (totalFloat >= lo && totalFloat <= hi) {
      return i;
    }
  }
  return FLOAT_BUCKETS.length - 1;
}

function median(sortedNumbers: number[]): number | null {
  if (sortedNumbers.length === 0) return null;
  const mid = Math.floor(sortedNumbers.length / 2);
  if (sortedNumbers.length % 2 === 0) {
    return (sortedNumbers[mid - 1] + sortedNumbers[mid]) / 2;
  }
  return sortedNumbers[mid];
}

export function computeMetrics(
  activities: ActivityInput[],
  dependencies: DependencyInput[]
): ScheduleQualityMetrics {
  // ── Single-pass classification ────────────────────────────────────
  const remaining: ActivityInput[] = [];
  let completeCount = 0;
  let criticalCount = 0;
  let hardConstraintCount = 0;
  let hardConstraintMilestoneCount = 0;
  let longDurationCount = 0;
  let negativeFloatCount = 0;

  const floatValues: number[] = [];
  const bucketCounts = new Array(FLOAT_BUCKETS.length).fill(0);
  let maxFloat: number | null = null;

  for (const act of activities) {
    if (isComplete(act)) {
      completeCount += 1;
      continue;
    }
    if (!isWorkActivity(act)) {
      // Summary/LOE rows don't participate in TIA — exclude entirely.
      continue;
    }
    remaining.push(act);

    if (act.isCritical) criticalCount += 1;

    if (act.totalFloat !== null && act.totalFloat !== undefined) {
      floatValues.push(act.totalFloat);
      bucketCounts[bucketIndex(act.totalFloat)] += 1;
      if (maxFloat === null || act.totalFloat > maxFloat) {
        maxFloat = act.totalFloat;
      }
      if (act.totalFloat < 0) negativeFloatCount += 1;
    }

    if (
      act.constraintType &&
      HARD_CONSTRAINT_TYPES.has(act.constraintType.toLowerCase())
    ) {
      // Constraints on milestones are contract dates (MSO on "Contract
      // Award", MFO on "Taking-Over") — standard practice, and exactly
      // what the fix text tells planners to reserve constraints for.
      // Only constraints on WORK activities block TIA propagation, so
      // only those count toward the excessive-hard-constraints check.
      if (isMilestone(act)) {
        hardConstraintMilestoneCount += 1;
      } else {
        hardConstraintCount += 1;
      }
    }

    // DCMA-14: long duration is computed against working days. We treat
    // duration as already-working-day per the Activity model contract.
    if ((act.duration ?? 0) > 44) longDurationCount += 1;
  }

  const remainingCount = remaining.length;

  // ── Float distribution ────────────────────────────────────────────
  const floatDistribution: FloatBucket[] = FLOAT_BUCKETS.map((b, i) => ({
    label: b.label,
    fromDays: b.fromDays,
    toDays: b.toDays,
    count: bucketCounts[i],
  }));

  const sortedFloats = [...floatValues].sort((a, b) => a - b);
  const medianFloat = median(sortedFloats);
  const avgFloat =
    floatValues.length > 0
      ? floatValues.reduce((s, v) => s + v, 0) / floatValues.length
      : null;

  // ── Logic graph (open ends) ───────────────────────────────────────
  // Build successor/predecessor counts per activity ID. Skip dependencies
  // pointing to/from completed activities — they don't affect future TIA.
  const remainingIds = new Set(remaining.map((a) => a.id));
  const successorCount = new Map<string, number>();
  const predecessorCount = new Map<string, number>();

  for (const dep of dependencies) {
    if (!remainingIds.has(dep.predecessorId) || !remainingIds.has(dep.successorId)) {
      continue;
    }
    successorCount.set(
      dep.predecessorId,
      (successorCount.get(dep.predecessorId) ?? 0) + 1
    );
    predecessorCount.set(
      dep.successorId,
      (predecessorCount.get(dep.successorId) ?? 0) + 1
    );
  }

  // Track candidates for the "no successor" / "no predecessor" lists.
  // Project-finish milestones legitimately have no successor; project-start
  // milestones legitimately have no predecessor. We keep them out of the
  // counts using a name heuristic: any activity whose name matches the
  // patterns below is treated as a terminal node. The heuristic is
  // intentionally loose so we don't false-positive — we'd rather raise
  // a borderline warning than miss a real open end.
  //
  // EPC contracts use a wide vocabulary for "the last event": handover,
  // taking-over, provisional / final acceptance, COD (commercial
  // operation date), POH (power-on-heat), substantial completion.
  // Match all of them so we don't flag legitimate project-finish
  // milestones as open ends.
  const FINISH_NAME =
    /(\bfinish|\bcompletion|\bproject\s*end|\bend\s*of\b|\bhandover\b|\btaking[\s-]*over\b|\bprovisional\s+acceptance\b|\bfinal\s+acceptance\b|\bsubstantial\s+completion\b|\bcommercial\s+operation\b|\bcod\b|\bpoh\b)/i;
  const START_NAME =
    /(\bstart\b|\bnotice\s*to\s*proceed\b|\bntp\b|\bproject\s*start\b|\bcommence|\bkick[\s-]*off\b|\bcontract\s+effective)/i;

  const openFinishExamples: OpenEndActivity[] = [];
  const openStartExamples: OpenEndActivity[] = [];
  let openFinishCount = 0;
  let openStartCount = 0;

  for (const act of remaining) {
    const sCount = successorCount.get(act.id) ?? 0;
    const pCount = predecessorCount.get(act.id) ?? 0;

    if (sCount === 0) {
      // Allow project-finish milestones.
      if (!(isMilestone(act) && FINISH_NAME.test(act.name))) {
        openFinishCount += 1;
        if (openFinishExamples.length < 5) {
          openFinishExamples.push({
            activityId: act.id,
            code: act.code,
            name: act.name,
            totalFloat: act.totalFloat ?? null,
            kind: "no_successor",
          });
        }
      }
    }

    if (pCount === 0) {
      // Allow project-start milestones.
      if (!(isMilestone(act) && START_NAME.test(act.name))) {
        openStartCount += 1;
        if (openStartExamples.length < 5) {
          openStartExamples.push({
            activityId: act.id,
            code: act.code,
            name: act.name,
            totalFloat: act.totalFloat ?? null,
            kind: "no_predecessor",
          });
        }
      }
    }
  }

  const openEndExamples = [...openFinishExamples, ...openStartExamples].slice(
    0,
    10
  );

  // ── Logic density: count links between remaining activities ───────
  let totalLinks = 0;
  for (const dep of dependencies) {
    if (remainingIds.has(dep.predecessorId) && remainingIds.has(dep.successorId)) {
      totalLinks += 1;
    }
  }
  const logicDensity =
    remainingCount > 0 ? totalLinks / remainingCount : 0;

  // ── Aggregates ────────────────────────────────────────────────────
  return {
    totalActivities: activities.length,
    remainingActivities: remainingCount,
    completeActivities: completeCount,

    criticalActivities: criticalCount,
    criticalPathCoverage:
      remainingCount > 0 ? criticalCount / remainingCount : 0,

    floatDistribution,
    maxFloat,
    medianFloat,
    averageFloat: avgFloat,

    openFinishCount,
    openStartCount,
    openEndExamples,

    totalLinks,
    logicDensity,

    hardConstraintCount,
    hardConstraintPct:
      remainingCount > 0 ? hardConstraintCount / remainingCount : 0,
    hardConstraintMilestoneCount,

    longDurationCount,
    longDurationPct:
      remainingCount > 0 ? longDurationCount / remainingCount : 0,

    negativeFloatCount,

    // False for a draft that hasn't been through CPM yet (every float
    // null) — the scorer grades on structural checks only in that case.
    // Vacuously true when nothing remains: an empty schedule isn't
    // "waiting for CPM".
    floatDataAvailable: remainingCount === 0 || floatValues.length > 0,
  };
}

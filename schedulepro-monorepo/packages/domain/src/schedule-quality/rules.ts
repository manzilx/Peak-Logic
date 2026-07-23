/**
 * Schedule Quality Rules — thresholds + severity mapping.
 *
 * These defaults are EPC-tuned. DCMA-14 originated for DOD acquisition where
 * schedules are typically much smaller; we tighten the high-float and
 * open-end checks because TIA on large EPC schedules (1k+ activities) is
 * sensitive to even a handful of dangling links.
 *
 * All thresholds live in one place so org-level tuning later becomes a
 * single-prop override. Don't sprinkle magic numbers into metrics.ts.
 */

/**
 * A count-based check whose *critical* threshold scales with schedule size.
 *
 * Absolute counts are the wrong shape for count defects: "5 open ends" is a
 * quarter of a 20-activity schedule and 1% of a 500-activity one, but the
 * flat threshold graded both identically — so every large EPC schedule went
 * critical on defects touching a couple of percent of the network.
 *
 * `warnCount` stays absolute (one open end is still a finding worth
 * surfacing, whatever the size). Critical is `max(criticalMinCount,
 * criticalPct × remaining)`, so the proportion governs large schedules and
 * the floor stops a 6-activity schedule going critical on a single item.
 */
export interface ProportionalCountRule {
  /** Absolute count at/above which the issue is raised as a warning. */
  warnCount: number;
  /** Share of remaining activities at which it escalates to critical (0..1). */
  criticalPct: number;
  /** Critical never triggers below this absolute count. */
  criticalMinCount: number;
}

/** Resolve a proportional rule's critical threshold for a given schedule. */
export function criticalThreshold(
  rule: ProportionalCountRule,
  remainingActivities: number
): number {
  return Math.max(
    rule.criticalMinCount,
    Math.ceil(rule.criticalPct * remainingActivities)
  );
}

export interface ScheduleQualityRules {
  // Critical path coverage (% of remaining activities on critical path)
  criticalPathCoverage: {
    /** Below this is `critical` severity. */
    minHealthy: number; // default 0.05 = 5%
    /** Below this is `warning`. */
    minAcceptable: number; // default 0.02 = 2%
    /** Above this is `warning` (over-constrained network). */
    maxHealthy: number; // default 0.40 = 40%
  };

  // Float distribution
  floatDistribution: {
    /** % of activities allowed to have totalFloat > highFloatDays. */
    highFloatPctWarn: number; // default 0.25
    highFloatPctCritical: number; // default 0.50
    highFloatDays: number; // default 200 (DCMA-14 uses 44; we tighten for EPC)
    /** Single-activity max float that triggers critical (likely structural defect). */
    maxFloatCriticalDays: number; // default 500
    maxFloatWarnDays: number; // default 200
  };

  // Open ends
  openEnds: {
    /** Activities (excluding project-finish milestones) with no successor. */
    finish: ProportionalCountRule;
    /** Activities (excluding project-start milestones) with no predecessor. */
    start: ProportionalCountRule;
  };

  // Negative float
  negativeFloat: ProportionalCountRule;

  // Dangling activities (high float AND no successor)
  dangling: ProportionalCountRule & {
    /** Float above which an open-ended activity counts as "dangling". */
    floatDays: number; // default 100
  };

  // Logic density (links per remaining activity)
  logicDensity: {
    /** Below this is warning. */
    minHealthy: number; // default 1.5
    /** Below this is critical. */
    minAcceptable: number; // default 1.0
  };

  // Hard constraints
  hardConstraints: {
    pctWarn: number; // default 0.02
    pctCritical: number; // default 0.05
  };

  // Long durations
  longDurations: {
    /** Activities with duration > thresholdDays count as "long". */
    thresholdDays: number; // default 44 (DCMA-14)
    pctWarn: number; // default 0.05
    pctCritical: number; // default 0.15
  };

  /**
   * Scoring is multiplicative, not additive: each issue removes a share of
   * the score still standing rather than a fixed number of points.
   *
   * Flat additive deductions saturated — three criticals at -25 left 25/100,
   * below the D threshold, so a schedule with three modest problems was
   * indistinguishable from one with fifteen severe ones. Every large real
   * schedule bottomed out at F and the grade stopped carrying information.
   *
   * Multiplying keeps the ordering meaningful all the way down (the score
   * approaches 0 but never reaches it) and makes each additional issue cost
   * less in absolute points than the one before — diminishing returns fall
   * out of the arithmetic instead of needing a special case.
   */
  severityWeights: {
    critical: number; // default 0.30 — removes 30% of what's left, at full magnitude
    warning: number; // default 0.17
    info: number; // default 0.02
  };

  /**
   * Share of an issue's weight applied regardless of magnitude (0..1).
   * A defect that has only just crossed its threshold still costs
   * `magnitudeFloor` of the weight; one at full saturation costs all of it.
   *
   * The effective floor is raised where needed so each severity's minimum
   * impact is at least the one below it can reach — see `impactBands` in
   * scorer.ts. Retuning these weights therefore can't make the score
   * non-monotonic across a severity boundary.
   */
  magnitudeFloor: number; // default 0.4

  // Grade thresholds (score >= threshold → grade)
  gradeThresholds: {
    A: number; // 90
    B: number; // 75
    C: number; // 60
    D: number; // 40
    // anything below D is F
  };
}

export const DEFAULT_RULES: ScheduleQualityRules = {
  criticalPathCoverage: {
    minHealthy: 0.05,
    minAcceptable: 0.02,
    maxHealthy: 0.4,
  },
  floatDistribution: {
    highFloatPctWarn: 0.25,
    highFloatPctCritical: 0.5,
    highFloatDays: 200,
    maxFloatCriticalDays: 500,
    maxFloatWarnDays: 200,
  },
  openEnds: {
    // 10% of a network dangling at the finish end is a broken network;
    // 10 open ends on 500 activities is a punch-list item.
    // The floor is deliberately low: it exists to stop a 6-activity
    // schedule going critical on a single open end, not to give a
    // 20-activity schedule a free pass on four of them.
    finish: { warnCount: 1, criticalPct: 0.1, criticalMinCount: 3 },
    // Missing predecessors matter less than missing successors for TIA
    // (impact propagates forward), so the bar sits higher.
    start: { warnCount: 2, criticalPct: 0.15, criticalMinCount: 5 },
  },
  negativeFloat: { warnCount: 1, criticalPct: 0.05, criticalMinCount: 5 },
  dangling: {
    floatDays: 100,
    warnCount: 1,
    criticalPct: 0.05,
    criticalMinCount: 3,
  },
  logicDensity: {
    minHealthy: 1.5,
    minAcceptable: 1.0,
  },
  hardConstraints: {
    pctWarn: 0.02,
    pctCritical: 0.05,
  },
  longDurations: {
    thresholdDays: 44,
    pctWarn: 0.05,
    pctCritical: 0.15,
  },
  severityWeights: {
    critical: 0.3,
    // Tuned so three warnings of moderate magnitude land in C rather than
    // B. Three *marginal* warnings still reach B (~81) — that's intended;
    // `tiaReliable` additionally requires no critical issue, so B is not
    // load-bearing on its own.
    warning: 0.17,
    info: 0.02,
  },
  magnitudeFloor: 0.4,
  gradeThresholds: {
    A: 90,
    B: 75,
    C: 60,
    D: 40,
  },
};

/**
 * The float-distribution histogram buckets used by the UI. Defined here so
 * tests, API responses, and the web component all agree on bucket order.
 */
export const FLOAT_BUCKETS: ReadonlyArray<{
  label: string;
  fromDays: number | null;
  toDays: number | null;
}> = [
  { label: "Negative (over-allocated)", fromDays: null, toDays: -1 },
  { label: "Critical (0d)", fromDays: 0, toDays: 0 },
  { label: "1–50d", fromDays: 1, toDays: 50 },
  { label: "51–100d", fromDays: 51, toDays: 100 },
  { label: "101–200d", fromDays: 101, toDays: 200 },
  { label: "201–500d", fromDays: 201, toDays: 500 },
  { label: ">500d (likely open-end)", fromDays: 501, toDays: null },
];

/** "Hard" constraints break TIA propagation. */
export const HARD_CONSTRAINT_TYPES: ReadonlySet<string> = new Set([
  "snet",
  "snlt",
  "fnet",
  "fnlt",
  "mso",
  "mfo",
]);

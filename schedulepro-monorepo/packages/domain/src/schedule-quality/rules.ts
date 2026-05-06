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
    /** Any activity (excluding project-finish milestones) with no successor. */
    finishWarnCount: number; // default 1 — even one open end is bad
    finishCriticalCount: number; // default 5
    /** Any activity (excluding project-start milestones) with no predecessor. */
    startWarnCount: number; // default 2
    startCriticalCount: number; // default 10
  };

  // Negative float
  negativeFloat: {
    warnCount: number; // default 1
    criticalCount: number; // default 5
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

  // Score deductions per issue
  deductions: {
    critical: number; // default 25
    warning: number; // default 10
    info: number; // default 3
  };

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
    finishWarnCount: 1,
    finishCriticalCount: 5,
    startWarnCount: 2,
    startCriticalCount: 10,
  },
  negativeFloat: {
    warnCount: 1,
    criticalCount: 5,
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
  deductions: {
    critical: 25,
    warning: 10,
    info: 3,
  },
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

/**
 * Schedule Quality Assessment — types
 *
 * The assessment evaluates a CPM-calculated schedule against DCMA-14 inspired
 * rules tuned for Time Impact Analysis reliability. The output is consumed by
 * the API, the web UX (Quality panel + pre-TIA gate dialog), and the worker
 * (post-import auto-run).
 *
 * All inputs are pure data — no Prisma, no DB. Pass in plain dicts and we
 * return a plain report. This makes the module trivially unit-testable.
 */

export type IssueSeverity = "critical" | "warning" | "info";

/**
 * Issue codes are stable identifiers — never rename without a migration. The
 * web UI keys help text + fix instructions off these codes, and audit log
 * rows persist the codes for "Run TIA Anyway" override events.
 */
export type IssueCode =
  | "low_critical_path_coverage"
  | "high_critical_path_coverage"
  | "excessive_high_float"
  | "extreme_max_float"
  | "open_ends"
  | "open_starts"
  | "negative_float"
  | "low_logic_density"
  | "excessive_hard_constraints"
  | "long_duration_activities"
  | "dangling_activities"
  | "cpm_pending";

export interface ScheduleQualityIssue {
  code: IssueCode;
  severity: IssueSeverity;
  title: string;
  /** Human-readable detail with concrete numbers. Safe to show in UI. */
  message: string;
  /** Suggested fix the planner can apply. */
  fixSuggestion: string;
  /** How this issue distorts TIA results. Drives the pre-TIA gate copy. */
  tiaImpact:
    | "under_states_impact"
    | "over_states_impact"
    | "blocks_propagation"
    | "granularity";
  /** Number of activities that triggered the issue. */
  count: number;
  /**
   * 0..1 — how far past its threshold the measurement sits. 0 means the
   * issue only just triggered, 1 means it's saturated. Scales the score
   * deduction so a marginal defect and an egregious one of the same
   * severity don't cost the same. Written into `issuesJson` by the API,
   * but absent from the wire schema, so it's stripped on read-back.
   */
  magnitude: number;
  /** Up to 5 example activity IDs for the UI to link to. */
  exampleActivityIds: string[];
}

export interface FloatBucket {
  /** Bucket label, e.g. "1-50d". */
  label: string;
  /** Inclusive lower bound in working days; null = -∞. */
  fromDays: number | null;
  /** Inclusive upper bound in working days; null = +∞. */
  toDays: number | null;
  count: number;
}

export interface OpenEndActivity {
  activityId: string;
  code: string;
  name: string;
  totalFloat: number | null;
  /** "no_successor" means the activity has no outgoing FS/SS/FF/SF link. */
  kind: "no_successor" | "no_predecessor";
}

export interface ScheduleQualityMetrics {
  totalActivities: number;
  remainingActivities: number;
  completeActivities: number;

  // Critical path
  criticalActivities: number;
  /** % of *remaining* activities on the critical path (0..1). */
  criticalPathCoverage: number;

  // Float distribution
  floatDistribution: FloatBucket[];
  maxFloat: number | null;
  medianFloat: number | null;
  averageFloat: number | null;

  // Open ends
  openFinishCount: number;
  openStartCount: number;
  openEndExamples: OpenEndActivity[];

  // Logic
  totalLinks: number;
  /** Links per activity (excluding completed activities). */
  logicDensity: number;

  // Constraints (work activities only — milestone constraints are
  // contract dates and tracked separately for transparency)
  hardConstraintCount: number;
  hardConstraintPct: number;
  hardConstraintMilestoneCount: number;

  // Durations
  longDurationCount: number;
  longDurationPct: number;

  // Negative float
  negativeFloatCount: number;

  /**
   * False when no remaining activity has a computed total float — i.e.
   * CPM hasn't run on this schedule yet (studio drafts before the
   * engine round-trip). The scorer skips float-derived checks and
   * reports a `cpm_pending` info issue instead.
   */
  floatDataAvailable: boolean;
}

export type ScheduleQualityGrade = "A" | "B" | "C" | "D" | "F";

export interface ScheduleQualityReport {
  /** 0-100, never below 0. */
  score: number;
  grade: ScheduleQualityGrade;
  issues: ScheduleQualityIssue[];
  metrics: ScheduleQualityMetrics;
  /** True if any issue has severity "critical" — drives the pre-TIA gate. */
  hasCriticalIssues: boolean;
  /**
   * Whether the schedule is reliable enough for an EOT claim.
   * Mirrors `grade in ['A','B']`, exposed as a separate field so the contract
   * and UI never have to know the grade thresholds.
   */
  tiaReliable: boolean;
}

// ── Inputs ──────────────────────────────────────────────────────────────

export type ActivityStatus =
  | "not_started"
  | "in_progress"
  | "complete"
  | string;

export type ConstraintTypeInput =
  | "asap"
  | "alap"
  | "snet"
  | "snlt"
  | "fnet"
  | "fnlt"
  | "mso"
  | "mfo"
  | null
  | undefined;

export interface ActivityInput {
  id: string;
  code: string;
  name: string;
  duration: number;
  totalFloat: number | null;
  isCritical: boolean;
  status: ActivityStatus;
  activityType?: "task" | "milestone" | "loe" | "summary" | string;
  constraintType?: ConstraintTypeInput;
}

export interface DependencyInput {
  predecessorId: string;
  successorId: string;
}

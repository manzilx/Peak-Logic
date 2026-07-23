import { z } from "zod";

/**
 * Wire schemas for the Schedule Quality assessment.
 *
 * Mirrors the domain types in `@schedulepro/domain/src/schedule-quality/types.ts`.
 * We don't reuse the domain types directly because Zod runtime validation
 * happens at the API boundary; the domain package stays Zod-free so it can
 * be consumed by both Node services and (eventually) the Python engine via
 * a JSON shape contract.
 */

export const IssueSeveritySchema = z.enum(["critical", "warning", "info"]);
export type IssueSeverity = z.infer<typeof IssueSeveritySchema>;

export const IssueCodeSchema = z.enum([
  "low_critical_path_coverage",
  "high_critical_path_coverage",
  "excessive_high_float",
  "extreme_max_float",
  "open_ends",
  "open_starts",
  "negative_float",
  "low_logic_density",
  "excessive_hard_constraints",
  "long_duration_activities",
  "dangling_activities",
  // Emitted by the domain scorer whenever CPM hasn't run yet — which is
  // every freshly imported project, since floats are null until the first
  // compute job. Omitting it here made `ScheduleQualityReportSchema.parse`
  // throw on read-back for exactly those reports.
  "cpm_pending",
]);
export type IssueCode = z.infer<typeof IssueCodeSchema>;

export const TiaImpactSchema = z.enum([
  "under_states_impact",
  "over_states_impact",
  "blocks_propagation",
  "granularity",
]);
export type TiaImpact = z.infer<typeof TiaImpactSchema>;

export const ScheduleQualityIssueSchema = z.object({
  code: IssueCodeSchema,
  severity: IssueSeveritySchema,
  title: z.string(),
  message: z.string(),
  fixSuggestion: z.string(),
  tiaImpact: TiaImpactSchema,
  count: z.number().int().min(0),
  exampleActivityIds: z.array(z.string()),
});
export type ScheduleQualityIssue = z.infer<typeof ScheduleQualityIssueSchema>;

export const FloatBucketSchema = z.object({
  label: z.string(),
  fromDays: z.number().int().nullable(),
  toDays: z.number().int().nullable(),
  count: z.number().int().min(0),
});
export type FloatBucket = z.infer<typeof FloatBucketSchema>;

export const OpenEndActivitySchema = z.object({
  activityId: z.string(),
  code: z.string(),
  name: z.string(),
  totalFloat: z.number().int().nullable(),
  kind: z.enum(["no_successor", "no_predecessor"]),
});
export type OpenEndActivity = z.infer<typeof OpenEndActivitySchema>;

export const ScheduleQualityMetricsSchema = z.object({
  totalActivities: z.number().int().min(0),
  remainingActivities: z.number().int().min(0),
  completeActivities: z.number().int().min(0),
  criticalActivities: z.number().int().min(0),
  criticalPathCoverage: z.number().min(0).max(1),
  floatDistribution: z.array(FloatBucketSchema),
  maxFloat: z.number().nullable(),
  medianFloat: z.number().nullable(),
  averageFloat: z.number().nullable(),
  openFinishCount: z.number().int().min(0),
  openStartCount: z.number().int().min(0),
  openEndExamples: z.array(OpenEndActivitySchema),
  totalLinks: z.number().int().min(0),
  logicDensity: z.number().min(0),
  hardConstraintCount: z.number().int().min(0),
  hardConstraintPct: z.number().min(0).max(1),
  longDurationCount: z.number().int().min(0),
  longDurationPct: z.number().min(0).max(1),
  negativeFloatCount: z.number().int().min(0),
});
export type ScheduleQualityMetrics = z.infer<
  typeof ScheduleQualityMetricsSchema
>;

export const ScheduleQualityGradeSchema = z.enum(["A", "B", "C", "D", "F"]);
export type ScheduleQualityGrade = z.infer<typeof ScheduleQualityGradeSchema>;

/** What triggered the assessment to run; persisted on the report row. */
export const QualityTriggerSchema = z.enum([
  "import",
  "manual",
  "pre_tia",
  "auto_fix",
]);
export type QualityTrigger = z.infer<typeof QualityTriggerSchema>;

/**
 * The full report. Returned by GET /projects/:id/quality and stored in the
 * `ScheduleQualityReport` table as `metricsJson` + `issuesJson`. The
 * top-level `score`, `grade`, `tiaReliable`, `hasCriticalIssues`,
 * `triggeredBy` and `computedAt` fields are stored as columns to enable
 * trend queries without JSON unpacking.
 */
export const ScheduleQualityReportSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  score: z.number().int().min(0).max(100),
  grade: ScheduleQualityGradeSchema,
  hasCriticalIssues: z.boolean(),
  tiaReliable: z.boolean(),
  triggeredBy: QualityTriggerSchema,
  computedAt: z.string(),
  issues: z.array(ScheduleQualityIssueSchema),
  metrics: ScheduleQualityMetricsSchema,
});
export type ScheduleQualityReport = z.infer<typeof ScheduleQualityReportSchema>;

/**
 * Lightweight history-row view — just the score/grade/timestamp for trend
 * lines. Used by GET /projects/:id/quality/history.
 */
export const ScheduleQualityHistoryEntrySchema = z.object({
  id: z.string(),
  score: z.number().int().min(0).max(100),
  grade: ScheduleQualityGradeSchema,
  hasCriticalIssues: z.boolean(),
  tiaReliable: z.boolean(),
  triggeredBy: QualityTriggerSchema,
  computedAt: z.string(),
});
export type ScheduleQualityHistoryEntry = z.infer<
  typeof ScheduleQualityHistoryEntrySchema
>;

/**
 * Body for POST /projects/:id/quality/run — caller can override the
 * trigger reason. Defaults to "manual" if omitted.
 */
export const RunScheduleQualitySchema = z.object({
  triggeredBy: QualityTriggerSchema.default("manual"),
});
export type RunScheduleQuality = z.infer<typeof RunScheduleQualitySchema>;

/**
 * Body for POST /projects/:id/quality/auto-fix — applies a one-shot fix to
 * a known issue code. Initially we support `open_ends` (link orphan
 * activities to project finish milestone). Future: more codes.
 */
export const AutoFixScheduleQualitySchema = z.object({
  issueCode: IssueCodeSchema,
  /**
   * Optional override of the project-finish milestone activity id. If
   * omitted, the service infers it (largest early_finish or matching
   * name patterns).
   */
  projectFinishActivityId: z.string().optional(),
});
export type AutoFixScheduleQuality = z.infer<
  typeof AutoFixScheduleQualitySchema
>;

export const AutoFixResultSchema = z.object({
  issueCode: IssueCodeSchema,
  fixedCount: z.number().int().min(0),
  message: z.string(),
  /** New report computed after the fix was applied. */
  report: ScheduleQualityReportSchema,
});
export type AutoFixResult = z.infer<typeof AutoFixResultSchema>;

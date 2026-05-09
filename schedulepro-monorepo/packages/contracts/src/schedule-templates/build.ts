import { z } from "zod";

/**
 * Wire schemas for the "Build from Scratch" workflow.
 *
 * `POST /projects/build-from-template` takes a project name + start
 * date + template id (+ optional overrides) and returns the new
 * project's id along with the populated activity/WBS counts and
 * the post-build Schedule Quality assessment.
 *
 * The endpoint runs a deterministic pipeline:
 *   1. Create Project + WBS + Activities + Dependencies from the
 *      named template via the domain instantiator.
 *   2. Trigger CPM in the Python engine to compute floats /
 *      isCritical.
 *   3. Run Schedule Quality. If grade < A, apply auto-fix loops
 *      (link open ends to project finish) until grade ≥ A. If we
 *      can't get there, return the report with `finalGrade`
 *      anyway — never block the user from creating, just signal.
 */

export const ScheduleTemplateIdSchema = z.enum([
  "blank",
  "generic-epc",
  "hydro-epc",
]);
export type ScheduleTemplateId = z.infer<typeof ScheduleTemplateIdSchema>;

/**
 * Inline activity/dependency overrides — the wizard's edit step
 * sends the user's customised list back to the API instead of
 * re-instantiating the template fresh. Validated as the same shape
 * the domain instantiator emits so the service can use it directly.
 */
export const BuildActivityOverrideSchema = z.object({
  code: z.string().min(1),
  wbsCode: z.string().min(1),
  name: z.string().min(1),
  duration: z.number().int().min(0),
  activityType: z.enum(["task", "milestone", "loe", "summary"]),
  responsibility: z.enum(["contractor", "employer", "neutral", "by_others"]),
  constraintType: z
    .enum(["asap", "alap", "snet", "snlt", "fnet", "fnlt", "mso", "mfo"])
    .optional(),
  constraintDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  description: z.string().optional(),
});

export const BuildDependencyOverrideSchema = z.object({
  predecessorCode: z.string().min(1),
  successorCode: z.string().min(1),
  type: z.enum(["fs", "ss", "ff", "sf"]),
  lagDays: z.number().int(),
  description: z.string().optional(),
});

export const BuildFromTemplateRequestSchema = z.object({
  /** Existing project id to populate. The endpoint refuses to
   *  overwrite if the project already has any activities, so
   *  callers should create + redirect to a fresh project. */
  projectId: z.string().min(1),
  templateId: ScheduleTemplateIdSchema,
  /** ISO date 'YYYY-MM-DD'. Hard-constraint anchors resolve against this. */
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** When present, use these activities instead of instantiating the
   *  named template. The template's WBS metadata is still used for
   *  package naming. */
  customActivities: z.array(BuildActivityOverrideSchema).optional(),
  customDependencies: z.array(BuildDependencyOverrideSchema).optional(),
});
export type BuildFromTemplateRequest = z.infer<
  typeof BuildFromTemplateRequestSchema
>;
export type BuildActivityOverride = z.infer<typeof BuildActivityOverrideSchema>;
export type BuildDependencyOverride = z.infer<
  typeof BuildDependencyOverrideSchema
>;

export const BuildFromTemplateResultSchema = z.object({
  projectId: z.string(),
  templateId: ScheduleTemplateIdSchema,
  activitiesCreated: z.number().int().min(0),
  dependenciesCreated: z.number().int().min(0),
  /** Auto-fix iterations performed (links added to project finish). */
  autoFixesApplied: z.number().int().min(0),
  /** Final Schedule Quality grade after auto-fix. */
  finalGrade: z.enum(["A", "B", "C", "D", "F"]),
  finalScore: z.number().int().min(0).max(100),
  /** True if the build hit Grade A (or B with no critical issues). */
  passedQualityGate: z.boolean(),
  /** Project finish date the CPM forward pass produced. */
  projectFinish: z.string().nullable(),
  /** Net of the auto-fix log + any caveats. */
  message: z.string(),
});
export type BuildFromTemplateResult = z.infer<
  typeof BuildFromTemplateResultSchema
>;

/**
 * Lightweight summary for the picker UI — id + name + tagline +
 * counts. The detailed Mermaid preview is built client-side from
 * the same domain templates so we don't ship the full payload here.
 */
export const ScheduleTemplateSummarySchema = z.object({
  id: ScheduleTemplateIdSchema,
  name: z.string(),
  tagline: z.string(),
  description: z.string(),
  typicalDurationDays: z.number().int().min(1),
  packageCount: z.number().int().min(0),
  activityCount: z.number().int().min(0),
});
export type ScheduleTemplateSummary = z.infer<
  typeof ScheduleTemplateSummarySchema
>;

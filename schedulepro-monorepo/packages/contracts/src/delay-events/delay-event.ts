import { z } from "zod";

export const DelayTypeSchema = z.enum([
  "duration_extension",
  "late_start",
  "suspension",
  "added_activity"
]);

export const ResponsibilitySchema = z.enum([
  "employer",
  "contractor",
  "neutral"
]);

export const DelayCategorySchema = z.enum([
  "access",
  "design",
  "weather",
  "variation",
  "rfi",
  "material",
  "subcontractor",
  "permit",
  "other"
]);

export const DelayEventStatusSchema = z.enum([
  "draft",
  "approved",
  "rejected"
]);

export const DelayEventSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  delayType: DelayTypeSchema,
  responsibility: ResponsibilitySchema,
  category: DelayCategorySchema,
  startDate: z.string(),
  durationDays: z.number().int(),
  status: DelayEventStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  affectedActivityIds: z.array(z.string()).optional()
});

export type DelayEvent = z.infer<typeof DelayEventSchema>;

export const CreateDelayEventSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(""),
  delayType: DelayTypeSchema.default("duration_extension"),
  responsibility: ResponsibilitySchema.default("employer"),
  category: DelayCategorySchema.default("other"),
  startDate: z.string().min(1),
  durationDays: z.number().int().min(1),
  affectedActivityIds: z.array(z.string()).default([])
});

export type CreateDelayEvent = z.infer<typeof CreateDelayEventSchema>;

export const UpdateDelayEventSchema = CreateDelayEventSchema.omit({
  projectId: true
}).partial();

export type UpdateDelayEvent = z.infer<typeof UpdateDelayEventSchema>;

export const UpdateDelayEventStatusSchema = z.object({
  status: DelayEventStatusSchema
});

export type UpdateDelayEventStatus = z.infer<
  typeof UpdateDelayEventStatusSchema
>;

// ── Suggest activities for a delay window ───────────────────────
// The user picks a delay's start date + duration on the form. We
// compute "what activities are actually exposed to this delay" with a
// deterministic query: in-progress activities OR not-started activities
// whose planned_start falls inside the window AND whose total_float is
// less than the delay duration (so the delay can't be fully absorbed).
// Returned sorted by float ascending then by start, so the picker can
// pre-fill the most-critical activities first.
//
// Replaces the current pain where the user has to manually figure out
// which activities to pick — our hydro_power case showed the user
// picking 45 "...-01" entry-point activities (mostly already complete)
// and getting 0d EOT because none were on the actual driving chain.
export const SuggestDelayActivitiesRequestSchema = z.object({
  projectId: z.string().min(1),
  startDate: z.string().min(1),       // ISO date 'YYYY-MM-DD'
  durationDays: z.number().int().min(1),
  /**
   * Float ceiling — only return activities with totalFloat strictly
   * less than this. Defaults to durationDays (any float that big or
   * larger absorbs the entire delay so the activity wouldn't push the
   * finish). Override to widen / narrow the picker.
   */
  maxFloatDays: z.number().int().min(0).optional(),
});
export type SuggestDelayActivitiesRequest = z.infer<
  typeof SuggestDelayActivitiesRequestSchema
>;

export const DelayActivityCandidateSchema = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  status: z.string(),                  // not_started | in_progress
  earlyStart: z.string().nullable(),
  earlyFinish: z.string().nullable(),
  totalFloat: z.number().int().nullable(),
  isCritical: z.boolean(),
  /**
   * Why this activity made the suggestion list. One of:
   *   "in_progress"             — currently in progress
   *   "starts_in_window"        — NOT_STARTED, planned start ∈ window
   *   "finishes_in_window"      — NOT_STARTED, ES before window but
   *                               EF inside (rare on EPC schedules)
   */
  reason: z.string(),
});
export type DelayActivityCandidate = z.infer<
  typeof DelayActivityCandidateSchema
>;

export const SuggestDelayActivitiesResponseSchema = z.object({
  windowStart: z.string(),
  windowEnd: z.string(),
  durationDays: z.number().int(),
  totalCandidates: z.number().int(),
  criticalCount: z.number().int(),
  candidates: z.array(DelayActivityCandidateSchema),
});
export type SuggestDelayActivitiesResponse = z.infer<
  typeof SuggestDelayActivitiesResponseSchema
>;

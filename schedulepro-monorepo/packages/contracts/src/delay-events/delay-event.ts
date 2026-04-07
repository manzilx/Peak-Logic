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

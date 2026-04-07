import { z } from "zod";

export const BaselineTypeEnum = z.enum(["ORIGINAL", "REBASELINE", "FORECAST"]);
export type BaselineType = z.infer<typeof BaselineTypeEnum>;

export const BaselineSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  baselineType: BaselineTypeEnum,
  isActive: z.boolean(),
  approvedBy: z.string().nullable(),
  approvedAt: z.string().nullable(),
  createdAt: z.string(),
  activityCount: z.number().int().optional(),
});

export type Baseline = z.infer<typeof BaselineSchema>;

export const CreateBaselineSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(""),
  baselineType: BaselineTypeEnum.default("FORECAST"),
});

export type CreateBaseline = z.infer<typeof CreateBaselineSchema>;

export const UpdateBaselineSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  baselineType: BaselineTypeEnum.optional(),
  isActive: z.boolean().optional(),
  approvedBy: z.string().nullable().optional(),
  approvedAt: z.string().nullable().optional(),
});

export type UpdateBaseline = z.infer<typeof UpdateBaselineSchema>;

export const BaselineActivitySchema = z.object({
  id: z.string().min(1),
  baselineId: z.string().min(1),
  activityId: z.string().min(1),
  plannedStart: z.string(),
  plannedFinish: z.string(),
  duration: z.number().int(),
  totalFloat: z.number().int().nullable(),
  isCritical: z.boolean(),
});

export type BaselineActivity = z.infer<typeof BaselineActivitySchema>;

export const BaselineComparisonSchema = z.object({
  activityId: z.string().min(1),
  code: z.string(),
  name: z.string(),
  baselineStart: z.string().nullable(),
  baselineFinish: z.string().nullable(),
  currentStart: z.string().nullable(),
  currentFinish: z.string().nullable(),
  startVarianceDays: z.number().int().nullable(),
  finishVarianceDays: z.number().int().nullable(),
});

export type BaselineComparison = z.infer<typeof BaselineComparisonSchema>;

import { z } from "zod";

export const ActivityTypeSchema = z.enum([
  "task",
  "milestone",
  "loe",
  "summary"
]);

export const ActivityStatusSchema = z.enum([
  "not_started",
  "in_progress",
  "complete"
]);

export const ConstraintTypeSchema = z.enum([
  "asap",
  "alap",
  "snet",
  "snlt",
  "fnet",
  "fnlt",
  "mso",
  "mfo"
]);

export const ActivitySchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  wbsId: z.string().nullable(),
  calendarId: z.string().nullable(),
  code: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  activityType: ActivityTypeSchema,
  duration: z.number().int(),
  percentComplete: z.number(),
  status: ActivityStatusSchema,

  plannedStart: z.string().nullable(),
  plannedFinish: z.string().nullable(),
  actualStart: z.string().nullable(),
  actualFinish: z.string().nullable(),

  earlyStart: z.string().nullable(),
  earlyFinish: z.string().nullable(),
  lateStart: z.string().nullable(),
  lateFinish: z.string().nullable(),
  totalFloat: z.number().int().nullable(),
  freeFloat: z.number().int().nullable(),
  isCritical: z.boolean(),

  constraintType: ConstraintTypeSchema.nullable(),
  constraintDate: z.string().nullable(),

  createdAt: z.string(),
  updatedAt: z.string()
});

export type Activity = z.infer<typeof ActivitySchema>;

export const CreateActivitySchema = z.object({
  projectId: z.string().min(1),
  wbsId: z.string().nullable().default(null),
  calendarId: z.string().nullable().default(null),
  code: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(""),
  activityType: ActivityTypeSchema.default("task"),
  duration: z.number().int().default(0),
  percentComplete: z.number().default(0),
  status: ActivityStatusSchema.default("not_started"),
  plannedStart: z.string().nullable().default(null),
  plannedFinish: z.string().nullable().default(null),
  actualStart: z.string().nullable().default(null),
  actualFinish: z.string().nullable().default(null),
  constraintType: ConstraintTypeSchema.nullable().default(null),
  constraintDate: z.string().nullable().default(null)
});

export type CreateActivity = z.infer<typeof CreateActivitySchema>;

export const UpdateActivitySchema = CreateActivitySchema.omit({
  projectId: true
}).partial();

export type UpdateActivity = z.infer<typeof UpdateActivitySchema>;

export const ActivityFilterSchema = z.object({
  projectId: z.string().min(1),
  wbsId: z.string().optional(),
  status: ActivityStatusSchema.optional(),
  isCritical: z.boolean().optional(),
  search: z.string().optional(),
  page: z.number().int().default(1),
  pageSize: z.number().int().default(50)
});

export type ActivityFilter = z.infer<typeof ActivityFilterSchema>;

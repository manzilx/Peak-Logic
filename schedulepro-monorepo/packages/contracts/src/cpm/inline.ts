import { z } from "zod";

/**
 * Wire schema for the stateless / inline CPM endpoint.
 *
 * Used by the Build-from-Scratch wizard's edit step so the live
 * ES/EF/LS/LF/TF/FF preview comes from the same engine that runs
 * at commit time. No database access on either side; activities
 * + dependencies travel as JSON.
 */

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export const InlineActivitySchema = z.object({
  id: z.string().min(1),
  duration: z.number().int().min(0).default(0),
  calendarId: z.string().nullable().optional(),
  actualStart: z.string().regex(ISO_DATE).nullable().optional(),
  actualFinish: z.string().regex(ISO_DATE).nullable().optional(),
  plannedStart: z.string().regex(ISO_DATE).nullable().optional(),
  constraintType: z
    .enum(["asap", "alap", "snet", "snlt", "fnet", "fnlt", "mso", "mfo"])
    .nullable()
    .optional(),
  constraintDate: z.string().regex(ISO_DATE).nullable().optional(),
  status: z
    .enum(["not_started", "in_progress", "complete"])
    .nullable()
    .optional(),
  percentComplete: z.number().min(0).max(1).nullable().optional(),
});
export type InlineActivity = z.infer<typeof InlineActivitySchema>;

export const InlineDependencySchema = z.object({
  predecessorId: z.string().min(1),
  successorId: z.string().min(1),
  type: z.enum(["FS", "SS", "FF", "SF"]).default("FS"),
  lagDays: z.number().int().default(0),
});
export type InlineDependency = z.infer<typeof InlineDependencySchema>;

export const InlineCalendarSchema = z.object({
  id: z.string().nullable().optional(),
  /** Bitmask: Mon=1, Tue=2, Wed=4, Thu=8, Fri=16, Sat=32, Sun=64. 63=Mon-Sat. */
  workDays: z.number().int().min(0).max(127).default(63),
  holidays: z.array(z.string().regex(ISO_DATE)).default([]),
  extraWorkDays: z.array(z.string().regex(ISO_DATE)).default([]),
});
export type InlineCalendar = z.infer<typeof InlineCalendarSchema>;

export const RunInlineCpmRequestSchema = z.object({
  activities: z.array(InlineActivitySchema),
  dependencies: z.array(InlineDependencySchema),
  calendars: z.array(InlineCalendarSchema).default([]),
  projectStart: z.string().regex(ISO_DATE),
  dataDate: z.string().regex(ISO_DATE).nullable().optional(),
});
export type RunInlineCpmRequest = z.infer<typeof RunInlineCpmRequestSchema>;

export const InlineActivityResultSchema = z.object({
  id: z.string(),
  earlyStart: z.string().nullable(),
  earlyFinish: z.string().nullable(),
  lateStart: z.string().nullable(),
  lateFinish: z.string().nullable(),
  totalFloat: z.number().int(),
  freeFloat: z.number().int(),
  isCritical: z.boolean(),
});
export type InlineActivityResult = z.infer<typeof InlineActivityResultSchema>;

export const RunInlineCpmResponseSchema = z.object({
  status: z.enum(["completed", "failed"]),
  projectFinish: z.string().nullable(),
  activities: z.array(InlineActivityResultSchema),
  errors: z.array(z.string()),
});
export type RunInlineCpmResponse = z.infer<typeof RunInlineCpmResponseSchema>;

import { z } from "zod";

export const CalendarSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  name: z.string().min(1),
  workDays: z.number().int(), // bitmask: Mon=1,Tue=2,Wed=4,Thu=8,Fri=16,Sat=32,Sun=64
  hoursPerDay: z.number(),
  isDefault: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string()
});

export type Calendar = z.infer<typeof CalendarSchema>;

export const CreateCalendarSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().min(1),
  workDays: z.number().int().default(63),
  hoursPerDay: z.number().default(8.5),
  isDefault: z.boolean().default(false)
});

export type CreateCalendar = z.infer<typeof CreateCalendarSchema>;

export const UpdateCalendarSchema = CreateCalendarSchema.omit({
  projectId: true
}).partial();

export type UpdateCalendar = z.infer<typeof UpdateCalendarSchema>;

// ── Calendar Exceptions ────────────────────────

export const CalendarExceptionSchema = z.object({
  id: z.string().min(1),
  calendarId: z.string().min(1),
  date: z.string(), // ISO date
  isWorking: z.boolean(),
  description: z.string()
});

export type CalendarException = z.infer<typeof CalendarExceptionSchema>;

export const CreateCalendarExceptionSchema = z.object({
  calendarId: z.string().min(1),
  date: z.string().min(1),
  isWorking: z.boolean().default(false),
  description: z.string().default("")
});

export type CreateCalendarException = z.infer<
  typeof CreateCalendarExceptionSchema
>;

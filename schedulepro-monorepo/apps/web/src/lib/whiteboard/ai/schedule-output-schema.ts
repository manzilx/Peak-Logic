import { z } from "zod";

export const AiScheduleOutputSchema = z.object({
  wbs: z.array(
    z.object({
      code: z.string(),
      name: z.string(),
      parentCode: z.string().nullable(),
    })
  ),
  activities: z.array(
    z.object({
      code: z.string(),
      name: z.string(),
      wbsCode: z.string(),
      duration: z.number().int().min(0),
      activityType: z.enum(["task", "milestone"]),
    })
  ),
  dependencies: z.array(
    z.object({
      predecessorCode: z.string(),
      successorCode: z.string(),
      depType: z.enum(["FS", "SS", "FF", "SF"]),
      lag: z.number().int().default(0),
    })
  ),
});

export type AiScheduleOutput = z.infer<typeof AiScheduleOutputSchema>;

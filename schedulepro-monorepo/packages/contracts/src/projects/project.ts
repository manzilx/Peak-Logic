import { z } from "zod";

export const ProjectStatusSchema = z.enum(["draft", "active", "archived"]);

export const ProjectSummarySchema = z.object({
  id: z.string().min(1),
  organizationId: z.string().min(1),
  name: z.string().min(1),
  status: ProjectStatusSchema,
  dataDate: z.string().nullable(),
  startDate: z.string().nullable().optional(),
  finishDate: z.string().nullable().optional()
});

export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;

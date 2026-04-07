import { z } from "zod";

// ── Export Job Schemas ────────────────────────

export const ExportFormatSchema = z.enum(["pdf", "xlsx", "csv", "json"]);

export const ExportJobStatusSchema = z.enum([
  "pending",
  "processing",
  "completed",
  "failed"
]);

export const CreateExportJobSchema = z.object({
  projectId: z.string().min(1),
  format: ExportFormatSchema,
  /** Optional: only export specific sections */
  sections: z
    .array(z.enum(["activities", "wbs", "resources", "dependencies", "summary"]))
    .optional()
});

export const ExportJobSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  format: ExportFormatSchema,
  status: ExportJobStatusSchema,
  fileName: z.string(),
  fileUrl: z.string().nullable().optional(),
  fileSize: z.number().int().nonnegative().nullable().optional(),
  errorLog: z.string().nullable().optional(),
  createdAt: z.string()
});

export const ExportQueuePayloadSchema = z.object({
  exportJobId: z.string().min(1)
});

export const EXPORT_QUEUE_NAME = "export-jobs";
export const RUN_EXPORT_JOB = "run-export-job";

export type CreateExportJob = z.infer<typeof CreateExportJobSchema>;
export type ExportJob = z.infer<typeof ExportJobSchema>;
export type ExportQueuePayload = z.infer<typeof ExportQueuePayloadSchema>;

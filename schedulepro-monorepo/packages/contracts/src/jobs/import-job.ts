import { z } from "zod";

export const MAX_IMPORT_FILE_BYTES = 20 * 1024 * 1024; // 20 MB
export const MAX_IMPORT_FILE_BASE64_CHARS = Math.ceil(MAX_IMPORT_FILE_BYTES / 3) * 4 + 4;

// ── Import Job Schemas ────────────────────────

export const ImportFormatSchema = z.enum(["xer", "xlsx", "csv"]);

export const ImportJobStatusSchema = z.enum([
  "pending",
  "processing",
  "completed",
  "failed"
]);

export const CreateImportJobSchema = z.object({
  projectId: z.string().min(1),
  format: ImportFormatSchema,
  fileName: z.string().min(1),
  fileUrl: z.string().optional(),
  fileContent: z.string()
    .max(MAX_IMPORT_FILE_BASE64_CHARS, "File exceeds the 20 MB import limit")
    .regex(/^[A-Za-z0-9+/]*={0,2}$/, "fileContent must be base64")
    .optional()  // base64-encoded file content
});

export const ImportJobSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  format: ImportFormatSchema,
  status: ImportJobStatusSchema,
  fileName: z.string(),
  fileUrl: z.string().optional(),
  activitiesCreated: z.number().int().nonnegative(),
  errorLog: z.string().nullable().optional(),
  createdAt: z.string()
});

export const ImportQueuePayloadSchema = z.object({
  importJobId: z.string().min(1)
});

export const IMPORT_QUEUE_NAME = "import-jobs";
export const RUN_IMPORT_JOB = "run-import-job";

export type CreateImportJob = z.infer<typeof CreateImportJobSchema>;
export type ImportJob = z.infer<typeof ImportJobSchema>;
export type ImportQueuePayload = z.infer<typeof ImportQueuePayloadSchema>;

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

// Structured result of an XER (Primavera P6) import, stored on the job.
// Dates are ISO YYYY-MM-DD.
const SummaryDateSchema = z.string().nullable();

export const XerImportSummarySchema = z.object({
  kind: z.literal("xer"),
  version: z.literal(1),
  project: z.object({ id: z.string(), name: z.string() }),
  calendars: z.array(
    z.object({
      name: z.string(),
      workDays: z.number().int(),
      hoursPerDay: z.number(),
      isDefault: z.boolean(),
      activityCount: z.number().int(),
      holidayCount: z.number().int(),
      workingExceptionCount: z.number().int(),
      source: z.enum(["clndr_data", "hours_inferred", "assumed"])
    })
  ),
  durations: z.object({
    activities: z.number().int(),
    changedVsLegacyRule: z.number().int(),
    fractionalRounded: z.number().int(),
    legacyTotalDays: z.number().int(),
    importedTotalDays: z.number().int()
  }),
  relationships: z.object({
    imported: z.number().int(),
    dropped: z.number().int(),
    duplicatesCollapsed: z.number().int(),
    lagsApproximated: z.number().int(),
    lagCalendar: z.string()
  }),
  progress: z.object({
    complete: z.number().int(),
    inProgress: z.number().int(),
    notStarted: z.number().int(),
    statusCorrectedFromDates: z.number().int(),
    remainingExceedsOriginal: z.number().int()
  }),
  constraints: z.object({
    imported: z.number().int(),
    honoured: z.number().int(),
    notModelled: z.record(z.string(), z.number().int()),
    secondaryIgnored: z.number().int()
  }),
  finish: z.object({
    p6: SummaryDateSchema,
    engine: SummaryDateSchema,
    deltaCalendarDays: z.number().int().nullable()
  }),
  dataDate: z.object({ p6: SummaryDateSchema, engineDerived: SummaryDateSchema }),
  critical: z.object({ p6: z.number().int(), engine: z.number().int() }),
  unsupported: z.array(z.string()),
  warnings: z.array(z.string())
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
  summary: XerImportSummarySchema.nullable().optional(),
  createdAt: z.string()
});

export const ImportQueuePayloadSchema = z.object({
  importJobId: z.string().min(1)
});

export const IMPORT_QUEUE_NAME = "import-jobs";
export const RUN_IMPORT_JOB = "run-import-job";

export type CreateImportJob = z.infer<typeof CreateImportJobSchema>;
export type XerImportSummary = z.infer<typeof XerImportSummarySchema>;
export type ImportJob = z.infer<typeof ImportJobSchema>;
export type ImportQueuePayload = z.infer<typeof ImportQueuePayloadSchema>;

import { z } from "zod";

export const ComputeJobTypeSchema = z.enum([
  "cpm",
  "tia",
  "monte_carlo",
  "optioneering",
  "resource_leveling"
]);

export const ComputeJobStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed"
]);

export const CreateComputeJobSchema = z.object({
  projectId: z.string().min(1),
  type: ComputeJobTypeSchema,
  // Optional params for specific job types
  baselineId: z.string().min(1).optional(),
  delayEventIds: z.array(z.string().min(1)).optional(),
  iterations: z.number().int().positive().optional(),
  uncertainty: z.number().min(0).max(1).optional(),
  maxScenarios: z.number().int().positive().optional(),
  maxShiftDays: z.number().int().nonnegative().optional(),
  applyShifts: z.boolean().optional()
});

export const ComputeJobResultSchema = z
  .object({
    engineStatus: z.string().optional(),
    // CPM
    projectFinish: z.string().nullable().optional(),
    // TIA
    baselineFinish: z.string().nullable().optional(),
    impactedFinish: z.string().nullable().optional(),
    totalEmployerDelay: z.number().optional(),
    totalContractorDelay: z.number().optional(),
    totalNeutralDelay: z.number().optional(),
    netEot: z.number().optional(),
    delayImpacts: z.array(z.record(z.string(), z.unknown())).optional(),
    waterfallSteps: z.array(z.record(z.string(), z.unknown())).optional(),
    // Monte Carlo
    iterations: z.number().optional(),
    deterministicFinish: z.string().nullable().optional(),
    p50Finish: z.string().nullable().optional(),
    p80Finish: z.string().nullable().optional(),
    p95Finish: z.string().nullable().optional(),
    meanFinish: z.string().nullable().optional(),
    stdDevDays: z.number().optional(),
    criticality: z.array(z.record(z.string(), z.unknown())).optional(),
    // Optioneering
    totalGenerated: z.number().optional(),
    totalEvaluated: z.number().optional(),
    elapsedSeconds: z.number().optional(),
    scenarios: z.array(z.record(z.string(), z.unknown())).optional(),
    // Resource Leveling
    beforeOverallocations: z.number().optional(),
    afterOverallocations: z.number().optional(),
    activitiesShifted: z.number().optional(),
    totalShiftDays: z.number().optional(),
    shifts: z.array(z.record(z.string(), z.unknown())).optional(),
  })
  .partial();

export const ComputeJobSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  type: ComputeJobTypeSchema,
  status: ComputeJobStatusSchema,
  errorMessage: z.string().nullable().optional(),
  result: ComputeJobResultSchema.nullable().optional()
});

export const ComputeQueuePayloadSchema = z.object({
  computeJobId: z.string().min(1)
});

export const COMPUTE_QUEUE_NAME = "compute-jobs";
export const RUN_COMPUTE_JOB = "run-compute-job";

export type CreateComputeJob = z.infer<typeof CreateComputeJobSchema>;
export type ComputeJob = z.infer<typeof ComputeJobSchema>;
export type ComputeQueuePayload = z.infer<typeof ComputeQueuePayloadSchema>;

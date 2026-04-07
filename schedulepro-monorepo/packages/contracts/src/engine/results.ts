import { z } from "zod";

// ── CPM Result ─────────────────────────────────

export const CpmResultSchema = z.object({
  projectId: z.string(),
  status: z.string(),
  projectFinish: z.string().nullable()
});

export type CpmResult = z.infer<typeof CpmResultSchema>;

// ── TIA Result ─────────────────────────────────

export const TiaDelayImpactSchema = z.object({
  delayEventId: z.number(),
  delayEventName: z.string(),
  responsibility: z.string(),
  category: z.string(),
  impactDays: z.number().int(),
  wasCritical: z.boolean(),
  eotEntitled: z.number().int(),
  narrative: z.string()
});

export const TiaResultSchema = z.object({
  projectId: z.string(),
  status: z.string(),
  baselineFinish: z.string().nullable(),
  impactedFinish: z.string().nullable(),
  totalEmployerDelay: z.number().int(),
  totalContractorDelay: z.number().int(),
  totalNeutralDelay: z.number().int(),
  netEot: z.number().int(),
  delayImpacts: z.array(TiaDelayImpactSchema)
});

export type TiaResult = z.infer<typeof TiaResultSchema>;

// ── Monte Carlo Result ─────────────────────────

export const MonteCarloResultSchema = z.object({
  projectId: z.string(),
  status: z.string(),
  iterations: z.number().int(),
  deterministicFinish: z.string().nullable(),
  p50Finish: z.string().nullable(),
  p80Finish: z.string().nullable(),
  p95Finish: z.string().nullable(),
  meanFinish: z.string().nullable(),
  stdDevDays: z.number()
});

export type MonteCarloResult = z.infer<typeof MonteCarloResultSchema>;

// ── Optioneering Result ────────────────────────

export const OptioneeringScenarioSchema = z.object({
  id: z.number(),
  name: z.string(),
  projectFinish: z.string().nullable(),
  daysSaved: z.number().int(),
  overallScore: z.number(),
  strategy: z.string()
});

export const OptioneeringResultSchema = z.object({
  projectId: z.string(),
  status: z.string(),
  baselineFinish: z.string().nullable(),
  totalGenerated: z.number().int(),
  totalEvaluated: z.number().int(),
  scenarios: z.array(OptioneeringScenarioSchema)
});

export type OptioneeringResult = z.infer<typeof OptioneeringResultSchema>;

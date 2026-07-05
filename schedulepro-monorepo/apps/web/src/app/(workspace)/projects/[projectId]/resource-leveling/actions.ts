"use server";

import { z } from "zod";

// ── Zod schema for AI leveling output ────────

const LevelingRecommendationSchema = z.object({
  summary: z.string().describe("2-3 sentence executive summary of the overallocation situation and recommended strategy"),
  overallocatedResources: z.array(z.object({
    resourceName: z.string(),
    severity: z.enum(["critical", "high", "medium", "low"]),
    explanation: z.string().describe("Why this resource is overallocated and its impact"),
  })),
  recommendations: z.array(z.object({
    activityCode: z.string(),
    activityName: z.string(),
    resourceName: z.string(),
    action: z.enum(["shift", "split", "reduce_units", "reassign", "extend_duration"]),
    shiftDays: z.number().nullable().describe("Days to shift forward (for shift action)"),
    explanation: z.string().describe("Why this specific action resolves the conflict"),
    priority: z.enum(["high", "medium", "low"]),
  })),
  risks: z.array(z.string()).describe("Potential risks of the proposed leveling plan"),
  projectImpact: z.string().describe("Expected impact on project completion date"),
});

export type LevelingRecommendation = z.infer<typeof LevelingRecommendationSchema>;

// ── Input types ──────────────────────────────

interface OverallocationInput {
  resourceName: string;
  resourceType: string;
  capacity: number;
  peakDemand: number;
  peakDate: string;
  overallocationPct: number;
  conflictingActivities: { code: string; name: string; units: number }[];
}

interface ResourceSummary {
  name: string;
  resourceType: string;
  maxUnits: number;
  assignmentCount: number;
  assignments: {
    activityCode: string;
    activityName: string;
    duration: number;
    earlyStart: string | null;
    earlyFinish: string | null;
    units: number;
    totalFloat: number | null;
    isCritical: boolean;
    status: string;
  }[];
}

// ── Server action ────────────────────────────

export async function aiLevelingAction(input: {
  projectName: string;
  overallocations: OverallocationInput[];
  resources: ResourceSummary[];
}) {
  const { generateObject } = await import("ai");
  const { createDeepSeek } = await import("@ai-sdk/deepseek");

  const deepseek = createDeepSeek({ apiKey: process.env.DEEPSEEK_API_KEY ?? "" });
  const model = process.env.DEEPSEEK_MODEL ?? "deepseek-v4-flash";

  const overallocationText = input.overallocations
    .slice(0, 15)
    .map((o) => {
      const acts = o.conflictingActivities
        .slice(0, 8)
        .map((a) => `${a.code} (${a.units}u)`)
        .join(", ");
      return `- ${o.resourceName} [${o.resourceType}]: capacity=${o.capacity}, peak=${o.peakDemand} on ${o.peakDate} (+${o.overallocationPct}%). Conflicting: ${acts}`;
    })
    .join("\n");

  const resourceText = input.resources
    .filter((r) => r.assignments.length > 0)
    .slice(0, 20)
    .map((r) => {
      const acts = r.assignments
        .slice(0, 10)
        .map((a) => {
          const floatStr = a.totalFloat != null ? `, TF=${a.totalFloat}` : "";
          const critStr = a.isCritical ? " [CRITICAL]" : "";
          return `    ${a.activityCode}: dur=${a.duration}, ES=${a.earlyStart ?? "?"}, units=${a.units}${floatStr}${critStr} (${a.status})`;
        })
        .join("\n");
      const more = r.assignments.length > 10 ? `\n    ... +${r.assignments.length - 10} more assignments` : "";
      return `${r.name} [${r.resourceType}] (max=${r.maxUnits}, ${r.assignmentCount} assignments):\n${acts}${more}`;
    })
    .join("\n\n");

  const prompt = `You are an expert CPM (Critical Path Method) resource leveling analyst for EPC construction projects.

PROJECT: ${input.projectName}
TOTAL OVERALLOCATED RESOURCES: ${input.overallocations.length}

## Overallocations Detected
${overallocationText}

## Resource Assignment Details
${resourceText}

## Task
Analyze these resource overallocations and provide a leveling plan. Key rules:
1. NEVER shift activities on the critical path (isCritical=true) — this extends the project.
2. Prefer shifting non-critical activities within their available total float.
3. If an activity has no float, consider reducing units, splitting the activity, or reassigning to another resource.
4. Prioritize resolving the most severe overallocations first.
5. Consider that shifting one activity may resolve multiple overallocations if the resource is shared.
6. Be specific — reference actual activity codes and resource names from the data.
7. For material resources with maxUnits=1, overallocation means concurrent deliveries — suggest staggering.`;

  const result = await generateObject({
    model: deepseek(model),
    schema: LevelingRecommendationSchema,
    prompt,
    temperature: 0.2,
    // Structured output — thinking would burn budget and truncate.
    providerOptions: { deepseek: { thinking: { type: "disabled" } } },
  });

  return result.object;
}

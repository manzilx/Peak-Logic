"use server";

import { AiScheduleOutputSchema } from "../../../../../lib/whiteboard/ai/schedule-output-schema";
import { buildSchedulePrompt } from "../../../../../lib/whiteboard/ai/prompt-builder";

export async function generateScheduleAction(input: {
  projectType: string;
  projectName: string;
  scopePackages: Array<{
    name: string;
    included: boolean;
    customerScope: boolean;
  }>;
  durationMonths: number;
  notes: string;
}) {
  const { generateObject } = await import("ai");
  const { createXai } = await import("@ai-sdk/xai");

  const xai = createXai({ apiKey: process.env.XAI_API_KEY ?? "" });
  const model = process.env.GROK_MODEL ?? "grok-3-fast";
  const prompt = buildSchedulePrompt(input);

  const result = await generateObject({
    model: xai(model),
    schema: AiScheduleOutputSchema,
    prompt,
    temperature: 0.3,
    maxOutputTokens: 16000,
  });

  return result.object;
}

const ENGINE_URL = process.env.SCHEDULER_ENGINE_URL ?? "http://localhost:8000";

export async function runCpmOnWhiteboardAction(projectId: string) {
  const res = await fetch(`${ENGINE_URL}/cpm/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ project_id: projectId }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`CPM failed (${res.status}): ${text}`);
  }
  return res.json();
}

export async function fetchScheduledActivitiesAction(projectId: string) {
  const apiBaseUrl =
    process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";
  const res = await fetch(
    `${apiBaseUrl}/activities?projectId=${projectId}&pageSize=5000`,
    {
      headers: {
        "X-User-Id": "demo-user",
        "X-Org-Id": "demo-org",
        "X-Role": "owner",
      },
    }
  );
  if (!res.ok) throw new Error(`Fetch activities failed: ${res.status}`);
  const data = await res.json();
  return (data.items ?? data.data ?? data) as Array<{
    id: string;
    code: string;
    name: string;
    duration: number;
    activityType: string;
    status: string;
    percentComplete: number;
    earlyStart: string | null;
    earlyFinish: string | null;
    lateStart: string | null;
    lateFinish: string | null;
    totalFloat: number | null;
    isCritical: boolean;
    wbsCode: string;
    plannedStart: string | null;
    plannedFinish: string | null;
    actualStart: string | null;
    actualFinish: string | null;
  }>;
}

export async function saveSnapshotAction(
  projectId: string,
  snapshot: unknown
) {
  const apiBaseUrl = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";
  await fetch(`${apiBaseUrl}/projects/${projectId}/snapshot`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "X-User-Id": "demo-user",
      "X-Org-Id": "demo-org",
      "X-Role": "owner",
    },
    body: JSON.stringify({ snapshot }),
  });
}

"use server";

import { postToSchedulingEngine } from "../../../../../lib/scheduling-engine";

export async function runTiaAction(input: {
  projectId: string;
  delayEventIds: string[];
  useCurrentSchedule: boolean;
}) {
  const res = await postToSchedulingEngine("/tia/run", {
    project_id: input.projectId,
    delay_event_ids: input.delayEventIds,
    use_current_schedule: input.useCurrentSchedule,
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`TIA failed (${res.status}): ${text}`);
  }

  return res.json();
}

export async function aiChatAction(input: {
  messages: Array<{ role: string; content: string }>;
  context: string;
}) {
  const { generateText } = await import("ai");
  const { createXai } = await import("@ai-sdk/xai");

  const xai = createXai({ apiKey: process.env.XAI_API_KEY ?? "" });
  const model = process.env.GROK_MODEL ?? "grok-3-fast";

  let systemPrompt =
    "You are an expert SCL Protocol delay analyst for EPC construction projects. " +
    "You analyze CPM schedules, Time Impact Analysis (TIA) results, delay events, " +
    "EOT entitlements, and concurrent delay issues per the Malmaison approach. " +
    "Provide clear, actionable analysis grounded in the data provided.";

  if (input.context) {
    systemPrompt += "\n\nSchedule Context:\n" + input.context;
  }

  const result = await generateText({
    model: xai(model),
    system: systemPrompt,
    messages: input.messages.map((m) => ({
      role: m.role as "user" | "assistant",
      content: m.content,
    })),
    temperature: 0.3,
    maxOutputTokens: 2000,
  });

  return result.text;
}

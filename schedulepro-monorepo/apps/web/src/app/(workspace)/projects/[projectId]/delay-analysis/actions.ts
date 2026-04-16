"use server";

const ENGINE_URL = process.env.SCHEDULER_ENGINE_URL ?? "http://localhost:8000";

export async function runTiaAction(input: {
  projectId: string;
  delayEventIds: string[];
}) {
  const res = await fetch(`${ENGINE_URL}/tia/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      project_id: input.projectId,
      delay_event_ids: input.delayEventIds,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`TIA failed (${res.status}): ${text}`);
  }

  return res.json();
}

// Proxy the scope/suggest/enhance AI calls through the server so they hit the
// engine via SCHEDULER_ENGINE_URL (server-side env). The browser does not need
// — and used to wrongly rely on — NEXT_PUBLIC_ENGINE_URL for these.

export async function identifyDelayScopeAction(input: {
  eventName: string;
  category: string;
  activities: Array<{ id: string; code: string; name: string }>;
}) {
  const res = await fetch(`${ENGINE_URL}/ai/identify-delay-scope`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      event_name: input.eventName,
      category: input.category,
      activities: input.activities,
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(
      `scope service returned ${res.status}${text ? `: ${text.slice(0, 160)}` : ""}`
    );
  }
  return res.json();
}

export async function suggestActivitiesAction(input: {
  eventName: string;
  category: string;
  activities: Array<{ id: string; code: string; name: string }>;
}) {
  const res = await fetch(`${ENGINE_URL}/ai/suggest-activities`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      event_name: input.eventName,
      category: input.category,
      activities: input.activities,
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(
      `AI service returned ${res.status}${text ? `: ${text.slice(0, 160)}` : ""}`
    );
  }
  return res.json();
}

export async function enhanceTiaAction(input: {
  projectId: string;
  tiaResult: unknown;
}) {
  const res = await fetch(`${ENGINE_URL}/ai/enhance-tia`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      project_id: input.projectId,
      tia_result: input.tiaResult,
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(
      `AI enhancement failed (${res.status})${text ? `: ${text.slice(0, 160)}` : ""}`
    );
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
    "Provide clear, actionable analysis grounded in the data provided.\n\n" +
    "You have access to FOUR analysis views for this project and MUST reason across all of them when answering:\n" +
    "  1. DELAY EVENTS   — the raw events logged by the user (type, responsibility, category, dates, affected activities).\n" +
    "  2. TIA RESULTS    — forensic iterative SCL Protocol analysis. Each event is applied one at a time against the then-current schedule, a fresh CPM forward pass runs after each, and per-event impacts are summed. Net EOT = employer + neutral.\n" +
    "  3. CRITICAL PATH IMPACT — a client-side stacked preview. Every selected delay is applied at once in a SINGLE CPM pass; the reported slip is the net project-finish shift. This is typically SMALLER than the iterative TIA total because parallel critical paths collapse into one at the finish.\n" +
    "  4. EOT SUMMARY    — derived view of TIA broken down by responsibility (employer / contractor / neutral) with SCL Protocol reasoning.\n\n" +
    "When the user asks a question, synthesise across all four tabs. If the iterative TIA Net EOT and the stacked Critical Path Impact slip disagree, explicitly explain why (parallel paths, float absorption, working-day rounding) — do not treat one as wrong. When drafting claims, cite the forensic iterative number. When discussing what the project team will actually see in the schedule, cite the stacked slip. Always ground every figure in the data provided below and state the tab each figure came from.";

  if (input.context) {
    systemPrompt += "\n\n=== LIVE PROJECT DATA (all four tabs) ===\n" + input.context;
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

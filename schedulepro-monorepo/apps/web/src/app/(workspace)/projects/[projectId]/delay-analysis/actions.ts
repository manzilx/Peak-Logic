"use server";

const ENGINE_URL = process.env.SCHEDULER_ENGINE_URL ?? "http://localhost:8000";

export async function runTiaAction(input: {
  projectId: string;
  delayEventIds: string[];
  // Pass "__CURRENT__" for SCL Protocol §14.4 contemporaneous TIA (live updated
  // schedule as the base). Pass a real baseline id for windows-style
  // retrospective TIA against that snapshot. Null/undefined gives legacy
  // behaviour (try ORIGINAL baseline, fall back to current).
  baselineId?: string | null;
}) {
  const body: Record<string, unknown> = {
    project_id: input.projectId,
    delay_event_ids: input.delayEventIds,
  };
  if (input.baselineId) {
    body.baseline_id = input.baselineId;
  }

  const res = await fetch(`${ENGINE_URL}/tia/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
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
//
// IMPORTANT: server actions that throw get their messages REDACTED by Next.js
// in production ("An error occurred in the Server Components render…"). To
// surface real diagnostics to the UI we return a discriminated union and the
// caller checks `result.ok` instead of relying on a try/catch.

export type ActionResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

async function callEngine<T>(path: string, body: unknown): Promise<ActionResult<T>> {
  const url = `${ENGINE_URL}${path}`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      // Log full diagnostics server-side (Railway logs) — the UI only sees
      // the trimmed message because long bodies can leak sensitive context.
      console.error(`[engine ${path}] ${res.status} from ${url}: ${text.slice(0, 500)}`);
      return {
        ok: false,
        error: `engine ${path} returned ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`,
      };
    }
    return { ok: true, data: (await res.json()) as T };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[engine ${path}] fetch failed against ${url}: ${msg}`);
    return { ok: false, error: `engine ${path} fetch failed: ${msg}` };
  }
}

export async function identifyDelayScopeAction(input: {
  eventName: string;
  category: string;
  activities: Array<{ id: string; code: string; name: string }>;
}) {
  return callEngine("/ai/identify-delay-scope", {
    event_name: input.eventName,
    category: input.category,
    activities: input.activities,
  });
}

export async function suggestActivitiesAction(input: {
  eventName: string;
  category: string;
  activities: Array<{ id: string; code: string; name: string }>;
}) {
  return callEngine("/ai/suggest-activities", {
    event_name: input.eventName,
    category: input.category,
    activities: input.activities,
  });
}

export async function enhanceTiaAction(input: {
  projectId: string;
  tiaResult: unknown;
}) {
  return callEngine("/ai/enhance-tia", {
    project_id: input.projectId,
    tia_result: input.tiaResult,
  });
}

// ── Schedule Quality Diagnostic ─────────────────────────────────
// Surfaces structural defects in the underlying P6/MS Project import that
// otherwise make TIA produce a misleading "0d EOT" — chiefly open ends
// (activities with no successor link to the finish), which inflate
// total float by years and silently absorb every delay we apply.

export type FloatBucket = {
  label: string;
  min_days?: number | null;
  max_days?: number | null;
  count: number;
};

export type OpenEndActivity = {
  id: string;
  code: string;
  name: string;
  early_finish: string | null;
  total_float_days: number;
};

export type ScheduleQualityResult = {
  project_id: string;
  status: string;
  errors?: string[];
  activity_count: number;
  completed_count?: number;
  remaining_count?: number;
  project_finish: string | null;
  critical_count: number;
  critical_pct: number;
  remaining_critical_count?: number;
  remaining_critical_pct?: number;
  open_end_count: number;
  open_ends: OpenEndActivity[];
  float_buckets: FloatBucket[];
  avg_float_days: number;
  median_float_days: number;
  max_float_days: number;
  suspicious_high_float_count: number;
  warnings: string[];
};

export async function runScheduleQualityAction(input: { projectId: string }) {
  return callEngine<ScheduleQualityResult>("/diagnostics/schedule", {
    project_id: input.projectId,
  });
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

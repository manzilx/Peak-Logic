"use server";

import { postToSchedulingEngine } from "../../../../../lib/scheduling-engine";

const ENGINE_URL = process.env.SCHEDULER_ENGINE_URL ?? "http://localhost:8000";

// Shape of the Python engine's POST /tia/run response. Field names are
// snake_case straight from the engine; the panel maps them into its own
// camelCase TiaResult shape. Nested arrays are typed as `unknown[]` rather
// than duplicating the panel's local DelayImpact / WaterfallStep /
// BackendActivityDates / BackendActivityShift interfaces — those types live
// in the client component and this is a "use server" module. The caller
// casts them back to the concrete shape it already trusts. The whole
// response was implicitly `any` before this change, so typing the scalar
// fields here is a strict improvement without weakening anything else.
export interface TiaEngineResponse {
  status: string;
  schedule_source?: "baseline" | "current" | null;
  errors?: string[];
  warnings?: string[];
  baseline_finish?: string | null;
  impacted_finish?: string | null;
  total_employer_delay?: number;
  total_contractor_delay?: number;
  total_neutral_delay?: number;
  net_eot?: number;
  delay_impacts?: unknown[];
  waterfall_steps?: unknown[];
  baseline_critical_ids?: string[];
  impacted_critical_ids?: string[];
  baseline_activity_dates?: unknown[];
  impacted_activity_dates?: unknown[];
  activity_shifts?: unknown[];
  data_date?: string | null;
  data_date_source?: "project" | "derived_actuals" | "today" | null;
}

export async function runTiaAction(input: {
  projectId: string;
  delayEventIds: string[];
  // Pass "__CURRENT__" for SCL Protocol §14.4 contemporaneous TIA (live updated
  // schedule as the base). Pass a real baseline id for windows-style
  // retrospective TIA against that snapshot. Null/undefined gives legacy
  // behaviour (try ORIGINAL baseline, fall back to current).
  baselineId?: string | null;
}): Promise<ActionResult<TiaEngineResponse>> {
  const body: Record<string, unknown> = {
    project_id: input.projectId,
    delay_event_ids: input.delayEventIds,
  };
  if (input.baselineId === "__CURRENT__") {
    body.use_current_schedule = true;
  } else if (input.baselineId) {
    body.baseline_id = input.baselineId;
  }

  // TIA re-runs CPM once per selected delay event, so a large schedule with
  // many events can take a while — 180s gives the engine plenty of room
  // while still failing fast (with a readable message) instead of hanging
  // the request indefinitely if the engine is stuck.
  try {
    const res = await postToSchedulingEngine("/tia/run", body as { project_id: string; baseline_id?: string; delay_event_ids: string[]; use_current_schedule?: boolean }, 180_000);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { ok: false, error: `engine /tia/run returned ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}` };
    }
    return { ok: true, data: (await res.json()) as TiaEngineResponse };
  } catch (e) {
    const msg = e instanceof Error && e.name === "TimeoutError"
      ? "engine /tia/run timed out after 180s"
      : e instanceof Error ? e.message : String(e);
    return { ok: false, error: msg };
  }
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

async function callEngine<T>(
  path: string,
  body: unknown,
  timeoutMs?: number
): Promise<ActionResult<T>> {
  const url = `${ENGINE_URL}${path}`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      ...(timeoutMs !== undefined
        ? { signal: AbortSignal.timeout(timeoutMs) }
        : {}),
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
    // AbortSignal.timeout() rejects fetch with a DOMException named
    // "TimeoutError" — special-case it so the UI shows a readable timeout
    // message instead of "The operation was aborted due to timeout".
    if (e instanceof Error && e.name === "TimeoutError") {
      const msg = `engine ${path} timed out after ${(timeoutMs ?? 0) / 1000}s`;
      console.error(`[engine ${path}] ${msg}`);
      return { ok: false, error: msg };
    }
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

// ── Schedule Quality (Postgres source of truth) ─────────────────
// History note: the original implementation called the Python scheduler
// engine's `/diagnostics/schedule`, which re-ran CPM in-memory before
// computing diagnostics. That re-run sometimes diverges from the floats
// P6 originally exported (calendar/working-day rounding mismatches),
// producing numbers like "1 of 143 critical" while the dashboard says
// 59 — same project, contradictory reads.
//
// We now read from the Nest API's `/projects/:id/quality` endpoint
// instead, which trusts the `isCritical` / `totalFloat` columns the
// import worker wrote straight from the XER. That matches both the
// Dashboard's critical-path count and the standalone Schedule Quality
// tab. One source of truth.
//
// The legacy Python field names are preserved so the existing inline
// quality panel UI doesn't have to change.
interface QualityReportFromApi {
  id: string;
  projectId: string;
  score: number;
  grade: "A" | "B" | "C" | "D" | "F";
  hasCriticalIssues: boolean;
  tiaReliable: boolean;
  triggeredBy: string;
  computedAt: string;
  issues: Array<{
    severity: "critical" | "warning" | "info";
    title: string;
    message: string;
  }>;
  metrics: {
    totalActivities: number;
    completeActivities: number;
    remainingActivities: number;
    criticalActivities: number;
    criticalPathCoverage: number;
    floatDistribution: Array<{
      label: string;
      fromDays: number | null;
      toDays: number | null;
      count: number;
    }>;
    maxFloat: number | null;
    medianFloat: number | null;
    averageFloat: number | null;
    openFinishCount: number;
    openEndExamples: Array<{
      activityId: string;
      code: string;
      name: string;
      totalFloat: number | null;
      kind: "no_successor" | "no_predecessor";
    }>;
  };
}

function adaptToLegacyShape(
  projectId: string,
  r: QualityReportFromApi
): ScheduleQualityResult {
  const m = r.metrics;
  // Sum the >200d buckets — DCMA-14's "high float" definition.
  const suspicious = (m.floatDistribution ?? [])
    .filter((b) => (b.fromDays ?? -Infinity) > 200)
    .reduce((acc, b) => acc + b.count, 0);

  // Keep only critical + warning issues in the warnings list — the inline
  // UI uses this to size its banner. Info-level notes (e.g. "7 activities
  // lack predecessors") aren't worth scaring the user about.
  const warnings = (r.issues ?? [])
    .filter((i) => i.severity === "critical" || i.severity === "warning")
    .map((i) => i.message);

  const openEnds = (m.openEndExamples ?? [])
    .filter((e) => e.kind === "no_successor")
    .map((e) => ({
      id: e.activityId,
      code: e.code,
      name: e.name,
      early_finish: null,
      total_float_days: e.totalFloat ?? 0,
    }));

  const buckets = (m.floatDistribution ?? []).map((b) => ({
    label: b.label,
    min_days: b.fromDays ?? null,
    max_days: b.toDays ?? null,
    count: b.count,
  }));

  return {
    project_id: projectId,
    status: "completed",
    activity_count: m.totalActivities,
    completed_count: m.completeActivities,
    remaining_count: m.remainingActivities,
    project_finish: null, // not stored on the report; UI shows "—"
    critical_count: m.criticalActivities,
    critical_pct: m.criticalPathCoverage,
    remaining_critical_count: m.criticalActivities,
    remaining_critical_pct: m.criticalPathCoverage,
    open_end_count: m.openFinishCount,
    open_ends: openEnds,
    float_buckets: buckets,
    avg_float_days: m.averageFloat ?? 0,
    median_float_days: m.medianFloat ?? 0,
    max_float_days: m.maxFloat ?? 0,
    suspicious_high_float_count: suspicious,
    warnings,
  };
}

export async function runScheduleQualityAction(
  input: { projectId: string }
): Promise<ActionResult<ScheduleQualityResult>> {
  // Always recompute server-side so the user sees a fresh assessment
  // (matches the previous Python-engine behaviour). The api endpoint
  // persists the new report so the standalone Quality tab agrees.
  const baseUrl =
    process.env.INTERNAL_API_URL ??
    process.env.NEXT_PUBLIC_API_URL ??
    "http://localhost:4000";
  const url = `${baseUrl}/projects/${encodeURIComponent(input.projectId)}/quality/run`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-User-Id": "demo-user",
        "X-Org-Id": "demo-org",
        "X-Role": "owner",
      },
      body: JSON.stringify({ triggeredBy: "manual" }),
      cache: "no-store",
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.error(
        `[quality run] ${res.status} from ${url}: ${text.slice(0, 500)}`
      );
      return {
        ok: false,
        error: `quality run returned ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`,
      };
    }
    const report = (await res.json()) as QualityReportFromApi;
    return { ok: true, data: adaptToLegacyShape(input.projectId, report) };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[quality run] fetch failed against ${url}: ${msg}`);
    return { ok: false, error: `quality run fetch failed: ${msg}` };
  }
}

export async function aiChatAction(input: {
  messages: Array<{ role: string; content: string }>;
  context: string;
}) {
  const { generateText } = await import("ai");
  const { createDeepSeek } = await import("@ai-sdk/deepseek");

  const deepseek = createDeepSeek({ apiKey: process.env.DEEPSEEK_API_KEY ?? "" });
  const model = process.env.DEEPSEEK_MODEL ?? "deepseek-v4-flash";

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
    model: deepseek(model),
    system: systemPrompt,
    messages: input.messages.map((m) => ({
      role: m.role as "user" | "assistant",
      content: m.content,
    })),
    temperature: 0.3,
    maxOutputTokens: 2000,
    // Conversational analysis — fast response, no think phase.
    providerOptions: { deepseek: { thinking: { type: "disabled" } } },
  });

  return result.text;
}

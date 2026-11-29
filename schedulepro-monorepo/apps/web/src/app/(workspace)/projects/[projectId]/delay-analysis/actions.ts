"use server";

import { callEngine } from "../../../../../lib/engine/tia";
import type {
  ActionResult,
  TiaEngineResponse,
  TiaRunRequest,
} from "../../../../../lib/engine/tia";
import { callSchedulingEngine } from "../../../../../lib/scheduling-engine";

export async function runTiaAction(input: {
  projectId: string;
  delayEventIds: string[];
  // Pass "__CURRENT__" for SCL Protocol §14.4 contemporaneous TIA (live updated
  // schedule as the base). Pass a real baseline id for windows-style
  // retrospective TIA against that snapshot. Null/undefined gives legacy
  // behaviour (try ORIGINAL baseline, fall back to current).
  baselineId?: string | null;
}): Promise<ActionResult<TiaEngineResponse>> {
  const body: TiaRunRequest = {
    project_id: input.projectId,
    delay_event_ids: input.delayEventIds,
  };
  if (input.baselineId) {
    body.baseline_id = input.baselineId;
  }

  // TIA re-runs CPM once per selected delay event, so a large schedule with
  // many events can take a while — 180s gives the engine plenty of room
  // while still failing fast (with a readable message) instead of hanging
  // the request indefinitely if the engine is stuck.
  return callSchedulingEngine<TiaEngineResponse>("/tia/run", body, 180_000);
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
      "  3. CRITICAL PATH IMPACT — a chart of the engine TIA result (TAB 2): baseline vs impacted bars for critical-path activities. It carries no figures of its own and is empty until the engine analysis has run.\n" +
    "  4. EOT SUMMARY    — derived view of TIA broken down by responsibility (employer / contractor / neutral) with SCL Protocol reasoning.\n\n" +
    "When the user asks a question, synthesise across the tabs. The backend engine TIA result is the ONLY citable figure for delay, EOT, finish dates and critical path. If no engine TIA result is present in the data below, state that the analysis has not been run and ask the user to run it; do not quote estimates in its place. When drafting claims, cite only the engine TIA figures. Always ground every figure in the data provided below and state the tab each figure came from.";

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

// server-only; client components may only `import type` from this file.
//
// Plain server module (deliberately NOT "use server"): `callEngine` is an
// arbitrary-path engine proxy and must never be exposed as a public server
// action. Server actions import it from here.

const ENGINE_URL = process.env.SCHEDULER_ENGINE_URL ?? "http://localhost:8000";

export type TiaInlineDelayType =
  | "DURATION_EXTENSION"
  | "LATE_START"
  | "SUSPENSION"
  | "ADDED_ACTIVITY"
  | "DURATION_CHANGE";

export interface TiaInlineEvent {
  name: string;
  description?: string;
  delay_type: TiaInlineDelayType;
  responsibility?: "EMPLOYER" | "CONTRACTOR" | "NEUTRAL";
  category?: string;
  start_date?: string | null;
  duration_days?: number;
  new_duration?: number;
  affected_activity_ids: string[];
}

export interface TiaRunRequest {
  project_id: string;
  baseline_id?: string | null;
  delay_event_ids?: string[] | null;
  include_stored_events?: boolean;
  inline_events?: TiaInlineEvent[];
}

export interface TiaActivityDates {
  id: string;
  early_start: string | null;
  early_finish: string | null;
  duration?: number | null;
}

export interface TiaActivityShift {
  id: string;
  shift_days: number;
}

// Shape of the Python engine's POST /tia/run response. Field names are
// snake_case straight from the engine; the panel maps them into its own
// camelCase TiaResult shape. Nested arrays are typed as `unknown[]` rather
// than duplicating the panel's local DelayImpact / WaterfallStep
// interfaces — those types live in the client component. The caller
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
  finish_delta_days?: number | null;
  delay_impacts?: unknown[];
  waterfall_steps?: unknown[];
  baseline_critical_ids?: string[];
  impacted_critical_ids?: string[];
  baseline_activity_dates?: TiaActivityDates[];
  impacted_activity_dates?: TiaActivityDates[];
  activity_shifts?: TiaActivityShift[];
  data_date?: string | null;
  data_date_source?: "derived_actuals" | "baseline_overlay" | "none" | null;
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

export async function callEngine<T>(
  path: `/ai/${string}`,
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

import "server-only";

import { timingSafeEqual } from "node:crypto";
import { headers } from "next/headers";

import { SCHEDULER_ENGINE_URL } from "./ai/config";
import type { ActionResult, TiaRunRequest } from "./engine/tia";

async function requireSchedulingAccess() {
  if (process.env.SCHEDULER_LOCAL_ACCESS === "true") return;

  const expected = Buffer.from(process.env.SCHEDULER_WEB_PROXY_TOKEN ?? "");
  const requestHeaders = await headers();
  const supplied = Buffer.from(requestHeaders.get("x-scheduler-access") ?? "");
  if (
    expected.length < 32 ||
    expected.length !== supplied.length ||
    !timingSafeEqual(expected, supplied)
  ) {
    throw new Error("Scheduling access is required");
  }
}

// Forwards only the access header the incoming request carried; never minted.
export async function schedulerAccessHeaders(): Promise<Record<string, string>> {
  const value = (await headers()).get("x-scheduler-access");
  return value ? { "X-Scheduler-Access": value } : {};
}

export async function postToSchedulingEngine(
  path: "/cpm/run" | "/tia/run",
  payload: TiaRunRequest,
  timeoutMs?: number
) {
  await requireSchedulingAccess();
  if (/^[0-9]+$/.test(payload.project_id)) {
    throw new Error("Legacy schedules require direct access to the scheduler");
  }
  const token = process.env.SCHEDULER_ENGINE_TOKEN;
  if (!token || token.length < 32) {
    throw new Error("Scheduler credentials are not configured");
  }
  return fetch(`${SCHEDULER_ENGINE_URL}${path}`, {
    method: "POST",
    ...(timeoutMs !== undefined ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });
}

// Never throws: Next redacts thrown messages from server actions in
// production, so failures come back as a discriminated union instead.
export async function callSchedulingEngine<T>(
  path: "/cpm/run" | "/tia/run",
  payload: TiaRunRequest,
  timeoutMs?: number
): Promise<ActionResult<T>> {
  try {
    const res = await postToSchedulingEngine(path, payload, timeoutMs);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.error(`[engine ${path}] ${res.status}: ${text.slice(0, 500)}`);
      return {
        ok: false,
        error: `engine ${path} returned ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`,
      };
    }
    return { ok: true, data: (await res.json()) as T };
  } catch (e) {
    if (e instanceof Error && e.name === "TimeoutError") {
      return {
        ok: false,
        error: `engine ${path} timed out after ${(timeoutMs ?? 0) / 1000}s`,
      };
    }
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

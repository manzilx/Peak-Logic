import "server-only";

import { timingSafeEqual } from "node:crypto";
import { headers } from "next/headers";

import { SCHEDULER_ENGINE_URL } from "./ai/config";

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

export async function postToSchedulingEngine(
  path: "/cpm/run" | "/tia/run",
  payload: { project_id: string; baseline_id?: string; delay_event_ids?: string[]; use_current_schedule?: boolean },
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

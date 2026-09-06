/**
 * Dependency liveness probes for the health endpoints.
 *
 * Every probe here NEVER rejects: it catches internally and resolves to a
 * `down` status. A probe that throws turns the endpoint into a 500 and, via
 * `Promise.all`, hides the results of the other dependencies alongside it.
 */

import { truncateError } from "@schedulepro/db";

import { fetchWithTimeout } from "../../common/http/fetch-with-timeout";

export interface DependencyHealth {
  service: string;
  status: "ok" | "degraded" | "down";
  latencyMs?: number;
  error?: string;
}

/**
 * Races `p` against a timer that rejects after `ms`. The timer is always
 * cleared in `finally` — a dangling timer keeps `node --test` alive and
 * leaks in prod. Does not cancel `p` itself; it just stops waiting on it.
 */
export async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    });

    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Pings Redis, raced against a timer.
 *
 * Short-circuits to `down` when the client is not `ready`: RedisConnection
 * sets `maxRetriesPerRequest: null` with the offline queue on, so `ping()` on
 * a disconnected client queues forever and never rejects — the timeout race
 * would be the only escape, and even that leaves the ping queued.
 */
export async function probeRedis(
  client: { status: string; ping(): Promise<string> },
  timeoutMs = 2000
): Promise<DependencyHealth> {
  if (client.status !== "ready") {
    return {
      service: "redis",
      status: "down",
      error: `redis not ready (status: ${client.status})`
    };
  }

  const start = Date.now();

  try {
    await withTimeout(client.ping(), timeoutMs, "redis ping");
    return {
      service: "redis",
      status: "ok",
      latencyMs: Date.now() - start
    };
  } catch (error) {
    return {
      service: "redis",
      status: "down",
      error: truncateError(error)
    };
  }
}

/**
 * Probes the scheduler engine's `GET /health`, raced against a timer. A
 * non-2xx response or any error/timeout resolves to `down`.
 */
export async function probeEngine(
  baseUrl: string,
  timeoutMs = 8000,
  fetchImpl: typeof fetch = fetch
): Promise<DependencyHealth> {
  const start = Date.now();

  try {
    // fetchWithTimeout drives the deadline via AbortSignal.timeout, so the
    // socket is actually aborted on timeout (withTimeout only stopped
    // waiting on it). A thrown FetchTimeoutError falls into the catch → down.
    // 8s clears the engine's own 5s DB probe so a DB-down engine surfaces as
    // its real 503, not a false "timed out".
    const response = await fetchWithTimeout(
      `${baseUrl}/health`,
      {},
      timeoutMs,
      fetchImpl
    );

    if (!response.ok) {
      return {
        service: "schedulerEngine",
        status: "down",
        error: `scheduler engine returned ${response.status}`
      };
    }

    return {
      service: "schedulerEngine",
      status: "ok",
      latencyMs: Date.now() - start
    };
  } catch (error) {
    return {
      service: "schedulerEngine",
      status: "down",
      error: truncateError(error)
    };
  }
}

/**
 * Maps the two gating dependencies to the overall API health status.
 * Postgres down ⇒ "down" (the deploy gate returns 503); Redis anything but
 * "ok" ⇒ "degraded" (the API still serves reads). Pure so the gate mapping
 * can be tested without a live Redis or Postgres.
 */
export function resolveHealthStatus(
  db: { status: "ok" | "down" },
  redis: { status: "ok" | "degraded" | "down" }
): "ok" | "degraded" | "down" {
  if (db.status === "down") return "down";
  if (redis.status !== "ok") return "degraded";
  return "ok";
}

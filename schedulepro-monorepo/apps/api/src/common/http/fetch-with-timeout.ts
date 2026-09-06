/**
 * fetch() with a hard deadline, so a hung engine can never wedge a
 * request (or a worker job) forever. The goal is "never forever", not
 * "fast" — compute posts legitimately run for minutes.
 *
 * The abort also cancels an in-flight body read, so a slow trickle on
 * a later response.json() is covered by this same timer — do NOT wrap
 * json() in a second one.
 *
 * mirror of apps/worker/src/common/http/fetch-with-timeout.ts — keep the
 * api and worker copies byte-identical.
 */

/**
 * Thrown when a request exceeds its deadline. Carries the url and the
 * budget so callers can log or map it (e.g. to a 504) without parsing
 * the message string.
 */
export class FetchTimeoutError extends Error {
  readonly url: string;
  readonly timeoutMs: number;

  constructor(url: string, timeoutMs: number, options?: { cause?: unknown }) {
    super(`Request to ${url} timed out after ${timeoutMs} ms`, options);
    this.name = "FetchTimeoutError";
    this.url = url;
    this.timeoutMs = timeoutMs;
  }
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  try {
    // The deadline is always driven by AbortSignal.timeout; we override
    // any init.signal deliberately — no caller passes one, and this keeps
    // the timeout the single source of cancellation.
    return await fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    // AbortSignal.timeout rejects with a DOMException named "TimeoutError"
    // (NOT "AbortError"); accept either so a manual AbortError maps too.
    if (
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError")
    ) {
      throw new FetchTimeoutError(url, timeoutMs, { cause: error });
    }
    throw error;
  }
}

/**
 * Parse a positive-integer millisecond timeout from `env[envName]`,
 * falling back to `defaultMs` for anything unset or non-finite (so a
 * typo'd env var can never disable the deadline).
 */
export function resolveTimeoutMs(
  envName: string,
  defaultMs: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  const parsed = Number(env[envName]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultMs;
}

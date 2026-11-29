import { ApiClient } from "@schedulepro/sdk";

const defaultApiUrl = "http://localhost:4000";

/**
 * URL the *current runtime* should use to reach the API.
 *
 * - Server-side (SSR, server actions): prefer `INTERNAL_API_URL` so requests
 *   go over the Docker/Railway private network (e.g. `http://api:4000`).
 * - Client-side / fallback: `NEXT_PUBLIC_API_URL` which is inlined at build
 *   time and must be a hostname the browser can actually resolve.
 *
 * Do NOT pass the result of this to a Client Component as a prop — that
 * prop is rendered in the browser and must be the browser-visible URL.
 * Use `getBrowserApiBaseUrl()` for that case.
 */
export function getApiBaseUrl() {
  if (typeof window === "undefined" && process.env.INTERNAL_API_URL) {
    return process.env.INTERNAL_API_URL;
  }
  return process.env.NEXT_PUBLIC_API_URL ?? defaultApiUrl;
}

/**
 * URL the *browser* should use to reach the API.
 *
 * Always resolves to `NEXT_PUBLIC_API_URL` (inlined at build time).
 * Safe to pass from a Server Component to a Client Component as a prop —
 * the client will use it for browser-side `fetch()` calls.
 */
export function getBrowserApiBaseUrl() {
  return process.env.NEXT_PUBLIC_API_URL ?? defaultApiUrl;
}

/** Default dev auth headers — replaced by real JWT auth in production */
const DEV_AUTH_HEADERS: Record<string, string> = {
  "X-User-Id": "demo-user",
  "X-Org-Id": "demo-org",
  "X-Role": "owner"
};

/**
 * Returns an ApiClient pre-configured with the API base URL and
 * development auth headers.  Works in both server and client components.
 */
export function getApiClient(baseUrl?: string, extraHeaders?: Record<string, string>) {
  return new ApiClient(baseUrl ?? getApiBaseUrl(), {
    headers: { ...DEV_AUTH_HEADERS, ...extraHeaders }
  });
}

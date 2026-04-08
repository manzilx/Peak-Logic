import { ApiClient } from "@schedulepro/sdk";

const defaultApiUrl = "http://localhost:4000";

export function getApiBaseUrl() {
  // Server-side: prefer internal API_URL (e.g. Railway private networking)
  // Client-side: use NEXT_PUBLIC_API_URL (public domain)
  if (typeof window === "undefined" && process.env.API_URL) {
    return process.env.API_URL;
  }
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
export function getApiClient(baseUrl?: string) {
  return new ApiClient(baseUrl ?? getApiBaseUrl(), {
    headers: DEV_AUTH_HEADERS
  });
}

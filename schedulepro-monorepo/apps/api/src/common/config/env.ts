/**
 * Startup env-var validation for the api service.
 *
 * Sibling copy: apps/worker/src/common/config/env.ts — keep the two
 * files identical except for the service name mentioned in the
 * development warning below.
 *
 * DATABASE_URL, REDIS_URL, and SCHEDULER_ENGINE_URL are the only vars
 * treated as required here. S3_*, DEEPSEEK_*, and OTEL_* are optional
 * and already degrade gracefully at their own call sites (see
 * packages/storage/src/config.ts for S3, common/telemetry/otel.ts for
 * OTEL) — they are deliberately NOT listed below.
 *
 * validateEnv() runs first in main.ts's bootstrap(), before the Nest
 * app is created, so a missing required var fails fast in production.
 */

export const REQUIRED_ENV = ["DATABASE_URL", "REDIS_URL", "SCHEDULER_ENGINE_URL"] as const;

// The localhost default each var falls back to in local dev (matches
// the fallback used at the relevant call sites / .env.example) — used
// only to make the development warning actionable.
const LOCAL_FALLBACK: Record<string, string> = {
  DATABASE_URL: "postgresql://schedulepro:schedulepro@localhost:5432/schedulepro",
  REDIS_URL: "redis://localhost:6379",
  SCHEDULER_ENGINE_URL: "http://localhost:8000"
};

export interface EnvCheck {
  missing: string[];
  isProduction: boolean;
}

/** Pure check — no throwing, no logging. Safe to call anywhere. */
export function checkEnv(env: NodeJS.ProcessEnv = process.env): EnvCheck {
  // Railway vars are often created blank rather than unset, so an
  // empty or whitespace-only value counts as missing too.
  const missing: string[] = REQUIRED_ENV.filter((name) => !env[name]?.trim());
  return {
    missing,
    isProduction: env.NODE_ENV === "production"
  };
}

/**
 * Throws in production when any required var is missing so the
 * service fails fast on boot instead of surfacing a confusing error
 * later. In any other environment it warns once, listing the
 * localhost fallback each missing var will use, and returns normally.
 */
export function validateEnv(
  env: NodeJS.ProcessEnv = process.env,
  log: { warn(msg: string): void } = console
): EnvCheck {
  const result = checkEnv(env);
  if (result.missing.length === 0) {
    return result;
  }

  if (result.isProduction) {
    throw new Error(
      `Missing required environment variables: ${result.missing.join(", ")}. Set them on the Railway service variables.`
    );
  }

  const fallbacks = result.missing
    .map((name) => `${name}=${LOCAL_FALLBACK[name]}`)
    .join(", ");
  log.warn(
    `[env] api: missing ${result.missing.join(", ")} — falling back to local defaults (${fallbacks})`
  );
  return result;
}

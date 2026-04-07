import { z } from "zod";

/**
 * Validates and types environment variables at startup.
 *
 * In development, missing optional vars fall back to sensible defaults.
 * In production, stricter validation can be enforced by changing defaults.
 */
const EnvSchema = z.object({
  // Server
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  PORT: z.coerce.number().int().positive().default(4000),

  // Database
  DATABASE_URL: z.string().url().default("postgresql://schedulepro:schedulepro@localhost:5432/schedulepro"),

  // Redis
  REDIS_URL: z.string().default("redis://localhost:6379"),

  // Scheduler engine
  SCHEDULER_ENGINE_URL: z.string().url().default("http://localhost:8000"),

  // OTEL (optional)
  OTEL_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().default("http://localhost:4318"),
  OTEL_SERVICE_NAME: z.string().default("schedulepro-api")
});

export type Env = z.infer<typeof EnvSchema>;

let _env: Env | null = null;

export function validateEnv(): Env {
  if (_env) return _env;

  const result = EnvSchema.safeParse(process.env);
  if (!result.success) {
    const formatted = result.error.issues
      .map((i) => `  ${i.path.join(".")}: ${i.message}`)
      .join("\n");

    throw new Error(`Environment validation failed:\n${formatted}`);
  }

  _env = result.data;
  return _env;
}

export function env(): Env {
  if (!_env) return validateEnv();
  return _env;
}

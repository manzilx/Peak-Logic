export * from "./client";

import { prisma } from "./client";

export interface TenantScope {
  organizationId: string;
}

export interface DatabaseHealth {
  service: "database";
  status: "ok" | "down";
  latencyMs?: number;
  error?: string;
}

type QueryRawClient = {
  $queryRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<unknown>;
};

/** Keep the surfaced error short — a full driver stack is noise on a probe. */
export function truncateError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 200 ? `${message.slice(0, 200)}...` : message;
}

/**
 * Liveness probe for Postgres: runs `SELECT 1` raced against a timer.
 *
 * NEVER rejects — a probe that throws turns the health endpoint into a 500
 * and (via Promise.all) hides every other dependency's result. On failure or
 * timeout it resolves to `down` with a truncated error string instead.
 */
export async function databaseHealth(
  client: QueryRawClient = prisma,
  timeoutMs = 3000
): Promise<DatabaseHealth> {
  const start = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`database health check timed out after ${timeoutMs}ms`)),
        timeoutMs
      );
    });

    await Promise.race([client.$queryRaw`SELECT 1`, timeout]);

    return {
      service: "database",
      status: "ok",
      latencyMs: Date.now() - start
    };
  } catch (error) {
    return {
      service: "database",
      status: "down",
      error: truncateError(error)
    };
  } finally {
    clearTimeout(timer);
  }
}

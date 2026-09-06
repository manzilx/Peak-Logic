import { Controller, Get, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";

import { databaseHealth } from "@schedulepro/db";
import { HealthStatusSchema } from "@schedulepro/contracts";

import { Public } from "../../common/decorators/public.decorator";
import { RedisConnection } from "../../integrations/redis/redis.connection";
import { probeEngine, probeRedis, resolveHealthStatus } from "./health.probes";

@Public()
@Controller("health")
export class HealthController {
  constructor(private readonly redisConn: RedisConnection) {}

  /**
   * Deploy gate. Postgres down ⇒ 503 (the API can't serve reads); Redis down
   * ⇒ "degraded"/200 — the API still serves reads, and gating the deploy on
   * Redis would block shipping a fix while Redis is out.
   *
   * We set the status code with `reply.code()` and return a body rather than
   * throwing ServiceUnavailableException: AllExceptionsFilter rebuilds the
   * body from `exception.message`, dropping the per-dependency detail.
   */
  @Get()
  async getHealth(@Res({ passthrough: true }) reply: FastifyReply) {
    const [database, redis] = await Promise.all([
      databaseHealth(),
      probeRedis(this.redisConn.getClient())
    ]);

    const status = resolveHealthStatus(database, redis);

    if (status === "down") {
      reply.code(503);
    }

    return {
      ...HealthStatusSchema.parse({ service: "api", status, version: "0.0.0" }),
      checks: { database, redis }
    };
  }

  /**
   * Strict variant used for diagnostics: 503 if ANY dependency is down. The
   * body is returned as-is (not through HealthStatusSchema, which strips the
   * unknown keys) so each dependency's detail survives.
   */
  @Get("dependencies")
  async getDependencyHealth(@Res({ passthrough: true }) reply: FastifyReply) {
    const url = process.env.SCHEDULER_ENGINE_URL ?? "http://localhost:8000";

    const [database, redis, schedulerEngine] = await Promise.all([
      databaseHealth(),
      probeRedis(this.redisConn.getClient()),
      probeEngine(url)
    ]);

    const statuses = [database.status, redis.status, schedulerEngine.status];
    const status = statuses.includes("down")
      ? "down"
      : statuses.every((s) => s === "ok")
        ? "ok"
        : "degraded";

    if (status === "down") {
      reply.code(503);
    }

    return {
      status,
      database,
      redis,
      schedulerEngine: { ...schedulerEngine, url }
    };
  }
}

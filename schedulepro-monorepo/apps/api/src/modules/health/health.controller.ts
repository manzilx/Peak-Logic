import { Controller, Get } from "@nestjs/common";

import { databaseHealth } from "@schedulepro/db";
import { HealthStatusSchema } from "@schedulepro/contracts";

import { Public } from "../../common/decorators/public.decorator";

@Public()
@Controller("health")
export class HealthController {
  @Get()
  getHealth() {
    return HealthStatusSchema.parse({
      service: "api",
      status: "ok",
      version: "0.0.0"
    });
  }

  @Get("dependencies")
  getDependencyHealth() {
    return {
      database: databaseHealth(),
      schedulerEngineUrl: process.env.SCHEDULER_ENGINE_URL ?? "http://localhost:8000"
    };
  }
}

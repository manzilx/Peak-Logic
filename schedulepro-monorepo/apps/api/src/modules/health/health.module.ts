import { Module } from "@nestjs/common";

import { RedisConnection } from "../../integrations/redis/redis.connection";
import { HealthController } from "./health.controller";

@Module({
  controllers: [HealthController],
  providers: [RedisConnection]
})
export class HealthModule {}

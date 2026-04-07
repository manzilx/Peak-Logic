import { Module } from "@nestjs/common";

import { RedisConnection } from "../../integrations/redis/redis.connection";
import { ImportQueueService } from "./import-queue.service";
import { ImportsController } from "./imports.controller";
import { ImportsService } from "./imports.service";

@Module({
  controllers: [ImportsController],
  providers: [RedisConnection, ImportQueueService, ImportsService]
})
export class ImportsModule {}

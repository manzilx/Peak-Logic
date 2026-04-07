import { Module } from "@nestjs/common";

import { RedisConnection } from "../../integrations/redis/redis.connection";
import { ExportQueueService } from "./export-queue.service";
import { ExportsController } from "./exports.controller";
import { ExportsService } from "./exports.service";

@Module({
  controllers: [ExportsController],
  providers: [RedisConnection, ExportQueueService, ExportsService]
})
export class ExportsModule {}

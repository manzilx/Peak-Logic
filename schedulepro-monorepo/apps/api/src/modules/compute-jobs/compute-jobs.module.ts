import { Module } from "@nestjs/common";

import { RedisConnection } from "../../integrations/redis/redis.connection";
import { ComputeJobsController } from "./compute-jobs.controller";
import { ComputeQueueService } from "./compute-queue.service";
import { ComputeJobsService } from "./compute-jobs.service";

@Module({
  controllers: [ComputeJobsController],
  providers: [RedisConnection, ComputeQueueService, ComputeJobsService]
})
export class ComputeJobsModule {}

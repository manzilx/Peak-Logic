import { Module } from "@nestjs/common";

import { RedisConnection } from "./integrations/redis/redis.connection";
import { SchedulerEngineClient } from "./integrations/scheduler-engine/scheduler-engine.client";
import { ComputeQueueWorker } from "./queues/compute/compute-queue.worker";
import { ExportQueueWorker } from "./queues/exports/export-queue.worker";
import { ImportQueueWorker } from "./queues/imports/import-queue.worker";
import { JobProgressService } from "./services/job-progress.service";

@Module({
  providers: [
    JobProgressService,
    RedisConnection,
    SchedulerEngineClient,
    ComputeQueueWorker,
    ExportQueueWorker,
    ImportQueueWorker
  ]
})
export class WorkerModule {}

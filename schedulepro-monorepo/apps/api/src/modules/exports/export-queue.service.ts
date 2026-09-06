import { Injectable } from "@nestjs/common";
import type { OnModuleDestroy } from "@nestjs/common";
import { Queue } from "bullmq";

import {
  EXPORT_QUEUE_NAME,
  ExportQueuePayloadSchema,
  RUN_EXPORT_JOB,
  type ExportQueuePayload
} from "@schedulepro/contracts";

import { RedisConnection } from "../../integrations/redis/redis.connection";

@Injectable()
export class ExportQueueService implements OnModuleDestroy {
  private readonly queue: Queue<ExportQueuePayload>;

  constructor(redisConnection: RedisConnection) {
    this.queue = new Queue<ExportQueuePayload>(EXPORT_QUEUE_NAME, {
      connection: redisConnection.getClient()
    });
  }

  async enqueue(payload: ExportQueuePayload) {
    const parsed = ExportQueuePayloadSchema.parse(payload);

    await this.queue.add(RUN_EXPORT_JOB, parsed, {
      jobId: parsed.exportJobId,
      attempts: 2,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: 100,
      removeOnFail: 100
    });
  }

  async onModuleDestroy() {
    await this.queue.close();
  }
}

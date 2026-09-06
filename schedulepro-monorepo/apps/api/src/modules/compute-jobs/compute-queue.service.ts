import { Injectable } from "@nestjs/common";
import type { OnModuleDestroy } from "@nestjs/common";
import { Queue } from "bullmq";

import {
  COMPUTE_QUEUE_NAME,
  ComputeQueuePayloadSchema,
  RUN_COMPUTE_JOB,
  type ComputeQueuePayload
} from "@schedulepro/contracts";

import { RedisConnection } from "../../integrations/redis/redis.connection";

@Injectable()
export class ComputeQueueService implements OnModuleDestroy {
  private readonly queue: Queue<ComputeQueuePayload>;

  constructor(redisConnection: RedisConnection) {
    this.queue = new Queue<ComputeQueuePayload>(COMPUTE_QUEUE_NAME, {
      connection: redisConnection.getClient()
    });
  }

  async enqueue(payload: ComputeQueuePayload) {
    const parsed = ComputeQueuePayloadSchema.parse(payload);

    await this.queue.add(RUN_COMPUTE_JOB, parsed, {
      jobId: parsed.computeJobId,
      attempts: 3,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: 100,
      removeOnFail: 100
    });
  }

  async onModuleDestroy() {
    await this.queue.close();
  }
}

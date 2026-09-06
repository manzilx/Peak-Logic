import { Injectable } from "@nestjs/common";
import type { OnModuleDestroy } from "@nestjs/common";
import { Queue } from "bullmq";

import {
  IMPORT_QUEUE_NAME,
  ImportQueuePayloadSchema,
  RUN_IMPORT_JOB,
  type ImportQueuePayload
} from "@schedulepro/contracts";

import { RedisConnection } from "../../integrations/redis/redis.connection";

@Injectable()
export class ImportQueueService implements OnModuleDestroy {
  private readonly queue: Queue<ImportQueuePayload>;

  constructor(redisConnection: RedisConnection) {
    this.queue = new Queue<ImportQueuePayload>(IMPORT_QUEUE_NAME, {
      connection: redisConnection.getClient()
    });
  }

  async enqueue(payload: ImportQueuePayload) {
    const parsed = ImportQueuePayloadSchema.parse(payload);

    await this.queue.add(RUN_IMPORT_JOB, parsed, {
      jobId: parsed.importJobId,
      attempts: 2,
      backoff: { type: "exponential", delay: 10000 },
      removeOnComplete: 100,
      removeOnFail: 100
    });
  }

  /**
   * Best-effort removal of a queued BullMQ job so a deleted import
   * can't still be picked up by the worker. An actively-processing job
   * holds a lock and throws on remove — swallow it; the worker fails
   * its final status update harmlessly once the DB row is gone.
   */
  async remove(importJobId: string) {
    try {
      const job = await this.queue.getJob(importJobId);
      if (job) {
        await job.remove();
      }
    } catch {
      // Job is active/locked or already gone — safe to ignore.
    }
  }

  async onModuleDestroy() {
    await this.queue.close();
  }
}

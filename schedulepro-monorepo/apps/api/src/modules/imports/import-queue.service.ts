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
      removeOnComplete: 100,
      removeOnFail: 100
    });
  }

  async onModuleDestroy() {
    await this.queue.close();
  }
}

import { Injectable } from "@nestjs/common";
import type { OnModuleDestroy } from "@nestjs/common";
import IORedis from "ioredis";

@Injectable()
export class RedisConnection implements OnModuleDestroy {
  private readonly client = new IORedis(
    process.env.REDIS_URL ?? "redis://localhost:6379",
    {
      maxRetriesPerRequest: null
    }
  );

  getClient() {
    return this.client;
  }

  async onModuleDestroy() {
    await this.client.quit();
  }
}

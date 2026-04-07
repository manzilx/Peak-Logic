import type { HealthStatus } from "@schedulepro/contracts";

export class SchedulerEngineClient {
  constructor(private readonly baseUrl: string) {}

  async getHealth(): Promise<HealthStatus> {
    const response = await fetch(`${this.baseUrl}/health`);
    return (await response.json()) as HealthStatus;
  }
}

import { Injectable, Logger } from "@nestjs/common";

/**
 * Tiny synchronous CPM client for the build-from-template flow.
 *
 * The worker has a richer client at apps/worker — this is a slim,
 * fetch-only mirror so the API can run CPM in-line without going
 * through BullMQ. Build-from-template needs the post-CPM floats /
 * project finish before it can run Schedule Quality, so we can't
 * fire-and-forget through a queue here.
 */

interface RunCpmApiResponse {
  project_id: string;
  status: string;
  project_finish: string | null;
}

export interface RunCpmResponse {
  projectId: string;
  status: string;
  projectFinish: string | null;
}

@Injectable()
export class BuildEngineClient {
  private readonly logger = new Logger(BuildEngineClient.name);
  private readonly baseUrl =
    process.env.SCHEDULER_ENGINE_URL ?? "http://localhost:8000";

  async runCpm(projectId: string): Promise<RunCpmResponse> {
    const url = `${this.baseUrl}/cpm/run`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project_id: projectId }),
    });
    if (!response.ok) {
      const errorBody = await response.text().catch(() => "<no body>");
      this.logger.error(`CPM ${url} → ${response.status}: ${errorBody}`);
      throw new Error(
        `Scheduler engine /cpm/run failed (${response.status}): ${errorBody}`
      );
    }
    const payload = (await response.json()) as RunCpmApiResponse;
    return {
      projectId: payload.project_id,
      status: payload.status,
      projectFinish: payload.project_finish,
    };
  }
}

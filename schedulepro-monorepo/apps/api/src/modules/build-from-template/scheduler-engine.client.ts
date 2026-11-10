import { Injectable, Logger } from "@nestjs/common";

import {
  fetchWithTimeout,
  resolveTimeoutMs,
} from "../../common/http/fetch-with-timeout";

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
  // Request-bound in-line CPM: 60 s default so a hung engine can't wedge
  // the build-from-template request forever.
  private readonly inlineTimeoutMs = resolveTimeoutMs(
    "ENGINE_INLINE_TIMEOUT_MS",
    60000
  );

  async runCpm(projectId: string): Promise<RunCpmResponse> {
    const token = process.env.SCHEDULER_ENGINE_TOKEN;
    if (!token || token.length < 32) {
      throw new Error("Scheduler credentials are not configured");
    }
    const url = `${this.baseUrl}/cpm/run`;
    const response = await fetchWithTimeout(
      url,
      {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ project_id: projectId }),
      },
      this.inlineTimeoutMs
    );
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

import { Injectable, Logger } from "@nestjs/common";

import { HealthStatusSchema } from "@schedulepro/contracts";

import {
  fetchWithTimeout,
  resolveTimeoutMs,
} from "../../common/http/fetch-with-timeout";

// ── API Response Types (snake_case from Python) ──

interface RunCpmApiResponse {
  project_id: string;
  status: string;
  project_finish: string | null;
  errors?: string[] | null;
}

interface RunTiaApiResponse {
  project_id: string;
  status: string;
  baseline_finish: string | null;
  impacted_finish: string | null;
  total_employer_delay: number;
  total_contractor_delay: number;
  total_neutral_delay: number;
  net_eot: number;
  delay_impacts: unknown[];
  waterfall_steps: unknown[];
  errors: string[];
}

interface RunMonteCarloApiResponse {
  project_id: string;
  status: string;
  iterations: number;
  deterministic_finish: string | null;
  p50_finish: string | null;
  p80_finish: string | null;
  p95_finish: string | null;
  mean_finish: string | null;
  std_dev_days: number;
  criticality: unknown[];
  errors: string[];
}

interface RunOptioneeringApiResponse {
  project_id: string;
  status: string;
  baseline_finish: string | null;
  total_generated: number;
  total_evaluated: number;
  elapsed_seconds: number;
  scenarios: unknown[];
  errors: string[];
}

interface RunResourceLevelingApiResponse {
  project_id: string;
  status: string;
  before_overallocations: number;
  after_overallocations: number;
  activities_shifted: number;
  total_shift_days: number;
  shifts: unknown[];
  errors: string[];
}

// ── Camel-case Response Types ──────────────────

export interface RunCpmResponse {
  projectId: string;
  status: string;
  projectFinish: string | null;
  errors: string[];
}

export interface RunTiaResponse {
  projectId: string;
  status: string;
  baselineFinish: string | null;
  impactedFinish: string | null;
  totalEmployerDelay: number;
  totalContractorDelay: number;
  totalNeutralDelay: number;
  netEot: number;
  delayImpacts: unknown[];
  waterfallSteps: unknown[];
  errors: string[];
}

export interface RunMonteCarloResponse {
  projectId: string;
  status: string;
  iterations: number;
  deterministicFinish: string | null;
  p50Finish: string | null;
  p80Finish: string | null;
  p95Finish: string | null;
  meanFinish: string | null;
  stdDevDays: number;
  criticality: unknown[];
  errors: string[];
}

export interface RunOptioneeringResponse {
  projectId: string;
  status: string;
  baselineFinish: string | null;
  totalGenerated: number;
  totalEvaluated: number;
  elapsedSeconds: number;
  scenarios: unknown[];
  errors: string[];
}

export interface RunResourceLevelingResponse {
  projectId: string;
  status: string;
  beforeOverallocations: number;
  afterOverallocations: number;
  activitiesShifted: number;
  totalShiftDays: number;
  shifts: unknown[];
  errors: string[];
}

@Injectable()
export class SchedulerEngineClient {
  private readonly logger = new Logger(SchedulerEngineClient.name);
  private readonly baseUrl =
    process.env.SCHEDULER_ENGINE_URL ?? "http://localhost:8000";
  // Compute posts (Monte Carlo, optioneering) run minutes. undici's global
  // dispatcher caps the response-header wait at ~300s (headersTimeout default
  // 300000), so we default just under that and clamp the effective value to
  // 295000: our AbortSignal.timeout then wins and surfaces a clean
  // FetchTimeoutError instead of an unmapped HeadersTimeoutError. Raising the
  // ceiling past ~5 min would need setGlobalDispatcher(new Agent({
  // headersTimeout: 0, bodyTimeout: 0 })) — deferred as an enhancement, not
  // this pass.
  private readonly computeTimeoutMs = Math.min(
    resolveTimeoutMs("ENGINE_COMPUTE_TIMEOUT_MS", 290000),
    295000
  );

  private async post<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    this.logger.debug(`POST ${url} body=${JSON.stringify(body)}`);

    const token = process.env.SCHEDULER_ENGINE_TOKEN;
    if (!token || token.length < 32) throw new Error("Scheduler credentials are not configured");

    const response = await fetchWithTimeout(
      url,
      {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(body)
      },
      this.computeTimeoutMs
    );

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "<no body>");
      this.logger.error(
        `Engine ${path} returned ${response.status}: ${errorBody}`
      );
      throw new Error(
        `Scheduler engine ${path} failed with ${response.status}: ${errorBody}`
      );
    }

    return (await response.json()) as T;
  }

  async getHealth() {
    // Parse the body regardless of HTTP status — the engine returns 503
    // with a valid { status: "down" } body that we must read as down. 8s
    // clears the engine's own 5s DB-connect probe, so a DB-down engine is
    // read as 503/down rather than misreported "unreachable".
    const response = await fetchWithTimeout(`${this.baseUrl}/health`, {}, 8000);
    const payload = await response.json();
    return HealthStatusSchema.parse(payload);
  }

  async runCpm(projectId: string): Promise<RunCpmResponse> {
    const payload = await this.post<RunCpmApiResponse>("/cpm/run", {
      project_id: projectId
    });

    return {
      projectId: payload.project_id,
      status: payload.status,
      projectFinish: payload.project_finish,
      errors: payload.errors ?? []
    };
  }

  async runTia(
    projectId: string,
    baselineId: string,
    delayEventIds?: string[]
  ): Promise<RunTiaResponse> {
    const payload = await this.post<RunTiaApiResponse>("/tia/run", {
      project_id: projectId,
      baseline_id: baselineId || undefined,
      delay_event_ids: delayEventIds ?? null
    });

    return {
      projectId: payload.project_id,
      status: payload.status,
      baselineFinish: payload.baseline_finish,
      impactedFinish: payload.impacted_finish,
      totalEmployerDelay: payload.total_employer_delay,
      totalContractorDelay: payload.total_contractor_delay,
      totalNeutralDelay: payload.total_neutral_delay,
      netEot: payload.net_eot,
      delayImpacts: payload.delay_impacts,
      waterfallSteps: payload.waterfall_steps,
      errors: payload.errors
    };
  }

  async runMonteCarlo(
    projectId: string,
    iterations?: number,
    uncertainty?: number
  ): Promise<RunMonteCarloResponse> {
    const payload = await this.post<RunMonteCarloApiResponse>(
      "/monte-carlo/run",
      {
        project_id: projectId,
        iterations: iterations ?? 1000,
        uncertainty: uncertainty ?? 0.3
      }
    );

    return {
      projectId: payload.project_id,
      status: payload.status,
      iterations: payload.iterations,
      deterministicFinish: payload.deterministic_finish,
      p50Finish: payload.p50_finish,
      p80Finish: payload.p80_finish,
      p95Finish: payload.p95_finish,
      meanFinish: payload.mean_finish,
      stdDevDays: payload.std_dev_days,
      criticality: payload.criticality,
      errors: payload.errors
    };
  }

  async runOptioneering(
    projectId: string,
    baselineId?: string,
    maxScenarios?: number
  ): Promise<RunOptioneeringResponse> {
    const payload = await this.post<RunOptioneeringApiResponse>(
      "/optioneering/run",
      {
        project_id: projectId,
        baseline_id: baselineId ?? null,
        max_scenarios: maxScenarios ?? 300
      }
    );

    return {
      projectId: payload.project_id,
      status: payload.status,
      baselineFinish: payload.baseline_finish,
      totalGenerated: payload.total_generated,
      totalEvaluated: payload.total_evaluated,
      elapsedSeconds: payload.elapsed_seconds,
      scenarios: payload.scenarios,
      errors: payload.errors
    };
  }

  async runResourceLeveling(
    projectId: string,
    maxShiftDays?: number,
    applyShifts?: boolean
  ): Promise<RunResourceLevelingResponse> {
    const payload = await this.post<RunResourceLevelingApiResponse>(
      "/resource-leveling/run",
      {
        project_id: projectId,
        max_shift_days: maxShiftDays ?? 0,
        apply_shifts: applyShifts ?? false
      }
    );

    return {
      projectId: payload.project_id,
      status: payload.status,
      beforeOverallocations: payload.before_overallocations,
      afterOverallocations: payload.after_overallocations,
      activitiesShifted: payload.activities_shifted,
      totalShiftDays: payload.total_shift_days,
      shifts: payload.shifts,
      errors: payload.errors
    };
  }
}

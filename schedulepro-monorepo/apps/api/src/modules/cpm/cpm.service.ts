import {
  Injectable,
  Logger,
  BadGatewayException,
  GatewayTimeoutException,
  ServiceUnavailableException,
} from "@nestjs/common";

import {
  RunInlineCpmResponseSchema,
  type RunInlineCpmRequest,
  type RunInlineCpmResponse,
} from "@schedulepro/contracts";

import {
  fetchWithTimeout,
  FetchTimeoutError,
  resolveTimeoutMs,
} from "../../common/http/fetch-with-timeout";

/**
 * Thin proxy to the Python engine's stateless CPM endpoint. Keeps
 * the engine off the public-facing URL surface — clients always go
 * through the API which adds auth/CORS/etc.
 *
 * snake_case ⇄ camelCase translation lives here so the engine
 * schema stays Python-idiomatic and the wire schema stays JS-
 * idiomatic.
 */
@Injectable()
export class CpmService {
  private readonly logger = new Logger(CpmService.name);
  private readonly engineUrl =
    process.env.SCHEDULER_ENGINE_URL ?? "http://localhost:8000";
  // Request-bound in-line CPM: 60 s default so a hung engine can't wedge
  // the caller's request forever.
  private readonly inlineTimeoutMs = resolveTimeoutMs(
    "ENGINE_INLINE_TIMEOUT_MS",
    60000
  );

  async runInline(req: RunInlineCpmRequest): Promise<RunInlineCpmResponse> {
    const token = process.env.SCHEDULER_ENGINE_TOKEN;
    if (!token || token.length < 32) {
      throw new ServiceUnavailableException("Scheduler credentials are not configured");
    }
    const enginePayload = {
      activities: req.activities.map((a) => ({
        id: a.id,
        duration: a.duration,
        calendar_id: a.calendarId ?? null,
        actual_start: a.actualStart ?? null,
        actual_finish: a.actualFinish ?? null,
        planned_start: a.plannedStart ?? null,
        constraint_type: a.constraintType ?? null,
        constraint_date: a.constraintDate ?? null,
        status: a.status ?? null,
        percent_complete: a.percentComplete ?? null,
      })),
      dependencies: req.dependencies.map((d) => ({
        predecessor_id: d.predecessorId,
        successor_id: d.successorId,
        type: d.type,
        lag_days: d.lagDays,
      })),
      calendars: req.calendars.map((c) => ({
        id: c.id ?? null,
        work_days: c.workDays,
        holidays: c.holidays,
        extra_work_days: c.extraWorkDays,
      })),
      project_start: req.projectStart,
      data_date: req.dataDate ?? null,
    };

    const url = `${this.engineUrl}/cpm/run-inline`;
    let raw: {
      status: "completed" | "failed";
      project_finish: string | null;
      activities: Array<{
        id: string;
        early_start: string | null;
        early_finish: string | null;
        late_start: string | null;
        late_finish: string | null;
        total_float: number;
        free_float: number;
        is_critical: boolean;
      }>;
      errors: string[];
    };
    try {
      const response = await fetchWithTimeout(
        url,
        {
          method: "POST",
          redirect: "error",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify(enginePayload),
        },
        this.inlineTimeoutMs
      );

      if (!response.ok) {
        const errorBody = await response.text().catch(() => "<no body>");
        this.logger.error(
          `Engine /cpm/run-inline returned ${response.status}: ${errorBody}`
        );
        throw new BadGatewayException(
          `Scheduler engine /cpm/run-inline failed (${response.status})`
        );
      }

      // response.json() shares the fetch's AbortSignal, so a slow-body
      // trickle aborts here too — keep it inside this try so the abort maps
      // to a 504 like the fetch timeout, not an unmapped TimeoutError → 500.
      raw = (await response.json()) as typeof raw;
    } catch (error) {
      if (error instanceof FetchTimeoutError) {
        this.logger.error(
          `Inline CPM proxy timed out after ${error.timeoutMs} ms`
        );
        throw new GatewayTimeoutException(
          `Scheduler engine timed out after ${error.timeoutMs} ms`
        );
      }
      // A non-ok engine status was already mapped to a 502 above; re-throw it
      // unchanged rather than double-wrapping its message.
      if (error instanceof BadGatewayException) {
        throw error;
      }
      // A slow-body abort surfaces as a raw DOMException named "TimeoutError"
      // — fetchWithTimeout already returned the Response, so this one isn't
      // wrapped as a FetchTimeoutError. Map it to 504 like the fetch timeout.
      if (error instanceof Error && error.name === "TimeoutError") {
        this.logger.error(
          `Inline CPM proxy body read timed out after ${this.inlineTimeoutMs} ms`
        );
        throw new GatewayTimeoutException(
          `Scheduler engine timed out after ${this.inlineTimeoutMs} ms`
        );
      }
      const message =
        error instanceof Error ? error.message : "engine unreachable";
      this.logger.error(`Inline CPM proxy fetch failed: ${message}`);
      throw new BadGatewayException(`Scheduler engine unreachable: ${message}`);
    }

    return RunInlineCpmResponseSchema.parse({
      status: raw.status,
      projectFinish: raw.project_finish,
      activities: raw.activities.map((a) => ({
        id: a.id,
        earlyStart: a.early_start,
        earlyFinish: a.early_finish,
        lateStart: a.late_start,
        lateFinish: a.late_finish,
        totalFloat: a.total_float,
        freeFloat: a.free_float,
        isCritical: a.is_critical,
      })),
      errors: raw.errors,
    });
  }
}

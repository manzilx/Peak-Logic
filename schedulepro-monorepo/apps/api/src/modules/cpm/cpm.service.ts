import { Injectable, Logger, BadGatewayException } from "@nestjs/common";

import {
  RunInlineCpmResponseSchema,
  type RunInlineCpmRequest,
  type RunInlineCpmResponse,
} from "@schedulepro/contracts";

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

  async runInline(req: RunInlineCpmRequest): Promise<RunInlineCpmResponse> {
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
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(enginePayload),
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "engine unreachable";
      this.logger.error(`Inline CPM proxy fetch failed: ${message}`);
      throw new BadGatewayException(`Scheduler engine unreachable: ${message}`);
    }

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "<no body>");
      this.logger.error(
        `Engine /cpm/run-inline returned ${response.status}: ${errorBody}`
      );
      throw new BadGatewayException(
        `Scheduler engine /cpm/run-inline failed (${response.status})`
      );
    }

    const raw = (await response.json()) as {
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

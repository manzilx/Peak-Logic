// Pure helpers: build the engine /tia/run request for a what-if change and
// summarise the response. No scheduling arithmetic happens here — every
// figure is a field of the engine response.

import type {
  ActionResult,
  TiaEngineResponse,
  TiaRunRequest,
} from "../engine/tia";

export type WhatIfChange =
  | {
      kind: "delay";
      activityId: string;
      activityCode: string;
      days: number;
      startDateIso: string;
    }
  | {
      kind: "duration";
      activityId: string;
      activityCode: string;
      newDuration: number;
    };

export interface WhatIfScenarioSummary {
  originalFinish: string;
  newFinish: string;
  deltaDays: number;
  criticalPathChanged: boolean;
  impactedActivities: number;
  warnings: string[];
  dataDate: string | null;
}

export function buildWhatIfRequest(
  projectId: string,
  change: WhatIfChange
): TiaRunRequest {
  const base = {
    project_id: projectId,
    baseline_id: "__CURRENT__",
    include_stored_events: false,
  };
  if (change.kind === "delay") {
    return {
      ...base,
      inline_events: [
        {
          name: `What-if: ${change.activityCode} start delay ${change.days}d`,
          delay_type: "LATE_START",
          responsibility: "NEUTRAL",
          start_date: change.startDateIso,
          duration_days: change.days,
          affected_activity_ids: [change.activityId],
        },
      ],
    };
  }
  return {
    ...base,
    inline_events: [
      {
        name: `What-if: ${change.activityCode} duration ${change.newDuration}d`,
        delay_type: "DURATION_CHANGE",
        new_duration: change.newDuration,
        affected_activity_ids: [change.activityId],
      },
    ],
  };
}

export function summariseWhatIf(
  res: TiaEngineResponse
): ActionResult<WhatIfScenarioSummary> {
  const errors = res.errors ?? [];
  const warnings = res.warnings ?? [];
  if (res.status === "failed") {
    return { ok: false, error: errors.join("; ") };
  }
  // A what-if sends exactly one inline event; if the engine skipped it the
  // response is "completed" with an unchanged finish and no impacts.
  if (
    !res.baseline_finish ||
    !res.impacted_finish ||
    (res.delay_impacts ?? []).length !== 1
  ) {
    return {
      ok: false,
      error:
        [...warnings, ...errors].join("; ") ||
        "The engine did not apply this change.",
    };
  }
  if (res.finish_delta_days == null) {
    return {
      ok: false,
      error:
        "Engine did not return finish_delta_days — restart/upgrade the scheduler engine",
    };
  }

  const baseCrit = new Set(res.baseline_critical_ids ?? []);
  const impCrit = new Set(res.impacted_critical_ids ?? []);
  const criticalPathChanged =
    baseCrit.size !== impCrit.size ||
    [...baseCrit].some((id) => !impCrit.has(id));

  const baseDates = new Map(
    (res.baseline_activity_dates ?? []).map((d) => [d.id, d])
  );
  let impactedActivities = 0;
  for (const d of res.impacted_activity_dates ?? []) {
    const b = baseDates.get(d.id);
    if (!b || b.early_start !== d.early_start || b.early_finish !== d.early_finish) {
      impactedActivities++;
    }
  }

  return {
    ok: true,
    data: {
      originalFinish: res.baseline_finish,
      newFinish: res.impacted_finish,
      deltaDays: res.finish_delta_days,
      criticalPathChanged,
      impactedActivities,
      warnings,
      dataDate: res.data_date ?? null,
    },
  };
}

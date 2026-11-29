/**
 * Tests for the engine-backed what-if request builder and response summary.
 */
import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import {
  buildWhatIfRequest,
  summariseWhatIf,
} from "../engine-scenario";
import type { TiaEngineResponse } from "../../engine/tia";

function response(over: Partial<TiaEngineResponse> = {}): TiaEngineResponse {
  return {
    status: "completed",
    errors: [],
    warnings: ["w1"],
    baseline_finish: "2026-03-16",
    impacted_finish: "2026-03-26",
    finish_delta_days: 10,
    delay_impacts: [{}],
    baseline_critical_ids: ["51", "52"],
    impacted_critical_ids: ["51", "52"],
    baseline_activity_dates: [
      { id: "50", early_start: "2026-02-23", early_finish: "2026-03-01" },
      { id: "51", early_start: "2026-02-10", early_finish: "2026-03-11" },
      { id: "52", early_start: "2026-03-12", early_finish: "2026-03-16" },
    ],
    impacted_activity_dates: [
      { id: "50", early_start: "2026-02-23", early_finish: "2026-03-01" },
      { id: "51", early_start: "2026-02-10", early_finish: "2026-03-21" },
      { id: "52", early_start: "2026-03-22", early_finish: "2026-03-26" },
    ],
    data_date: "2026-02-20",
    ...over,
  };
}

describe("buildWhatIfRequest", () => {
  it("builds a delay request", () => {
    assert.deepEqual(
      buildWhatIfRequest("p", {
        kind: "delay",
        activityId: "51",
        activityCode: "P200",
        days: 10,
        startDateIso: "2026-03-02",
      }),
      {
        project_id: "p",
        baseline_id: "__CURRENT__",
        include_stored_events: false,
        inline_events: [
          {
            name: "What-if: P200 start delay 10d",
            delay_type: "LATE_START",
            responsibility: "NEUTRAL",
            start_date: "2026-03-02",
            duration_days: 10,
            affected_activity_ids: ["51"],
          },
        ],
      }
    );
  });

  it("builds a duration request", () => {
    assert.deepEqual(
      buildWhatIfRequest("p", {
        kind: "duration",
        activityId: "52",
        activityCode: "P300",
        newDuration: 2,
      }),
      {
        project_id: "p",
        baseline_id: "__CURRENT__",
        include_stored_events: false,
        inline_events: [
          {
            name: "What-if: P300 duration 2d",
            delay_type: "DURATION_CHANGE",
            new_duration: 2,
            affected_activity_ids: ["52"],
          },
        ],
      }
    );
  });
});

describe("summariseWhatIf", () => {
  it("summarises engine fields", () => {
    const r = summariseWhatIf(response());
    assert.deepEqual(r, {
      ok: true,
      data: {
        originalFinish: "2026-03-16",
        newFinish: "2026-03-26",
        deltaDays: 10,
        criticalPathChanged: false,
        impactedActivities: 2,
        warnings: ["w1"],
        dataDate: "2026-02-20",
      },
    });
  });

  it("preserves a negative delta", () => {
    const r = summariseWhatIf(response({ finish_delta_days: -3 }));
    assert.ok(r.ok);
    if (r.ok) assert.equal(r.data.deltaDays, -3);
  });

  it("detects a critical path change", () => {
    const r = summariseWhatIf(response({ impacted_critical_ids: ["51"] }));
    assert.ok(r.ok);
    if (r.ok) assert.equal(r.data.criticalPathChanged, true);
  });

  it("fails on failed status", () => {
    const r = summariseWhatIf(response({ status: "failed", errors: ["a", "b"] }));
    assert.deepEqual(r, { ok: false, error: "a; b" });
  });

  it("fails on null finish", () => {
    const r = summariseWhatIf(response({ impacted_finish: null }));
    assert.equal(r.ok, false);
  });

  it("fails when the engine skipped the event (no delay impacts)", () => {
    const r = summariseWhatIf(
      response({
        delay_impacts: [],
        warnings: ["Event skipped: activity not found"],
      })
    );
    assert.equal(r.ok, false);
    if (!r.ok) assert.ok(r.error.includes("Event skipped: activity not found"));
  });

  it("gives a non-empty error for a null finish with no messages", () => {
    const r = summariseWhatIf(
      response({ impacted_finish: null, errors: [], warnings: [] })
    );
    assert.equal(r.ok, false);
    if (!r.ok) assert.ok(r.error.length > 0);
  });

  it("fails when finish_delta_days is missing", () => {
    const r = summariseWhatIf(response({ finish_delta_days: undefined }));
    assert.equal(r.ok, false);
    const n = summariseWhatIf(response({ finish_delta_days: null }));
    assert.equal(n.ok, false);
  });
});

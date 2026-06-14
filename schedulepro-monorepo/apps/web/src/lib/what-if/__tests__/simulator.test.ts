/**
 * Characterization tests for the frontend what-if CPM simulator.
 *
 * This module is delicately calibrated to agree with the backend forensic
 * TIA "down to the working day" (see simulator.ts header), but apps/web
 * had no test runner, so none of that was guarded. These property-based
 * tests lock in the guarantees the implementation comments call out as
 * load-bearing:
 *
 *   - a LATE_START delay on a serial critical chain pushes the finish by
 *     exactly N working days, NOT N×(chain length) — the non-compounding
 *     anchor behaviour (the headline correctness property)
 *   - an absolute duration extension on a critical activity moves the
 *     finish by the delta
 *   - a delay absorbed by an activity's float does not move the finish
 *   - dependency-type timing (FS / SS) propagates correctly
 *   - the delayEventToChanges adapter maps event types to the right
 *     SimChange kinds
 *
 * Mon–Fri calendar throughout so weekend skipping is exercised.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import {
  simulateWhatIf,
  delayEventToChanges,
  type SimActivity,
  type SimDependency,
} from "../simulator";
import type { WorkCalendar } from "../calendar";

const MON_FRI: WorkCalendar = {
  name: "Mon-Fri",
  workDays: 31, // Mon+Tue+Wed+Thu+Fri
  hoursPerDay: 8,
  exceptions: [],
};
const OPTS = { calendar: MON_FRI };
const START = "2026-01-05"; // a Monday

function act(
  id: string,
  duration: number,
  overrides: Partial<SimActivity> = {}
): SimActivity {
  return {
    id,
    code: id,
    name: id,
    duration,
    plannedStart: START,
    earlyStart: START,
    earlyFinish: null,
    totalFloat: null,
    isCritical: false,
    status: "not_started",
    ...overrides,
  };
}

function dep(
  predecessorId: string,
  successorId: string,
  type = "fs",
  lagDays = 0
): SimDependency {
  return {
    id: `${predecessorId}->${successorId}`,
    predecessorId,
    successorId,
    type,
    lagDays,
  };
}

describe("simulateWhatIf — LATE_START does not compound on a serial chain", () => {
  // A → B → C, all critical. A single 10-day late start on A must push the
  // finish by exactly 10 working days, not 30 (the bug the anchor pre-pass
  // exists to prevent).
  const acts = [act("A", 5), act("B", 5), act("C", 5)];
  const deps = [dep("A", "B"), dep("B", "C")];

  it("pushes the finish by exactly the delay", () => {
    const r = simulateWhatIf(
      acts,
      deps,
      { activityId: "A", kind: "delay", value: 10 },
      OPTS
    );
    assert.equal(r.deltaDays, 10);
  });
});

describe("simulateWhatIf — absolute duration extension on the critical path", () => {
  const acts = [act("A", 5), act("B", 5), act("C", 5)];
  const deps = [dep("A", "B"), dep("B", "C")];

  it("moves the finish by the duration delta", () => {
    // B goes 5 → 12 working days (+7); the chain is critical, so +7.
    const r = simulateWhatIf(
      acts,
      deps,
      { activityId: "B", kind: "duration", value: 12 },
      OPTS
    );
    assert.equal(r.deltaDays, 7);
  });
});

describe("simulateWhatIf — float absorbs a small delay", () => {
  // S → A(10) and S → B(2), both → F. A is the driver; B carries float.
  // Delaying B by 5 (< its float) must not move the project finish.
  const acts = [act("S", 0), act("A", 10), act("B", 2), act("F", 0)];
  const deps = [dep("S", "A"), dep("S", "B"), dep("A", "F"), dep("B", "F")];

  it("does not move the finish when the delay fits inside float", () => {
    const r = simulateWhatIf(
      acts,
      deps,
      { activityId: "B", kind: "delay", value: 5 },
      OPTS
    );
    assert.equal(r.deltaDays, 0);
  });

  it("does move the finish once the delay exceeds float", () => {
    // B float is 8 working days; a 12-day delay overruns it by 4.
    const r = simulateWhatIf(
      acts,
      deps,
      { activityId: "B", kind: "delay", value: 12 },
      OPTS
    );
    assert.ok(r.deltaDays > 0);
  });
});

describe("simulateWhatIf — dependency-type timing", () => {
  it("SS+0 starts the successor with the predecessor", () => {
    const acts = [act("A", 5), act("B", 3)];
    const deps = [dep("A", "B", "ss", 0)];
    const r = simulateWhatIf(acts, deps, [], OPTS);
    const a = r.activities.find((x) => x.id === "A")!;
    const b = r.activities.find((x) => x.id === "B")!;
    assert.equal(a.earlyStart, b.earlyStart);
  });

  it("FS+0 starts the successor after the predecessor finishes", () => {
    const acts = [act("A", 5), act("B", 3)];
    const deps = [dep("A", "B", "fs", 0)];
    const r = simulateWhatIf(acts, deps, [], OPTS);
    const a = r.activities.find((x) => x.id === "A")!;
    const b = r.activities.find((x) => x.id === "B")!;
    assert.ok((b.earlyStart ?? "") > (a.earlyStart ?? ""));
  });
});

describe("delayEventToChanges — event-type mapping", () => {
  it("maps late_start to a delay change", () => {
    const c = delayEventToChanges({
      id: "e1",
      name: "x",
      delayType: "late_start",
      durationDays: 7,
      affectedActivityIds: ["A"],
    });
    assert.equal(c.length, 1);
    assert.equal(c[0].kind, "delay");
    assert.equal(c[0].value, 7);
  });

  it("maps a single-activity duration_extension to duration_delta", () => {
    const c = delayEventToChanges({
      id: "e2",
      name: "x",
      delayType: "duration_extension",
      durationDays: 4,
      affectedActivityIds: ["A"],
    });
    assert.equal(c[0].kind, "duration_delta");
    assert.equal(c[0].value, 4);
  });

  it("maps a suspension with a startDate to an absolute not_before floor", () => {
    const c = delayEventToChanges(
      {
        id: "e3",
        name: "x",
        delayType: "suspension",
        durationDays: 5,
        startDate: "2026-02-02", // a Monday
        affectedActivityIds: ["A", "B"],
      },
      OPTS
    );
    assert.equal(c.length, 2);
    assert.equal(c[0].kind, "not_before");
    assert.ok(typeof c[0].date === "string" && c[0].date.length === 10);
  });
});

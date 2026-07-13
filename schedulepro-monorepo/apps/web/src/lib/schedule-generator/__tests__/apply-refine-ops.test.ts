/**
 * Regression tests for applyRefineOps — codifies the CURRENT behavior
 * of all six ops (happy paths + every skip path) before the copilot
 * upgrade builds on it (diff preview, new op types). Written and run
 * green against the unmodified implementation.
 *
 * Pure function (no I/O); runs via the apps/web lib test runner.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { applyRefineOps, type GeneratedSchedule } from "../pipeline";
import type { GenActivity, GenDependency, RefineOp } from "../stage-schemas";

function a(code: string, wbsCode = "P", duration = 5): GenActivity {
  return { code, name: code, wbsCode, duration, activityType: "task" };
}
function d(predecessorCode: string, successorCode: string): GenDependency {
  return { predecessorCode, successorCode, depType: "FS", lag: 0 };
}
function sched(
  activities: GenActivity[],
  dependencies: GenDependency[] = []
): GeneratedSchedule {
  return {
    wbs: [{ code: "P", name: "P", parentCode: null }],
    activities,
    dependencies,
  };
}

describe("applyRefineOps — add_activity", () => {
  it("adds a new activity", () => {
    const { schedule, applied, skipped } = applyRefineOps(sched([a("X")]), [
      { op: "add_activity", activity: a("Y") },
    ]);
    assert.equal(schedule.activities.length, 2);
    assert.equal(applied, 1);
    assert.equal(skipped.length, 0);
  });

  it("skips when the code already exists", () => {
    const { schedule, applied, skipped } = applyRefineOps(sched([a("X")]), [
      { op: "add_activity", activity: a("X") },
    ]);
    assert.equal(schedule.activities.length, 1);
    assert.equal(applied, 0);
    assert.equal(skipped.length, 1);
    assert.match(skipped[0], /add_activity X/);
  });
});

describe("applyRefineOps — update_activity", () => {
  it("patches only the given fields", () => {
    const { schedule, applied } = applyRefineOps(sched([a("X")]), [
      { op: "update_activity", code: "X", patch: { duration: 12 } },
    ]);
    const x = schedule.activities.find((act) => act.code === "X");
    assert.equal(x?.duration, 12);
    assert.equal(x?.name, "X");
    assert.equal(applied, 1);
  });

  it("skips a missing code", () => {
    const { applied, skipped } = applyRefineOps(sched([a("X")]), [
      { op: "update_activity", code: "GHOST", patch: { duration: 12 } },
    ]);
    assert.equal(applied, 0);
    assert.equal(skipped.length, 1);
    assert.match(skipped[0], /update_activity GHOST/);
  });
});

describe("applyRefineOps — delete_activity", () => {
  it("removes the activity and cascades its dependencies", () => {
    const { schedule, applied } = applyRefineOps(
      sched([a("X"), a("Y"), a("Z")], [d("X", "Y"), d("Y", "Z")]),
      [{ op: "delete_activity", code: "Y" }]
    );
    assert.equal(schedule.activities.length, 2);
    assert.equal(schedule.dependencies.length, 0);
    assert.equal(applied, 1);
  });

  it("skips a missing code", () => {
    const { schedule, applied, skipped } = applyRefineOps(
      sched([a("X")], []),
      [{ op: "delete_activity", code: "GHOST" }]
    );
    assert.equal(schedule.activities.length, 1);
    assert.equal(applied, 0);
    assert.equal(skipped.length, 1);
  });
});

describe("applyRefineOps — add_dependency", () => {
  it("adds a new edge", () => {
    const { schedule, applied } = applyRefineOps(sched([a("X"), a("Y")]), [
      { op: "add_dependency", dependency: d("X", "Y") },
    ]);
    assert.equal(schedule.dependencies.length, 1);
    assert.equal(applied, 1);
  });

  it("ignores a duplicate pair but reports it in skipped", () => {
    // A refine proposal made entirely of already-true adds renders as
    // "no effective changes" — the skipped entry is the only way the
    // user can see WHY nothing changed.
    const { schedule, applied, skipped } = applyRefineOps(
      sched([a("X"), a("Y")], [d("X", "Y")]),
      [{ op: "add_dependency", dependency: { ...d("X", "Y"), lag: 5 } }]
    );
    assert.equal(schedule.dependencies.length, 1);
    assert.equal(schedule.dependencies[0].lag, 0);
    assert.equal(applied, 0);
    assert.equal(skipped.length, 1);
    assert.match(skipped[0], /add_dependency X→Y: already exists/);
  });
});

describe("applyRefineOps — delete_dependency", () => {
  it("removes the edge", () => {
    const { schedule, applied } = applyRefineOps(
      sched([a("X"), a("Y")], [d("X", "Y")]),
      [{ op: "delete_dependency", predecessorCode: "X", successorCode: "Y" }]
    );
    assert.equal(schedule.dependencies.length, 0);
    assert.equal(applied, 1);
  });

  it("skips a missing edge", () => {
    const { applied, skipped } = applyRefineOps(sched([a("X"), a("Y")]), [
      { op: "delete_dependency", predecessorCode: "X", successorCode: "Y" },
    ]);
    assert.equal(applied, 0);
    assert.equal(skipped.length, 1);
    assert.match(skipped[0], /delete_dependency X→Y/);
  });
});

describe("applyRefineOps — add_wbs", () => {
  it("adds a new node", () => {
    const { schedule, applied } = applyRefineOps(sched([a("X")]), [
      { op: "add_wbs", wbs: { code: "Q", name: "Q pkg", parentCode: null } },
    ]);
    assert.equal(schedule.wbs.length, 2);
    assert.equal(applied, 1);
  });

  it("silently ignores a duplicate code (not counted, not skipped)", () => {
    const { schedule, applied, skipped } = applyRefineOps(sched([a("X")]), [
      { op: "add_wbs", wbs: { code: "P", name: "renamed", parentCode: null } },
    ]);
    assert.equal(schedule.wbs.length, 1);
    assert.equal(schedule.wbs[0].name, "P");
    assert.equal(applied, 0);
    assert.equal(skipped.length, 0);
  });
});

describe("applyRefineOps — general", () => {
  it("does not mutate the input schedule", () => {
    const input = sched([a("X"), a("Y")], [d("X", "Y")]);
    const ops: RefineOp[] = [
      { op: "delete_activity", code: "Y" },
      { op: "update_activity", code: "X", patch: { name: "renamed" } },
    ];
    applyRefineOps(input, ops);
    assert.equal(input.activities.length, 2);
    assert.equal(input.activities[0].name, "X");
    assert.equal(input.dependencies.length, 1);
  });

  it("applies a mixed batch in order and reports counts", () => {
    const { schedule, applied, skipped } = applyRefineOps(
      sched([a("X"), a("Y")], [d("X", "Y")]),
      [
        { op: "add_activity", activity: a("Z") },
        { op: "add_dependency", dependency: d("Y", "Z") },
        { op: "update_activity", code: "GHOST", patch: { duration: 1 } },
        { op: "delete_dependency", predecessorCode: "X", successorCode: "Y" },
      ]
    );
    assert.equal(schedule.activities.length, 3);
    assert.deepEqual(
      schedule.dependencies.map((x) => `${x.predecessorCode}→${x.successorCode}`),
      ["Y→Z"]
    );
    assert.equal(applied, 3);
    assert.equal(skipped.length, 1);
  });
});

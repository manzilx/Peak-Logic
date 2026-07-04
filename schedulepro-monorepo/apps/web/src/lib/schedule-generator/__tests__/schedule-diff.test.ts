/**
 * Tests for diffSchedules — the pure structural diff that powers the
 * copilot's pending-change preview card. The diff is computed from
 * actual before/after schedules so it reflects repair-pass renames
 * and drops, not just the raw ops list.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { diffSchedules } from "../schedule-diff";
import { applyRefineOps, validateAndRepair, type GeneratedSchedule } from "../pipeline";
import type { GenActivity, GenDependency } from "../stage-schemas";

function a(code: string, wbsCode = "P", duration = 5): GenActivity {
  return { code, name: code, wbsCode, duration, activityType: "task" };
}
function d(
  predecessorCode: string,
  successorCode: string,
  lag = 0
): GenDependency {
  return { predecessorCode, successorCode, depType: "FS", lag };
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

describe("diffSchedules — activities", () => {
  it("reports added, removed, and modified with changedFields", () => {
    const before = sched([a("X"), a("Y"), a("Z")]);
    const after = sched([
      { ...a("X"), duration: 9, name: "X renamed" },
      a("Y"),
      a("W"),
    ]);
    const diff = diffSchedules(before, after);

    assert.equal(diff.counts.actAdded, 1);
    assert.equal(diff.counts.actModified, 1);
    assert.equal(diff.counts.actRemoved, 1);

    const modified = diff.activities.find((c) => c.kind === "modified");
    assert.equal(modified?.code, "X");
    assert.deepEqual(modified?.changedFields?.sort(), ["duration", "name"]);
    assert.equal(modified?.before?.duration, 5);
    assert.equal(modified?.after?.duration, 9);

    assert.equal(diff.activities.find((c) => c.kind === "added")?.code, "W");
    assert.equal(diff.activities.find((c) => c.kind === "removed")?.code, "Z");
  });

  it("treats identical schedules as empty", () => {
    const before = sched([a("X")], [d("X", "X2")]);
    const diff = diffSchedules(before, structuredClone(before));
    assert.equal(diff.isEmpty, true);
    assert.equal(diff.activities.length, 0);
    assert.equal(diff.dependencies.length, 0);
  });
});

describe("diffSchedules — rich fields", () => {
  it("a pure set_responsibility/set_constraint change is a visible diff", () => {
    const before = sched([a("X")]);
    const after = sched([
      {
        ...a("X"),
        responsibility: "by_others",
        constraintType: "snet",
        constraintDate: "2026-09-01",
      },
    ]);
    const diff = diffSchedules(before, after);
    assert.equal(diff.counts.actModified, 1);
    assert.deepEqual(diff.activities[0].changedFields?.sort(), [
      "constraintDate",
      "constraintType",
      "responsibility",
    ]);
  });

  it("treats null and undefined as the same unset state (no phantom diffs)", () => {
    const before = sched([{ ...a("X"), constraintType: undefined }]);
    const after = sched([{ ...a("X"), constraintType: null, constraintDate: null }]);
    const diff = diffSchedules(before, after);
    assert.equal(diff.isEmpty, true);
  });
});

describe("diffSchedules — dependencies", () => {
  it("reports a lag change on the same pair as modified", () => {
    const before = sched([a("X"), a("Y")], [d("X", "Y", 0)]);
    const after = sched([a("X"), a("Y")], [d("X", "Y", 5)]);
    const diff = diffSchedules(before, after);
    assert.equal(diff.counts.depModified, 1);
    const mod = diff.dependencies[0];
    assert.equal(mod.kind, "modified");
    assert.equal(mod.key, "X→Y");
    assert.equal(mod.before?.lag, 0);
    assert.equal(mod.after?.lag, 5);
  });

  it("reports added and removed edges", () => {
    const before = sched([a("X"), a("Y"), a("Z")], [d("X", "Y")]);
    const after = sched([a("X"), a("Y"), a("Z")], [d("Y", "Z")]);
    const diff = diffSchedules(before, after);
    assert.equal(diff.counts.depAdded, 1);
    assert.equal(diff.counts.depRemoved, 1);
  });
});

describe("diffSchedules — wbs", () => {
  it("reports added wbs nodes", () => {
    const before = sched([a("X")]);
    const after: GeneratedSchedule = {
      ...structuredClone(before),
      wbs: [
        { code: "P", name: "P", parentCode: null },
        { code: "Q", name: "Q pkg", parentCode: null },
      ],
    };
    const diff = diffSchedules(before, after);
    assert.equal(diff.wbsAdded.length, 1);
    assert.equal(diff.wbsAdded[0].code, "Q");
    assert.equal(diff.isEmpty, false);
  });
});

describe("diffSchedules — integration with apply + repair", () => {
  it("shows a repair-renamed duplicate as an add under its new code", () => {
    const before = sched([a("X")]);
    // add_activity "X" is skipped by applyRefineOps, but a duplicate can
    // still arrive via the repair path: simulate by diffing against the
    // repaired result of a schedule that contained a duplicate.
    const { schedule: repaired } = validateAndRepair(
      sched([a("X"), a("X")])
    );
    const diff = diffSchedules(before, repaired);
    assert.equal(diff.counts.actAdded, 1);
    assert.match(diff.activities[0].code, /^X-\d+$/);
  });

  it("previews exactly what apply+repair produce for an ops batch", () => {
    const before = sched([a("X"), a("Y")], [d("X", "Y")]);
    const { schedule: applied } = applyRefineOps(before, [
      { op: "add_activity", activity: a("Z") },
      { op: "add_dependency", dependency: d("Y", "Z") },
      { op: "update_activity", code: "X", patch: { duration: 8 } },
    ]);
    const { schedule: next } = validateAndRepair(applied);
    const diff = diffSchedules(before, next);
    assert.equal(diff.counts.actAdded, 1);
    assert.equal(diff.counts.actModified, 1);
    assert.equal(diff.counts.depAdded, 1);
    assert.equal(diff.counts.actRemoved, 0);
  });
});

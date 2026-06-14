/**
 * Tests for validateAndRepair — the deterministic local repair pass that
 * guarantees a structurally-valid network whatever the model returned
 * (the "accuracy" backstop for AI-generated schedules). Covers each
 * documented repair plus the duplicate-code rename's collision guard.
 *
 * Pure function (no I/O); runs via the apps/web lib test runner.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { validateAndRepair } from "../pipeline";
import type { GenActivity, GenDependency } from "../stage-schemas";

function a(code: string, wbsCode = "P", duration = 1): GenActivity {
  return { code, name: code, wbsCode, duration, activityType: "task" };
}
function d(
  predecessorCode: string,
  successorCode: string
): GenDependency {
  return { predecessorCode, successorCode, depType: "FS", lag: 0 };
}

describe("validateAndRepair — dependencies", () => {
  it("drops a dependency referencing a missing activity", () => {
    const { schedule, repairs } = validateAndRepair({
      wbs: [{ code: "P", name: "P", parentCode: null }],
      activities: [a("X"), a("Y")],
      dependencies: [d("X", "Y"), d("X", "GHOST")],
    });
    assert.equal(schedule.dependencies.length, 1);
    assert.ok(repairs.some((r) => r.kind === "dangling_dependency"));
  });

  it("drops a self-dependency", () => {
    const { schedule, repairs } = validateAndRepair({
      wbs: [{ code: "P", name: "P", parentCode: null }],
      activities: [a("X"), a("Y")],
      dependencies: [d("X", "Y"), d("X", "X")],
    });
    assert.ok(!schedule.dependencies.some((e) => e.predecessorCode === e.successorCode));
    assert.ok(repairs.some((r) => r.kind === "self_dependency"));
  });

  it("dedupes identical dependency pairs", () => {
    const { schedule } = validateAndRepair({
      wbs: [{ code: "P", name: "P", parentCode: null }],
      activities: [a("X"), a("Y")],
      dependencies: [d("X", "Y"), d("X", "Y")],
    });
    assert.equal(
      schedule.dependencies.filter(
        (e) => e.predecessorCode === "X" && e.successorCode === "Y"
      ).length,
      1
    );
  });

  it("breaks a cycle into an acyclic graph", () => {
    const { schedule, repairs } = validateAndRepair({
      wbs: [{ code: "P", name: "P", parentCode: null }],
      activities: [a("A"), a("B"), a("C")],
      dependencies: [d("A", "B"), d("B", "C"), d("C", "A")],
    });
    assert.ok(repairs.some((r) => r.kind === "cycle_broken"));
    // Verify acyclicity: a Kahn topological sort must drain every node.
    const indeg = new Map(schedule.activities.map((x) => [x.code, 0]));
    for (const e of schedule.dependencies)
      indeg.set(e.successorCode, (indeg.get(e.successorCode) ?? 0) + 1);
    const q = [...indeg].filter(([, n]) => n === 0).map(([c]) => c);
    let drained = 0;
    while (q.length) {
      const c = q.shift()!;
      drained += 1;
      for (const e of schedule.dependencies.filter((x) => x.predecessorCode === c)) {
        const n = (indeg.get(e.successorCode) ?? 0) - 1;
        indeg.set(e.successorCode, n);
        if (n === 0) q.push(e.successorCode);
      }
    }
    assert.equal(drained, schedule.activities.length);
  });
});

describe("validateAndRepair — duplicate codes", () => {
  it("renames a duplicate activity code", () => {
    const { schedule, repairs } = validateAndRepair({
      wbs: [{ code: "P", name: "P", parentCode: null }],
      activities: [a("A"), a("A")],
      dependencies: [],
    });
    const codes = schedule.activities.map((x) => x.code);
    assert.equal(new Set(codes).size, codes.length); // all unique
    assert.ok(repairs.some((r) => r.kind === "duplicate_code"));
  });

  it("does not recreate a collision when the renamed code already exists", () => {
    // ["A","A","A-2"] must NOT yield two "A-2".
    const { schedule } = validateAndRepair({
      wbs: [{ code: "P", name: "P", parentCode: null }],
      activities: [a("A"), a("A"), a("A-2")],
      dependencies: [],
    });
    const codes = schedule.activities.map((x) => x.code);
    assert.equal(codes.length, 3);
    assert.equal(new Set(codes).size, 3); // every code unique
  });
});

describe("validateAndRepair — structure", () => {
  it("adds a missing WBS node for an activity's wbsCode", () => {
    const { schedule } = validateAndRepair({
      wbs: [],
      activities: [a("X", "NEWPKG")],
      dependencies: [],
    });
    assert.ok(schedule.wbs.some((w) => w.code === "NEWPKG"));
  });

  it("chains an orphan activity to a package peer", () => {
    // Two activities in package P; B is otherwise unlinked.
    const { schedule, repairs } = validateAndRepair({
      wbs: [{ code: "P", name: "P", parentCode: null }],
      activities: [a("P-01"), a("P-02")],
      dependencies: [],
    });
    // Both orphans initially; the repair links them so neither floats free.
    assert.ok(schedule.dependencies.length >= 1);
    assert.ok(repairs.some((r) => r.kind === "orphan_linked"));
  });
});

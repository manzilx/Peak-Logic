/**
 * Tests for the extended refine ops (copilot deeper edit powers):
 * update_dependency, update_wbs, delete_wbs, set_constraint,
 * set_responsibility, set_description, scale_durations — plus the
 * expandRefineOps bulk expansion and schema back-compat.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import {
  applyRefineOps,
  expandRefineOps,
  validateAndRepair,
  type GeneratedSchedule,
} from "../pipeline";
import {
  RefineResponseSchema,
  type GenActivity,
  type GenDependency,
  type GenWbsNode,
} from "../stage-schemas";

function a(
  code: string,
  wbsCode = "P",
  duration = 10,
  activityType: "task" | "milestone" = "task"
): GenActivity {
  return { code, name: code, wbsCode, duration, activityType };
}
function d(
  predecessorCode: string,
  successorCode: string,
  lag = 0
): GenDependency {
  return { predecessorCode, successorCode, depType: "FS", lag };
}
function w(code: string, parentCode: string | null = null): GenWbsNode {
  return { code, name: code, parentCode };
}
function sched(
  activities: GenActivity[],
  dependencies: GenDependency[] = [],
  wbs: GenWbsNode[] = [w("P")]
): GeneratedSchedule {
  return { wbs, activities, dependencies };
}

describe("update_dependency", () => {
  it("patches lag and/or type in place", () => {
    const { schedule, applied } = applyRefineOps(
      sched([a("X"), a("Y")], [d("X", "Y")]),
      [
        {
          op: "update_dependency",
          predecessorCode: "X",
          successorCode: "Y",
          patch: { depType: "SS", lag: 5 },
        },
      ]
    );
    assert.deepEqual(schedule.dependencies[0], {
      predecessorCode: "X",
      successorCode: "Y",
      depType: "SS",
      lag: 5,
    });
    assert.equal(applied, 1);
  });

  it("skips a missing edge without touching anything", () => {
    const input = sched([a("X"), a("Y")], [d("X", "Y")]);
    const { schedule, applied, skipped } = applyRefineOps(input, [
      {
        op: "update_dependency",
        predecessorCode: "Y",
        successorCode: "X",
        patch: { lag: 3 },
      },
    ]);
    assert.equal(applied, 0);
    assert.match(skipped[0], /update_dependency Y→X/);
    assert.equal(schedule.dependencies[0].lag, 0);
  });
});

describe("update_wbs / delete_wbs", () => {
  it("renames a wbs node", () => {
    const { schedule, applied } = applyRefineOps(
      sched([a("X")], [], [w("P")]),
      [{ op: "update_wbs", code: "P", patch: { name: "Procurement" } }]
    );
    assert.equal(schedule.wbs[0].name, "Procurement");
    assert.equal(applied, 1);
  });

  it("deletes an empty node and re-parents children", () => {
    const { schedule, applied } = applyRefineOps(
      sched([a("X", "C")], [], [w("P"), w("Q", "P"), w("C", "Q")]),
      [{ op: "delete_wbs", code: "Q" }]
    );
    assert.ok(!schedule.wbs.some((x) => x.code === "Q"));
    assert.equal(schedule.wbs.find((x) => x.code === "C")?.parentCode, "P");
    assert.equal(applied, 1);
  });

  it("requires reassignTo when the package has activities", () => {
    const { schedule, applied, skipped } = applyRefineOps(
      sched([a("X", "P")], [], [w("P"), w("Q")]),
      [{ op: "delete_wbs", code: "P" }]
    );
    assert.equal(applied, 0);
    assert.match(skipped[0], /reassignTo required/);
    assert.ok(schedule.wbs.some((x) => x.code === "P"));
  });

  it("moves activities to reassignTo and removes the node", () => {
    const { schedule, applied } = applyRefineOps(
      sched([a("X", "P")], [], [w("P"), w("Q")]),
      [{ op: "delete_wbs", code: "P", reassignTo: "Q" }]
    );
    assert.equal(schedule.activities[0].wbsCode, "Q");
    assert.ok(!schedule.wbs.some((x) => x.code === "P"));
    assert.equal(applied, 1);
  });

  it("skips self or unknown reassignTo", () => {
    const { applied, skipped } = applyRefineOps(
      sched([a("X", "P")], [], [w("P")]),
      [
        { op: "delete_wbs", code: "P", reassignTo: "P" },
        { op: "delete_wbs", code: "P", reassignTo: "NOPE" },
      ]
    );
    assert.equal(applied, 0);
    assert.equal(skipped.length, 2);
  });
});

describe("set_constraint", () => {
  it("applies a date-anchored constraint with its date", () => {
    const { schedule, applied } = applyRefineOps(sched([a("X")]), [
      {
        op: "set_constraint",
        code: "X",
        constraintType: "snet",
        constraintDate: "2026-09-01",
      },
    ]);
    assert.equal(schedule.activities[0].constraintType, "snet");
    assert.equal(schedule.activities[0].constraintDate, "2026-09-01");
    assert.equal(applied, 1);
  });

  it("skips a date-anchored constraint without a date — never invents dates", () => {
    const { schedule, applied, skipped } = applyRefineOps(sched([a("X")]), [
      { op: "set_constraint", code: "X", constraintType: "fnlt" },
    ]);
    assert.equal(applied, 0);
    assert.match(skipped[0], /requires constraintDate/);
    assert.equal(schedule.activities[0].constraintType, undefined);
  });

  it("applies asap without a date and null clears both fields", () => {
    const base = sched([
      { ...a("X"), constraintType: "snet", constraintDate: "2026-09-01" },
    ]);
    const first = applyRefineOps(base, [
      { op: "set_constraint", code: "X", constraintType: "asap" },
    ]);
    assert.equal(first.schedule.activities[0].constraintType, "asap");
    assert.equal(first.schedule.activities[0].constraintDate, null);

    const cleared = applyRefineOps(base, [
      { op: "set_constraint", code: "X", constraintType: null },
    ]);
    assert.equal(cleared.schedule.activities[0].constraintType, null);
    assert.equal(cleared.schedule.activities[0].constraintDate, null);
  });

  it("skips a missing activity", () => {
    const { applied, skipped } = applyRefineOps(sched([a("X")]), [
      { op: "set_constraint", code: "GHOST", constraintType: null },
    ]);
    assert.equal(applied, 0);
    assert.equal(skipped.length, 1);
  });
});

describe("set_responsibility / set_description", () => {
  it("sets both fields; missing codes skip", () => {
    const { schedule, applied, skipped } = applyRefineOps(sched([a("X")]), [
      { op: "set_responsibility", code: "X", responsibility: "by_others" },
      { op: "set_description", code: "X", description: "Interface handover" },
      { op: "set_responsibility", code: "GHOST", responsibility: "employer" },
    ]);
    assert.equal(schedule.activities[0].responsibility, "by_others");
    assert.equal(schedule.activities[0].description, "Interface handover");
    assert.equal(applied, 2);
    assert.equal(skipped.length, 1);
  });
});

describe("scale_durations", () => {
  it("scales by factor with rounding, skipping milestones", () => {
    const { schedule, applied, warnings } = applyRefineOps(
      sched([a("X", "P", 10), a("Y", "P", 15), a("M", "P", 0, "milestone")]),
      [{ op: "scale_durations", codes: ["X", "Y", "M"], factor: 1.2 }]
    );
    assert.equal(schedule.activities.find((x) => x.code === "X")?.duration, 12);
    assert.equal(schedule.activities.find((x) => x.code === "Y")?.duration, 18);
    assert.equal(schedule.activities.find((x) => x.code === "M")?.duration, 0);
    assert.equal(applied, 2);
    assert.ok(warnings.some((wn) => wn.includes("M is a milestone")));
  });

  it("clamps tasks to 1 day — never 0 (bulk-import treats 0 as milestone)", () => {
    const { schedule, warnings } = applyRefineOps(
      sched([a("X", "P", 2)]),
      [{ op: "scale_durations", codes: ["X"], delta: -5 }]
    );
    assert.equal(schedule.activities[0].duration, 1);
    assert.ok(warnings.some((wn) => wn.includes("clamped to 1d")));
  });

  it("selects a wbs subtree including descendants", () => {
    const { schedule } = applyRefineOps(
      sched(
        [a("X", "ENG", 10), a("Y", "ENG-SUB", 10), a("Z", "OTHER", 10)],
        [],
        [w("ENG"), w("ENG-SUB", "ENG"), w("OTHER")]
      ),
      [{ op: "scale_durations", wbsCode: "ENG", factor: 2 }]
    );
    assert.equal(schedule.activities.find((x) => x.code === "X")?.duration, 20);
    assert.equal(schedule.activities.find((x) => x.code === "Y")?.duration, 20);
    assert.equal(schedule.activities.find((x) => x.code === "Z")?.duration, 10);
  });

  it("skips on bad selectors or bad factor/delta combos", () => {
    const base = sched([a("X")]);
    const cases = [
      { op: "scale_durations" as const, factor: 2 }, // no selector
      { op: "scale_durations" as const, codes: ["X"], wbsCode: "P", factor: 2 }, // both selectors
      { op: "scale_durations" as const, codes: ["X"] }, // no factor/delta
      { op: "scale_durations" as const, codes: ["X"], factor: 2, delta: 1 }, // both
      { op: "scale_durations" as const, codes: ["NOPE"], factor: 2 }, // empty match
    ];
    for (const op of cases) {
      const { applied, skipped } = applyRefineOps(base, [op]);
      assert.equal(applied, 0, JSON.stringify(op));
      assert.equal(skipped.length, 1, JSON.stringify(op));
    }
  });

  it("expansion emits plain update_activity ops (audit trail)", () => {
    const { ops, skipped } = expandRefineOps(
      sched([a("B", "P", 10), a("A", "P", 10)]),
      [{ op: "scale_durations", codes: ["A", "B"], delta: 5 }]
    );
    assert.deepEqual(
      ops.map((o) => (o.op === "update_activity" ? o.code : o.op)),
      ["A", "B"] // deterministic code order
    );
    assert.equal(skipped.length, 0);
  });
});

describe("rich fields survive the repair pass", () => {
  it("duplicate-code rename keeps constraint/responsibility/description", () => {
    const rich: GenActivity = {
      ...a("X"),
      responsibility: "by_others",
      constraintType: "snet",
      constraintDate: "2026-09-01",
      description: "keep me",
    };
    const { schedule } = validateAndRepair(sched([a("X"), rich]));
    const renamed = schedule.activities.find((x) => x.code !== "X");
    assert.ok(renamed);
    assert.equal(renamed?.responsibility, "by_others");
    assert.equal(renamed?.constraintType, "snet");
    assert.equal(renamed?.description, "keep me");
  });
});

describe("schema back-compat", () => {
  it("parses a pre-extension response unchanged", () => {
    const legacy = {
      summary: "ok",
      ops: [
        { op: "add_activity", activity: a("X") },
        { op: "update_activity", code: "X", patch: { duration: 5 } },
        { op: "delete_dependency", predecessorCode: "X", successorCode: "Y" },
      ],
    };
    assert.doesNotThrow(() => RefineResponseSchema.parse(legacy));
  });

  it("parses each new op and still rejects unknown ops", () => {
    const ok = {
      summary: "ok",
      ops: [
        { op: "update_dependency", predecessorCode: "X", successorCode: "Y", patch: { lag: 5 } },
        { op: "update_wbs", code: "P", patch: { name: "New" } },
        { op: "delete_wbs", code: "P", reassignTo: "Q" },
        { op: "set_constraint", code: "X", constraintType: "snet", constraintDate: "2026-01-01" },
        { op: "set_constraint", code: "X", constraintType: null },
        { op: "set_responsibility", code: "X", responsibility: "neutral" },
        { op: "set_description", code: "X", description: "d" },
        { op: "scale_durations", wbsCode: "P", factor: 1.5 },
      ],
    };
    assert.doesNotThrow(() => RefineResponseSchema.parse(ok));
    assert.throws(() =>
      RefineResponseSchema.parse({ summary: "no", ops: [{ op: "explode" }] })
    );
    // Schema-level guards: factor bounds + date format.
    assert.throws(() =>
      RefineResponseSchema.parse({
        summary: "no",
        ops: [{ op: "scale_durations", wbsCode: "P", factor: 99 }],
      })
    );
    assert.throws(() =>
      RefineResponseSchema.parse({
        summary: "no",
        ops: [{ op: "set_constraint", code: "X", constraintType: "snet", constraintDate: "Sep 1" }],
      })
    );
  });
});

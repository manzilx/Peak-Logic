import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { buildXerActivityRows, buildXerDependencyRows } from "../xer-write-rows";
import type { XerImportPlan } from "../xer-mapping";

const act = (
  n: number,
  over: Partial<XerImportPlan["activities"][number]> = {}
): XerImportPlan["activities"][number] => ({
  xerTaskId: `t${n}`,
  code: `A${n}`,
  name: `Activity ${n}`,
  xerWbsId: "w1",
  xerCalendarId: "c1",
  activityType: "TASK",
  duration: 5,
  status: "NOT_STARTED",
  percentComplete: 0,
  plannedStart: "2025-03-03",
  plannedFinish: "2025-03-07",
  actualStart: null,
  actualFinish: null,
  constraintType: null,
  constraintDate: null,
  ...over
});

const plan = {
  project: {
    xerProjId: "1",
    name: "P",
    startDate: null,
    finishDate: null,
    dataDate: null,
    derivedDataDate: null,
    p6Finish: null
  },
  calendars: [],
  activities: [
    act(1),
    act(2, { activityType: "MILESTONE", duration: 0, xerCalendarId: "c2" }),
    act(3, {
      constraintType: "SNET",
      constraintDate: "2025-04-01",
      xerWbsId: null
    })
  ],
  dependencies: [
    { xerPredTaskId: "t1", xerSuccTaskId: "t3", type: "FS", lagDays: 0 },
    { xerPredTaskId: "t1", xerSuccTaskId: "t3", type: "SS", lagDays: 2 }
  ],
  stats: {},
  warnings: [],
  unsupported: []
} as unknown as XerImportPlan;

const calIds = new Map([
  ["c1", "db-c1"],
  ["c2", "db-c2"]
]);
const wbsIds = new Map([["w1", "db-w1"]]);

describe("buildXerActivityRows", () => {
  const rows = buildXerActivityRows(plan, "proj-1", calIds, wbsIds);

  it("carries the project id and mapped calendar/WBS ids", () => {
    assert.equal(rows.length, 3);
    for (const r of rows) assert.equal(r.projectId, "proj-1");
    assert.equal(rows[0].calendarId, "db-c1");
    assert.equal(rows[1].calendarId, "db-c2");
    assert.equal(rows[0].wbsId, "db-w1");
    assert.equal(rows[2].wbsId, null);
  });

  it("writes dates as UTC midnight and keeps constraints", () => {
    assert.ok(rows[0].plannedStart!.toISOString().endsWith("T00:00:00.000Z"));
    assert.equal(rows[0].actualStart, null);
    assert.equal(rows[2].constraintType, "SNET");
    assert.equal(rows[2].constraintDate!.toISOString(), "2025-04-01T00:00:00.000Z");
    assert.equal(rows[1].activityType, "MILESTONE");
  });

  it("never writes engine-computed fields", () => {
    for (const r of rows) {
      for (const key of [
        "earlyStart",
        "earlyFinish",
        "lateStart",
        "lateFinish",
        "totalFloat",
        "freeFloat",
        "isCritical"
      ]) {
        assert.ok(!(key in r), `row has ${key}`);
      }
    }
  });

  it("throws on an unmapped calendar", () => {
    assert.throws(
      () => buildXerActivityRows(plan, "proj-1", new Map([["c1", "db-c1"]]), wbsIds),
      /Calendar c2 for activity A2 was not created/
    );
  });
});

describe("buildXerDependencyRows", () => {
  const taskIds = new Map([
    ["t1", "db-1"],
    ["t2", "db-2"],
    ["t3", "db-3"]
  ]);

  it("emits both parallel links with DB ids", () => {
    const rows = buildXerDependencyRows(plan, taskIds);
    assert.deepEqual(rows, [
      { predecessorId: "db-1", successorId: "db-3", type: "FS", lagDays: 0 },
      { predecessorId: "db-1", successorId: "db-3", type: "SS", lagDays: 2 }
    ]);
  });

  it("throws on an unmapped task id", () => {
    assert.throws(
      () => buildXerDependencyRows(plan, new Map([["t1", "db-1"]])),
      /references an activity that was not imported/
    );
  });
});

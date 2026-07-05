/**
 * Tests for the Build Studio ⇄ pipeline type bridges — specifically
 * the Gen-wins/prev-fallback precedence with null/undefined intent
 * semantics. These are the rules that keep copilot field edits from
 * silently reverting AND untouched fields from being wiped.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import type { InstantiatedActivity } from "@schedulepro/domain";

import { fromGenSchedule, toGenSchedule } from "../gen-bridge";
import type { GeneratedSchedule } from "../pipeline";

function inst(code: string, extra: Partial<InstantiatedActivity> = {}): InstantiatedActivity {
  return {
    code,
    wbsCode: "P",
    name: code,
    duration: 10,
    activityType: "task",
    responsibility: "contractor",
    ...extra,
  };
}

function gen(activities: GeneratedSchedule["activities"]): GeneratedSchedule {
  return { wbs: [{ code: "P", name: "P", parentCode: null }], activities, dependencies: [] };
}

describe("toGenSchedule", () => {
  it("carries rich fields onto the Gen activity", () => {
    const g = toGenSchedule(
      [
        inst("X", {
          responsibility: "by_others",
          constraintType: "snet",
          constraintDate: "2026-09-01",
          description: "desc",
        }),
      ],
      [{ predecessorCode: "X", successorCode: "X2", type: "ss", lagDays: 3 }]
    );
    assert.equal(g.activities[0].responsibility, "by_others");
    assert.equal(g.activities[0].constraintType, "snet");
    assert.equal(g.activities[0].constraintDate, "2026-09-01");
    assert.equal(g.activities[0].description, "desc");
    assert.equal(g.dependencies[0].depType, "SS");
    assert.equal(g.dependencies[0].lag, 3);
  });

  it("maps LOE/summary to task for the chat round-trip", () => {
    const g = toGenSchedule([inst("X", { activityType: "loe" })], []);
    assert.equal(g.activities[0].activityType, "task");
  });
});

describe("fromGenSchedule — precedence", () => {
  const prev = [
    inst("X", {
      responsibility: "employer",
      constraintType: "snet",
      constraintDate: "2026-09-01",
      description: "original",
    }),
  ];

  it("keeps prev fields when the ops never touched them (undefined)", () => {
    const { activities } = fromGenSchedule(
      gen([{ code: "X", name: "X", wbsCode: "P", duration: 10, activityType: "task" }]),
      prev
    );
    assert.equal(activities[0].responsibility, "employer");
    assert.equal(activities[0].constraintType, "snet");
    assert.equal(activities[0].constraintDate, "2026-09-01");
    assert.equal(activities[0].description, "original");
  });

  it("takes Gen values when ops set them (Gen wins)", () => {
    const { activities } = fromGenSchedule(
      gen([
        {
          code: "X",
          name: "X",
          wbsCode: "P",
          duration: 10,
          activityType: "task",
          responsibility: "by_others",
          constraintType: "fnlt",
          constraintDate: "2027-01-15",
          description: "updated",
        },
      ]),
      prev
    );
    assert.equal(activities[0].responsibility, "by_others");
    assert.equal(activities[0].constraintType, "fnlt");
    assert.equal(activities[0].constraintDate, "2027-01-15");
    assert.equal(activities[0].description, "updated");
  });

  it("clears constraint fields on explicit null — does not fall back to prev", () => {
    const { activities } = fromGenSchedule(
      gen([
        {
          code: "X",
          name: "X",
          wbsCode: "P",
          duration: 10,
          activityType: "task",
          constraintType: null,
          constraintDate: null,
        },
      ]),
      prev
    );
    assert.equal(activities[0].constraintType, undefined);
    assert.equal(activities[0].constraintDate, undefined);
  });

  it("defaults responsibility to contractor for brand-new activities", () => {
    const { activities } = fromGenSchedule(
      gen([{ code: "NEW", name: "NEW", wbsCode: "P", duration: 5, activityType: "task" }]),
      prev
    );
    assert.equal(activities[0].responsibility, "contractor");
  });
});

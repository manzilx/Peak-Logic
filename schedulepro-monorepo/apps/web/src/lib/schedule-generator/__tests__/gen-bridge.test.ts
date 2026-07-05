/**
 * Tests for the Build Studio ⇄ pipeline type bridges — specifically
 * the Gen-wins/prev-fallback precedence with null/undefined intent
 * semantics. These are the rules that keep copilot field edits from
 * silently reverting AND untouched fields from being wiped.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import type { InstantiatedActivity } from "@schedulepro/domain";

import {
  applyInstantiatedEdits,
  fromGenSchedule,
  genSchedulesEqual,
  toGenSchedule,
} from "../gen-bridge";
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

describe("applyInstantiatedEdits — WBS preservation", () => {
  const prevSchedule: GeneratedSchedule = {
    wbs: [
      { code: "ENG", name: "Engineering", parentCode: null },
      { code: "ENG.CIV", name: "Civil Engineering", parentCode: "ENG" },
    ],
    activities: [
      { code: "E1", name: "Design", wbsCode: "ENG.CIV", duration: 20, activityType: "task" },
    ],
    dependencies: [],
  };

  it("preserves WBS names and parents through an edit round-trip", () => {
    const next = applyInstantiatedEdits(
      prevSchedule,
      [inst("E1", { wbsCode: "ENG.CIV", duration: 25 })],
      []
    );
    // toGenSchedule alone would flatten these to {name: code, parent: null}.
    const civ = next.wbs.find((w) => w.code === "ENG.CIV");
    assert.equal(civ?.name, "Civil Engineering");
    assert.equal(civ?.parentCode, "ENG");
    assert.equal(next.activities[0].duration, 25);
  });

  it("adds a flat node only for genuinely new wbsCodes", () => {
    const next = applyInstantiatedEdits(
      prevSchedule,
      [
        inst("E1", { wbsCode: "ENG.CIV" }),
        inst("S1", { wbsCode: "SWY" }),
      ],
      []
    );
    assert.equal(next.wbs.length, 3);
    const swy = next.wbs.find((w) => w.code === "SWY");
    assert.equal(swy?.name, "SWY");
    assert.equal(swy?.parentCode, null);
  });
});

describe("genSchedulesEqual — mount-echo guard", () => {
  it("is true after a Gen→Instantiated→Gen round trip of an untouched schedule", () => {
    // Mirrors the Generator Studio mount echo: pipeline schedule →
    // flowActivities normalization (responsibility default, null→undefined)
    // → editor apply → applyInstantiatedEdits. Must compare EQUAL or the
    // guard is useless and every drawer mount re-triggers CPM.
    const pipelineSchedule: GeneratedSchedule = {
      wbs: [{ code: "ENG", name: "Engineering", parentCode: null }],
      activities: [
        {
          code: "E1",
          name: "Design",
          wbsCode: "ENG",
          duration: 20,
          activityType: "task",
          // Typical pipeline output: rich fields absent or null.
          constraintType: null,
          constraintDate: null,
        },
      ],
      dependencies: [
        { predecessorCode: "E1", successorCode: "E1B", depType: "FS", lag: 0 },
      ],
    };
    // flowActivities-style normalization (what Generator Studio's memo does):
    const instActs: InstantiatedActivity[] = pipelineSchedule.activities.map((a) => ({
      code: a.code,
      wbsCode: a.wbsCode,
      name: a.name,
      duration: a.duration,
      activityType: a.activityType,
      responsibility: a.responsibility ?? "contractor",
      constraintType: a.constraintType ?? undefined,
      constraintDate: a.constraintDate ?? undefined,
      description: a.description,
    }));
    const instDeps = pipelineSchedule.dependencies.map((d) => ({
      predecessorCode: d.predecessorCode,
      successorCode: d.successorCode,
      type: d.depType.toLowerCase() as "fs",
      lagDays: d.lag,
    }));
    const roundTripped = applyInstantiatedEdits(pipelineSchedule, instActs, instDeps);
    assert.equal(genSchedulesEqual(pipelineSchedule, roundTripped), true);
  });

  it("is false when a real edit happened", () => {
    const a: GeneratedSchedule = {
      wbs: [{ code: "P", name: "P", parentCode: null }],
      activities: [
        { code: "X", name: "X", wbsCode: "P", duration: 10, activityType: "task" },
      ],
      dependencies: [],
    };
    const b: GeneratedSchedule = {
      ...a,
      activities: [{ ...a.activities[0], duration: 12 }],
    };
    assert.equal(genSchedulesEqual(a, b), false);
  });

  it("is false when a dependency's lag changed", () => {
    const a: GeneratedSchedule = {
      wbs: [{ code: "P", name: "P", parentCode: null }],
      activities: [
        { code: "X", name: "X", wbsCode: "P", duration: 10, activityType: "task" },
        { code: "Y", name: "Y", wbsCode: "P", duration: 5, activityType: "task" },
      ],
      dependencies: [{ predecessorCode: "X", successorCode: "Y", depType: "FS", lag: 0 }],
    };
    const b: GeneratedSchedule = {
      ...a,
      dependencies: [{ ...a.dependencies[0], lag: 5 }],
    };
    assert.equal(genSchedulesEqual(a, b), false);
  });
});

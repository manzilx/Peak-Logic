/**
 * Tests for the engine-only Critical Path Impact row builder. Every bar,
 * shift and status must come from the engine TIA result: shifts from
 * `activity_shifts`, duration changes from the per-pass `duration`, and
 * completed or unknown activities never produce a row.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import {
  buildCriticalPathRows,
  type CriticalPathRowsInput,
} from "../critical-path-rows";
import { toLocalIso } from "../../what-if/calendar";

const activities: CriticalPathRowsInput["activities"] = [
  { id: "50", code: "A50", name: "Done", status: "complete", actualFinish: "2026-03-01" },
  { id: "51", code: "A51", name: "Delayed", status: "in_progress" },
  { id: "52", code: "A52", name: "Successor", status: "not_started" },
];

function baseInput(): CriticalPathRowsInput {
  return {
    activities,
    baselineCriticalIds: ["51", "52"],
    impactedCriticalIds: ["51", "52"],
    baselineActivityDates: [
      { id: "50", early_start: "2026-02-23", early_finish: "2026-03-01", duration: 7 },
      { id: "51", early_start: "2026-02-10", early_finish: "2026-03-11", duration: 20 },
      { id: "52", early_start: "2026-03-12", early_finish: "2026-03-16", duration: 5 },
    ],
    impactedActivityDates: [
      { id: "50", early_start: "2026-02-23", early_finish: "2026-03-01", duration: 7 },
      { id: "51", early_start: "2026-02-10", early_finish: "2026-03-21", duration: 20 },
      { id: "52", early_start: "2026-03-22", early_finish: "2026-03-26", duration: 5 },
    ],
    activityShifts: [
      { id: "51", shift_days: 10 },
      { id: "52", shift_days: 10 },
    ],
    directlyAffectedIds: new Set(["51"]),
    baselineFinish: "2026-03-16",
    impactedFinish: "2026-03-26",
  };
}

describe("buildCriticalPathRows", () => {
  it("builds rows from engine dates and shifts, dropping completed work", () => {
    const result = buildCriticalPathRows(baseInput());
    assert.ok(result);
    assert.deepEqual(
      result.rows.map((r) => r.id),
      ["51", "52"]
    );
    for (const r of result.rows) {
      assert.equal(r.shiftDays, 10);
      assert.equal(r.status, "shifted");
    }
    const r51 = result.rows.find((r) => r.id === "51")!;
    assert.equal(r51.isDirectlyAffected, true);
    assert.equal(toLocalIso(new Date(r51.baseline!.startMs)), "2026-02-10");
    assert.equal(toLocalIso(new Date(r51.scenario!.startMs)), "2026-02-10");
    assert.equal(result.rows.find((r) => r.id === "52")!.isDirectlyAffected, false);
  });

  it("treats a duration extension with no shift entry as shifted", () => {
    const input = baseInput();
    input.impactedActivityDates = input.impactedActivityDates.map((d) =>
      d.id === "51" ? { ...d, duration: 30 } : d
    );
    input.activityShifts = [];
    const result = buildCriticalPathRows(input);
    assert.ok(result);
    const r51 = result.rows.find((r) => r.id === "51")!;
    assert.equal(r51.shiftDays, 0);
    assert.equal(r51.durationDelta, 10);
    assert.equal(r51.status, "shifted");
  });

  it("marks a newly critical row even when it also shifted", () => {
    const input = baseInput();
    input.baselineCriticalIds = ["51"];
    input.impactedCriticalIds = ["51", "52"];
    const result = buildCriticalPathRows(input);
    assert.ok(result);
    const r52 = result.rows.find((r) => r.id === "52")!;
    assert.equal(r52.shiftDays, 10);
    assert.equal(r52.status, "newly-critical");
  });

  it("marks a row that left the critical path as no-longer-critical", () => {
    const input = baseInput();
    input.baselineCriticalIds = ["51", "52"];
    input.impactedCriticalIds = ["52"];
    const result = buildCriticalPathRows(input);
    assert.ok(result);
    assert.equal(result.rows.find((r) => r.id === "51")!.status, "no-longer-critical");
  });

  it("marks directly affected rows with unchanged dates as affected", () => {
    const input = baseInput();
    input.impactedActivityDates = input.baselineActivityDates;
    input.activityShifts = [];
    input.directlyAffectedIds = new Set(["51"]);
    const result = buildCriticalPathRows(input);
    assert.ok(result);
    assert.equal(result.rows.find((r) => r.id === "51")!.status, "affected");
    assert.equal(result.rows.find((r) => r.id === "52")!.status, "unchanged");
  });

  it("orders rows by start regardless of critical id order", () => {
    const input = baseInput();
    input.baselineCriticalIds = ["52", "51"];
    input.impactedCriticalIds = ["52", "51"];
    const result = buildCriticalPathRows(input);
    assert.ok(result);
    assert.deepEqual(
      result.rows.map((r) => r.id),
      ["51", "52"]
    );
  });

  it("computes timeline bounds from rows and finish markers", () => {
    const result = buildCriticalPathRows(baseInput());
    assert.ok(result);
    assert.equal(result.minMs, new Date(2026, 1, 10).getTime());
    assert.equal(result.maxMs, new Date(2026, 2, 26).getTime());

    const input = baseInput();
    input.impactedFinish = "2026-04-05";
    const later = buildCriticalPathRows(input);
    assert.ok(later);
    assert.equal(later.maxMs, new Date(2026, 3, 5).getTime());
  });

  it("returns null when both critical sets are empty", () => {
    const input = baseInput();
    input.baselineCriticalIds = [];
    input.impactedCriticalIds = [];
    assert.equal(buildCriticalPathRows(input), null);
  });

  it("skips critical ids that are absent from activities", () => {
    const input = baseInput();
    input.baselineCriticalIds = ["51", "52", "99"];
    input.impactedCriticalIds = ["51", "52", "99"];
    input.baselineActivityDates = [
      ...input.baselineActivityDates,
      { id: "99", early_start: "2026-03-01", early_finish: "2026-03-05", duration: 4 },
    ];
    const result = buildCriticalPathRows(input);
    assert.ok(result);
    assert.deepEqual(
      result.rows.map((r) => r.id),
      ["51", "52"]
    );
  });
});

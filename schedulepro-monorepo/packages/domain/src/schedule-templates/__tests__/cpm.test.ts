/**
 * Smoke tests for the in-browser CPM helper used by the
 * Build-from-Scratch wizard's edit step. Validates:
 *  - simple FS chain produces the expected ES/EF/LS/LF
 *  - critical path detection works
 *  - cycles are detected and don't infinite-loop
 *  - free float is correct on a fork-join shape
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { computeCpm } from "../cpm";

describe("computeCpm — linear FS chain", () => {
  const result = computeCpm(
    [
      { code: "A", duration: 5 },
      { code: "B", duration: 3 },
      { code: "C", duration: 2 },
    ],
    [
      { predecessorCode: "A", successorCode: "B", type: "fs", lagDays: 0 },
      { predecessorCode: "B", successorCode: "C", type: "fs", lagDays: 0 },
    ]
  );

  it("computes the expected forward pass", () => {
    assert.equal(result.activities.get("A")?.earlyStart, 0);
    assert.equal(result.activities.get("A")?.earlyFinish, 5);
    assert.equal(result.activities.get("B")?.earlyStart, 5);
    assert.equal(result.activities.get("B")?.earlyFinish, 8);
    assert.equal(result.activities.get("C")?.earlyStart, 8);
    assert.equal(result.activities.get("C")?.earlyFinish, 10);
  });

  it("flags the entire chain as critical", () => {
    assert.ok(result.activities.get("A")?.isCritical);
    assert.ok(result.activities.get("B")?.isCritical);
    assert.ok(result.activities.get("C")?.isCritical);
  });

  it("project finish is 10 working days", () => {
    assert.equal(result.projectFinish, 10);
  });

  it("total float is 0 across the critical path", () => {
    for (const code of ["A", "B", "C"]) {
      assert.equal(result.activities.get(code)?.totalFloat, 0);
    }
  });
});

describe("computeCpm — fork/join with float", () => {
  // A → B (long, 10d)
  // A → C (short, 3d)
  // B → D, C → D
  // C should have float = 7d (B is the longer leg)
  const result = computeCpm(
    [
      { code: "A", duration: 2 },
      { code: "B", duration: 10 },
      { code: "C", duration: 3 },
      { code: "D", duration: 1 },
    ],
    [
      { predecessorCode: "A", successorCode: "B", type: "fs", lagDays: 0 },
      { predecessorCode: "A", successorCode: "C", type: "fs", lagDays: 0 },
      { predecessorCode: "B", successorCode: "D", type: "fs", lagDays: 0 },
      { predecessorCode: "C", successorCode: "D", type: "fs", lagDays: 0 },
    ]
  );

  it("project finish is 13 days", () => {
    assert.equal(result.projectFinish, 13);
  });

  it("B is critical, C has 7d total float", () => {
    assert.equal(result.activities.get("B")?.totalFloat, 0);
    assert.equal(result.activities.get("C")?.totalFloat, 7);
    assert.ok(result.activities.get("B")?.isCritical);
    assert.ok(!result.activities.get("C")?.isCritical);
  });

  it("C has 7d free float (next activity D won't slip)", () => {
    assert.equal(result.activities.get("C")?.freeFloat, 7);
  });
});

describe("computeCpm — cycles", () => {
  const result = computeCpm(
    [
      { code: "X", duration: 1 },
      { code: "Y", duration: 1 },
    ],
    [
      { predecessorCode: "X", successorCode: "Y", type: "fs", lagDays: 0 },
      { predecessorCode: "Y", successorCode: "X", type: "fs", lagDays: 0 },
    ]
  );

  it("flags the graph as cyclic without looping forever", () => {
    assert.equal(result.cyclic, true);
    assert.equal(result.activities.size, 0);
  });
});

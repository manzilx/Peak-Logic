/**
 * Tests for the interactive dependency-edit guards. These protect
 * drag-to-link and inspector add-predecessor/successor from creating
 * cycles or duplicates — rejection with a readable reason, never a
 * silent repair.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import {
  computeOpenEnds,
  wouldCreateCycle,
  validateNewDependency,
  type DepPair,
} from "../graph-mutations";

const dep = (predecessorCode: string, successorCode: string): DepPair => ({
  predecessorCode,
  successorCode,
});

describe("wouldCreateCycle", () => {
  it("detects a direct cycle (B→A when A→B exists)", () => {
    assert.equal(wouldCreateCycle([dep("A", "B")], dep("B", "A")), true);
  });

  it("detects a transitive cycle (D→A over A→B→C→D)", () => {
    const deps = [dep("A", "B"), dep("B", "C"), dep("C", "D")];
    assert.equal(wouldCreateCycle(deps, dep("D", "A")), true);
  });

  it("always rejects self-loops", () => {
    assert.equal(wouldCreateCycle([], dep("A", "A")), true);
  });

  it("accepts a forward link on a diamond graph", () => {
    // A→B, A→C, B→D, C→D — adding A→D closes the diamond, no cycle.
    const deps = [dep("A", "B"), dep("A", "C"), dep("B", "D"), dep("C", "D")];
    assert.equal(wouldCreateCycle(deps, dep("A", "D")), false);
  });

  it("accepts a cross-link between parallel chains", () => {
    const deps = [dep("A", "B"), dep("X", "Y")];
    assert.equal(wouldCreateCycle(deps, dep("B", "X")), false);
  });

  it("accepts anything on an empty graph (except self-loops)", () => {
    assert.equal(wouldCreateCycle([], dep("A", "B")), false);
  });
});

describe("validateNewDependency", () => {
  const deps = [dep("A", "B"), dep("B", "C")];

  it("returns null for a valid new link", () => {
    assert.equal(validateNewDependency(deps, "A", "C"), null);
  });

  it("rejects self-dependency with a readable message", () => {
    const err = validateNewDependency(deps, "A", "A");
    assert.ok(err && /itself/.test(err));
  });

  it("rejects duplicates", () => {
    const err = validateNewDependency(deps, "A", "B");
    assert.ok(err && /already exists/.test(err));
  });

  it("rejects cycle-creating links naming both endpoints", () => {
    const err = validateNewDependency(deps, "C", "A");
    assert.ok(err && err.includes("C") && err.includes("A") && /circular/.test(err));
  });
});

describe("computeOpenEnds", () => {
  it("splits activities into no-predecessor and no-successor lists", () => {
    const deps = [
      { predecessorCode: "A", successorCode: "B" },
      { predecessorCode: "B", successorCode: "C" },
    ];
    const result = computeOpenEnds(deps, ["A", "B", "C", "D"]);
    assert.deepEqual(result.noPredecessor, ["A", "D"]);
    assert.deepEqual(result.noSuccessor, ["C", "D"]);
  });

  it("returns empty lists for a fully wired ring-free chain queried with its own codes", () => {
    const deps = [
      { predecessorCode: "A", successorCode: "B" },
      { predecessorCode: "B", successorCode: "A" },
    ];
    const result = computeOpenEnds(deps, ["A", "B"]);
    assert.deepEqual(result.noPredecessor, []);
    assert.deepEqual(result.noSuccessor, []);
  });

  it("handles an empty graph — everything is open both ways", () => {
    const result = computeOpenEnds([], ["X"]);
    assert.deepEqual(result.noPredecessor, ["X"]);
    assert.deepEqual(result.noSuccessor, ["X"]);
  });
});

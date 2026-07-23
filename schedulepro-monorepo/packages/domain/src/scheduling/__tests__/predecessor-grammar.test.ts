/**
 * Coverage for the predecessor token grammar shared by the web Activity
 * Editor and the worker's XLSX import/export. Validates:
 *  - parsePredecessorText handles bare codes, type suffixes, and lag
 *  - invalid type suffixes and malformed tokens are reported, not guessed
 *  - unknown-code detection is opt-in via knownCodes (forward refs legal)
 *  - formatPredecessorText mirrors the parser's token shape exactly
 *  - format → parse round-trips to the same refs
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import {
  parsePredecessorText,
  formatPredecessorText,
  type PredecessorRef,
} from "../predecessor-grammar";

describe("parsePredecessorText", () => {
  it("parses a bare code as FS+0", () => {
    const { deps, invalidTokens } = parsePredecessorText("SUC", "ENG-01");
    assert.deepEqual(invalidTokens, []);
    assert.deepEqual(deps, [
      { predecessorCode: "ENG-01", successorCode: "SUC", type: "fs", lagDays: 0 },
    ]);
  });

  it("parses a bare code with a positive lag as FS+5", () => {
    const { deps, invalidTokens } = parsePredecessorText("SUC", "ENG-01+5");
    assert.deepEqual(invalidTokens, []);
    assert.deepEqual(deps, [
      { predecessorCode: "ENG-01", successorCode: "SUC", type: "fs", lagDays: 5 },
    ]);
  });

  it("parses a SS type suffix with no lag as SS+0", () => {
    const { deps, invalidTokens } = parsePredecessorText("SUC", "ENG-01(SS)");
    assert.deepEqual(invalidTokens, []);
    assert.deepEqual(deps, [
      { predecessorCode: "ENG-01", successorCode: "SUC", type: "ss", lagDays: 0 },
    ]);
  });

  it("parses a FF type suffix with a positive lag", () => {
    const { deps, invalidTokens } = parsePredecessorText("SUC", "ENG-01(FF)+3");
    assert.deepEqual(invalidTokens, []);
    assert.deepEqual(deps, [
      { predecessorCode: "ENG-01", successorCode: "SUC", type: "ff", lagDays: 3 },
    ]);
  });

  it("parses a SF type suffix with a negative lag", () => {
    const { deps, invalidTokens } = parsePredecessorText("SUC", "ENG-01(SF)-2");
    assert.deepEqual(invalidTokens, []);
    assert.deepEqual(deps, [
      { predecessorCode: "ENG-01", successorCode: "SUC", type: "sf", lagDays: -2 },
    ]);
  });

  it("rejects a type suffix outside FS/SS/FF/SF (the deliberate tightening)", () => {
    const { deps, invalidTokens } = parsePredecessorText("SUC", "ENG-01(XY)");
    assert.deepEqual(deps, []);
    assert.deepEqual(invalidTokens, ["ENG-01(XY)"]);
  });

  it("rejects a malformed token", () => {
    const { deps, invalidTokens } = parsePredecessorText("SUC", "!!");
    assert.deepEqual(deps, []);
    assert.deepEqual(invalidTokens, ["!!"]);
  });

  it("rejects an unknown code when knownCodes is supplied", () => {
    const { deps, invalidTokens } = parsePredecessorText(
      "SUC",
      "GHOST-01",
      new Set(["ENG-01"])
    );
    assert.deepEqual(deps, []);
    assert.deepEqual(invalidTokens, ["GHOST-01"]);
  });

  it("accepts an unknown code when knownCodes is omitted (forward refs are legal)", () => {
    const { deps, invalidTokens } = parsePredecessorText("SUC", "GHOST-01");
    assert.deepEqual(invalidTokens, []);
    assert.deepEqual(deps, [
      { predecessorCode: "GHOST-01", successorCode: "SUC", type: "fs", lagDays: 0 },
    ]);
  });

  it("returns empty deps and invalidTokens for empty/whitespace text", () => {
    assert.deepEqual(parsePredecessorText("SUC", ""), { deps: [], invalidTokens: [] });
    assert.deepEqual(parsePredecessorText("SUC", "   "), { deps: [], invalidTokens: [] });
  });

  it("silently skips blank tokens without counting them invalid", () => {
    const { deps, invalidTokens } = parsePredecessorText("SUC", ", ,");
    assert.deepEqual(deps, []);
    assert.deepEqual(invalidTokens, []);
  });

  it("parses a multi-token list", () => {
    const { deps, invalidTokens } = parsePredecessorText("SUC", "A, B(SS)+2");
    assert.deepEqual(invalidTokens, []);
    assert.deepEqual(deps, [
      { predecessorCode: "A", successorCode: "SUC", type: "fs", lagDays: 0 },
      { predecessorCode: "B", successorCode: "SUC", type: "ss", lagDays: 2 },
    ]);
  });
});

describe("formatPredecessorText", () => {
  it("formats FS+0 as a bare code (no parens, no lag)", () => {
    const deps: PredecessorRef[] = [
      { predecessorCode: "ENG-01", successorCode: "SUC", type: "fs", lagDays: 0 },
    ];
    assert.equal(formatPredecessorText("SUC", deps), "ENG-01");
  });

  it("formats SS+0 with parens and no lag", () => {
    const deps: PredecessorRef[] = [
      { predecessorCode: "ENG-01", successorCode: "SUC", type: "ss", lagDays: 0 },
    ];
    assert.equal(formatPredecessorText("SUC", deps), "ENG-01(SS)");
  });

  it("formats FF+3 with parens and a positive lag", () => {
    const deps: PredecessorRef[] = [
      { predecessorCode: "ENG-01", successorCode: "SUC", type: "ff", lagDays: 3 },
    ];
    assert.equal(formatPredecessorText("SUC", deps), "ENG-01(FF)+3");
  });

  it("formats a negative lag without a plus sign", () => {
    const deps: PredecessorRef[] = [
      { predecessorCode: "ENG-01", successorCode: "SUC", type: "sf", lagDays: -2 },
    ];
    assert.equal(formatPredecessorText("SUC", deps), "ENG-01(SF)-2");
  });

  it("filters deps by successorCode", () => {
    const deps: PredecessorRef[] = [
      { predecessorCode: "A", successorCode: "SUC", type: "fs", lagDays: 0 },
      { predecessorCode: "B", successorCode: "OTHER", type: "fs", lagDays: 0 },
    ];
    assert.equal(formatPredecessorText("SUC", deps), "A");
  });

  it("joins multiple tokens with ', '", () => {
    const deps: PredecessorRef[] = [
      { predecessorCode: "A", successorCode: "SUC", type: "fs", lagDays: 0 },
      { predecessorCode: "B", successorCode: "SUC", type: "ss", lagDays: 2 },
    ];
    assert.equal(formatPredecessorText("SUC", deps), "A, B(SS)+2");
  });

  it("returns an empty string for empty deps", () => {
    assert.equal(formatPredecessorText("SUC", []), "");
  });
});

describe("format → parse round-trips to the same refs", () => {
  const table: PredecessorRef[] = [
    { predecessorCode: "A", successorCode: "SUC", type: "fs", lagDays: 0 },
    { predecessorCode: "B", successorCode: "SUC", type: "ss", lagDays: 5 },
    { predecessorCode: "C", successorCode: "SUC", type: "ff", lagDays: 3 },
    { predecessorCode: "D", successorCode: "SUC", type: "sf", lagDays: -2 },
  ];

  it("reproduces the same refs after formatting and re-parsing", () => {
    const text = formatPredecessorText("SUC", table);
    const { deps, invalidTokens } = parsePredecessorText("SUC", text);
    assert.deepEqual(invalidTokens, []);
    assert.deepEqual(deps, table);
  });
});

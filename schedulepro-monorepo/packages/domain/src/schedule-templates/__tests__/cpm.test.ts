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

describe("computeCpm — free float with SS + lag", () => {
  // A feeds B via SS+5 (B can't start until 5 days after A starts).
  // B is also driven FS by M (dur 10), so B.ES = 10, not 5. A can
  // therefore slip up to 5 days before its SS edge would push B.
  // Correct free float on A = 5. (The old FS-only formula reported 8.)
  const result = computeCpm(
    [
      { code: "A", duration: 2 },
      { code: "M", duration: 10 },
      { code: "B", duration: 3 },
      { code: "END", duration: 0 },
    ],
    [
      { predecessorCode: "A", successorCode: "B", type: "ss", lagDays: 5 },
      { predecessorCode: "M", successorCode: "B", type: "fs", lagDays: 0 },
      { predecessorCode: "B", successorCode: "END", type: "fs", lagDays: 0 },
    ]
  );

  it("B is driven by the longer FS predecessor (ES = 10)", () => {
    assert.equal(result.activities.get("B")?.earlyStart, 10);
  });

  it("A's free float accounts for the SS lag (= 5, not the FS-only 8)", () => {
    assert.equal(result.activities.get("A")?.freeFloat, 5);
  });
});

describe("computeCpm — free float with FF + lag", () => {
  // A feeds B via FF+2 (B must finish at least 2 days after A finishes).
  // B is independently driven to finish at 10 by its own FS chain, so A
  // (EF = 4) can slip up to 4 days before pushing B's finish.
  // Correct free float on A = 4. (The old FS-only formula reported 0.)
  const result = computeCpm(
    [
      { code: "S", duration: 0 },
      { code: "A", duration: 4 },
      { code: "B", duration: 10 },
    ],
    [
      { predecessorCode: "S", successorCode: "A", type: "fs", lagDays: 0 },
      { predecessorCode: "S", successorCode: "B", type: "fs", lagDays: 0 },
      { predecessorCode: "A", successorCode: "B", type: "ff", lagDays: 2 },
    ]
  );

  it("B finishes at 10 from its own FS chain", () => {
    assert.equal(result.activities.get("B")?.earlyFinish, 10);
  });

  it("A's free float accounts for the FF lag (= 4, not the FS-only 0)", () => {
    assert.equal(result.activities.get("A")?.freeFloat, 4);
  });
});

// ── Constraint handling ────────────────────────────────────
//
// The preview engine applies hard constraints as anchors (see the
// header doc in cpm.ts). These characterization tests lock in the
// current, intended behaviour for each constraint type so a future
// refactor can't silently change schedule math. Day offsets use the
// exclusive-end convention (EF = ES + duration), constraintDay is a
// working-day offset from project start (day 0).

describe("computeCpm — MSO (Must Start On) pins the start", () => {
  const result = computeCpm(
    [{ code: "A", duration: 5, constraintType: "mso", constraintDay: 3 }],
    []
  );
  it("starts exactly on the constraint day with zero float", () => {
    const a = result.activities.get("A");
    assert.equal(a?.earlyStart, 3);
    assert.equal(a?.earlyFinish, 8);
    assert.equal(a?.lateStart, 3);
    assert.equal(a?.lateFinish, 8);
    assert.equal(a?.totalFloat, 0);
    assert.ok(a?.isCritical);
  });
});

describe("computeCpm — MFO (Must Finish On) pins the finish", () => {
  const result = computeCpm(
    [{ code: "A", duration: 4, constraintType: "mfo", constraintDay: 10 }],
    []
  );
  it("finishes exactly on the constraint day", () => {
    const a = result.activities.get("A");
    assert.equal(a?.earlyStart, 6); // 10 - duration
    assert.equal(a?.earlyFinish, 10);
    assert.equal(a?.totalFloat, 0);
  });
});

describe("computeCpm — SNET (Start Not Earlier Than) is a floor", () => {
  // B is driven FS by A (finishes day 2) but SNET pushes it to day 10.
  const pushed = computeCpm(
    [
      { code: "A", duration: 2 },
      { code: "B", duration: 3, constraintType: "snet", constraintDay: 10 },
    ],
    [{ predecessorCode: "A", successorCode: "B", type: "fs", lagDays: 0 }]
  );
  it("delays the start to the constraint when later than logic", () => {
    assert.equal(pushed.activities.get("B")?.earlyStart, 10);
    assert.equal(pushed.activities.get("B")?.earlyFinish, 13);
  });

  // When the predecessor already forces a later start, SNET is inert —
  // it is a floor, never a pin that pulls the activity earlier.
  const inert = computeCpm(
    [
      { code: "A", duration: 12 },
      { code: "B", duration: 3, constraintType: "snet", constraintDay: 5 },
    ],
    [{ predecessorCode: "A", successorCode: "B", type: "fs", lagDays: 0 }]
  );
  it("does not pull the start earlier than predecessor logic", () => {
    assert.equal(inert.activities.get("B")?.earlyStart, 12);
  });
});

describe("computeCpm — FNET (Finish Not Earlier Than) is a finish floor", () => {
  const result = computeCpm(
    [{ code: "A", duration: 3, constraintType: "fnet", constraintDay: 8 }],
    []
  );
  it("pushes the start so the finish reaches the constraint", () => {
    assert.equal(result.activities.get("A")?.earlyStart, 5); // 8 - duration
    assert.equal(result.activities.get("A")?.earlyFinish, 8);
  });
});

describe("computeCpm — FNLT (Finish Not Later Than) can drive negative float", () => {
  // A → B (FS). B is forced to start at day 4 (after A) but must finish
  // no later than day 7 while needing 6 days — it cannot, so it carries
  // negative float and is critical. The deficit propagates back to A.
  const result = computeCpm(
    [
      { code: "A", duration: 4 },
      { code: "B", duration: 6, constraintType: "fnlt", constraintDay: 7 },
    ],
    [{ predecessorCode: "A", successorCode: "B", type: "fs", lagDays: 0 }]
  );
  it("reports negative total float and flags criticality", () => {
    const b = result.activities.get("B");
    assert.equal(b?.earlyFinish, 10); // logic-driven early finish
    assert.equal(b?.lateFinish, 7); // capped by FNLT
    assert.equal(b?.totalFloat, -3);
    assert.ok(b?.isCritical);
    assert.equal(result.activities.get("A")?.totalFloat, -3); // propagates
  });
});

describe("computeCpm — SNLT (Start Not Later Than) caps the late start", () => {
  // A has float (parallel long activity C sets a 20-day project), but
  // SNLT caps its late start at day 3, trimming its total float.
  const result = computeCpm(
    [
      { code: "A", duration: 2, constraintType: "snlt", constraintDay: 3 },
      { code: "B", duration: 2 },
      { code: "C", duration: 20 },
    ],
    [{ predecessorCode: "A", successorCode: "B", type: "fs", lagDays: 0 }]
  );
  it("bounds the late start to the constraint day", () => {
    const a = result.activities.get("A");
    assert.equal(a?.lateStart, 3);
    assert.equal(a?.lateFinish, 5);
    assert.equal(a?.totalFloat, 3); // would be 18 without the SNLT cap
  });
});

describe("computeCpm — ALAP is not yet implemented (documents the gap)", () => {
  // KNOWN GAP: the "alap" constraint type is declared in CpmActivityInput
  // but has no case in either pass, so it currently schedules identically
  // to ASAP. This test pins that behaviour deliberately — if ALAP is
  // implemented later (ES = LS), this assertion must be updated as a
  // visible, intentional change rather than slipping through unnoticed.
  const alap = computeCpm(
    [
      { code: "A", duration: 3 },
      { code: "B", duration: 4, constraintType: "alap", constraintDay: 1 },
    ],
    [{ predecessorCode: "A", successorCode: "B", type: "fs", lagDays: 0 }]
  );
  const asap = computeCpm(
    [
      { code: "A", duration: 3 },
      { code: "B", duration: 4 },
    ],
    [{ predecessorCode: "A", successorCode: "B", type: "fs", lagDays: 0 }]
  );
  it("currently behaves like ASAP (no-op)", () => {
    assert.equal(
      alap.activities.get("B")?.earlyStart,
      asap.activities.get("B")?.earlyStart
    );
    assert.equal(alap.activities.get("B")?.earlyStart, 3);
  });
});

describe("computeCpm — SS-only successor cannot lift LF above projectFinish", () => {
  // A(20d) --SS,lag0--> B(2d). B's SS edge only constrains A's start, so
  // A drives the project finish (day 20) while B finishes early (day 2)
  // and has slack. The old backward pass seeded `lf = +Infinity` for any
  // activity with successors, so A's late finish came from the SS
  // candidate alone: LF = B.LS - 0 + 20 = 18 + 20 = 38, giving a bogus
  // total float of 18 and no critical path at all. LF must never exceed
  // projectFinish, so A's late finish has to be capped at 20.
  const result = computeCpm(
    [
      { code: "A", duration: 20 },
      { code: "B", duration: 2 },
    ],
    [{ predecessorCode: "A", successorCode: "B", type: "ss", lagDays: 0 }]
  );

  it("project finish is 20 working days", () => {
    assert.equal(result.projectFinish, 20);
  });

  it("A's late finish is capped at projectFinish, making it critical", () => {
    const a = result.activities.get("A");
    assert.equal(a?.lateFinish, 20);
    assert.equal(a?.lateStart, 0);
    assert.equal(a?.totalFloat, 0);
    assert.ok(a?.isCritical);
  });

  it("B carries the slack instead (LF 20, LS 18, total float 18)", () => {
    const b = result.activities.get("B");
    assert.equal(b?.lateFinish, 20);
    assert.equal(b?.lateStart, 18);
    assert.equal(b?.totalFloat, 18);
  });

  it("A's free float is 0 (its SS successor starts at the same day)", () => {
    assert.equal(result.activities.get("A")?.freeFloat, 0);
  });
});

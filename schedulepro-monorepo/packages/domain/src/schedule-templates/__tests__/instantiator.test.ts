/**
 * Focused unit tests for `instantiateTemplate`.
 *
 * The existing templates.test.ts exercises the two real templates at an
 * integration level (counts, referential integrity, mermaid render). These
 * tests instead pin the instantiator's core *logic* on a small synthetic
 * template, which the integration tests don't isolate:
 *
 *   - default FS+0 intra-package chaining in declaration order
 *   - internalDependencies overriding the default chain
 *   - shorthand (package-relative) dependency codes getting prefixed
 *   - cross-package full codes passing through, with type/lag defaults
 *   - exact constraint-date resolution (offset → calendar date), incl.
 *     month rollover
 *   - activity-type / responsibility defaults
 *
 * It also documents a known absolutization footgun (hyphenated localCodes)
 * so the limitation is visible and a future fix is a deliberate change.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { instantiateTemplate } from "../instantiator";
import type { InstantiatedDependency } from "../instantiator";
import type { ScheduleTemplate } from "../types";
import { GENERIC_EPC, HYDRO_EPC } from "../index";
import { computeCpmFromInstantiated } from "../cpm";
import { assessScheduleQuality } from "../../schedule-quality";

const START = "2026-01-01";

const TEMPLATE: ScheduleTemplate = {
  id: "test",
  name: "Test",
  tagline: "t",
  description: "d",
  typicalDurationDays: 10,
  packages: [
    {
      code: "ENG",
      name: "Engineering",
      // No internalDependencies → default FS+0 chain in order.
      activities: [
        { localCode: "01", name: "Basic", duration: 5 },
        { localCode: "02", name: "Detailed", duration: 3 },
        { localCode: "03", name: "Issued", duration: 2 },
      ],
    },
    {
      code: "PRO",
      name: "Procurement",
      activities: [
        { localCode: "01", name: "RFQ", duration: 4 },
        { localCode: "02", name: "PO", duration: 6 },
      ],
      // Overrides the default chain; uses package-relative shorthand.
      internalDependencies: [
        { predecessor: "01", successor: "02", type: "ss", lagDays: 2 },
      ],
    },
    {
      code: "MS",
      name: "Milestones",
      activities: [
        {
          localCode: "001",
          name: "NTP",
          duration: 0,
          activityType: "milestone",
          responsibility: "employer",
          constraintType: "mso",
          constraintOffsetDays: 10,
        },
        {
          localCode: "002",
          name: "Handover",
          duration: 0,
          activityType: "milestone",
          constraintType: "fnlt",
          constraintOffsetDays: 40, // rolls into February
        },
        { localCode: "003", name: "Unconstrained", duration: 0 },
      ],
    },
  ],
  crossPackageDependencies: [
    { predecessor: "ENG-03", successor: "PRO-01" }, // full codes
  ],
  projectFinishCode: "MS-002",
};

const result = instantiateTemplate(TEMPLATE, { startDate: START });

function dep(
  deps: InstantiatedDependency[],
  pred: string,
  succ: string
): InstantiatedDependency | undefined {
  return deps.find(
    (d) => d.predecessorCode === pred && d.successorCode === succ
  );
}

describe("instantiateTemplate — activity codes & defaults", () => {
  it("codes are <package>-<localCode>", () => {
    const codes = new Set(result.activities.map((a) => a.code));
    assert.ok(codes.has("ENG-01"));
    assert.ok(codes.has("PRO-02"));
    assert.ok(codes.has("MS-001"));
  });

  it("activityType and responsibility default sensibly", () => {
    const eng01 = result.activities.find((a) => a.code === "ENG-01")!;
    assert.equal(eng01.activityType, "task"); // unset → task
    assert.equal(eng01.responsibility, "contractor"); // unset → contractor
    const ntp = result.activities.find((a) => a.code === "MS-001")!;
    assert.equal(ntp.activityType, "milestone");
    assert.equal(ntp.responsibility, "employer");
  });
});

describe("instantiateTemplate — intra-package chaining", () => {
  it("chains activities FS+0 in order when no override is given", () => {
    const d1 = dep(result.dependencies, "ENG-01", "ENG-02");
    const d2 = dep(result.dependencies, "ENG-02", "ENG-03");
    assert.ok(d1 && d1.type === "fs" && d1.lagDays === 0);
    assert.ok(d2 && d2.type === "fs" && d2.lagDays === 0);
  });

  it("uses internalDependencies (and skips the default chain) when given", () => {
    // The override is honoured, prefixed from shorthand to PRO-01 -> PRO-02.
    const ss = dep(result.dependencies, "PRO-01", "PRO-02");
    assert.ok(ss, "expected the overriding SS link");
    assert.equal(ss!.type, "ss");
    assert.equal(ss!.lagDays, 2);
    // Exactly one PRO-internal link (the override) — no extra FS+0 chain.
    const proLinks = result.dependencies.filter(
      (d) =>
        d.predecessorCode.startsWith("PRO-") &&
        d.successorCode.startsWith("PRO-")
    );
    assert.equal(proLinks.length, 1);
  });
});

describe("instantiateTemplate — cross-package dependencies", () => {
  it("passes full codes through and applies type/lag defaults", () => {
    const x = dep(result.dependencies, "ENG-03", "PRO-01");
    assert.ok(x, "expected cross-package link");
    assert.equal(x!.type, "fs"); // default
    assert.equal(x!.lagDays, 0); // default
  });
});

describe("instantiateTemplate — constraint dates", () => {
  it("resolves offset days to an exact calendar date", () => {
    const ntp = result.activities.find((a) => a.code === "MS-001")!;
    assert.equal(ntp.constraintType, "mso");
    assert.equal(ntp.constraintDate, "2026-01-11"); // 2026-01-01 + 10
  });

  it("handles month rollover in the offset", () => {
    const handover = result.activities.find((a) => a.code === "MS-002")!;
    assert.equal(handover.constraintDate, "2026-02-10"); // 2026-01-01 + 40
  });

  it("leaves constraintDate undefined when there is no constraint", () => {
    const free = result.activities.find((a) => a.code === "MS-003")!;
    assert.equal(free.constraintType, undefined);
    assert.equal(free.constraintDate, undefined);
  });
});

describe("instantiateTemplate — known absolutization footgun", () => {
  // KNOWN LIMITATION: dependency absolutization treats any code containing
  // "-" as already package-qualified. A package-relative localCode that
  // itself contains a hyphen, referenced via shorthand in an
  // internalDependency, is therefore NOT prefixed — producing a dangling
  // reference. Real templates avoid this by keeping localCodes hyphen-free
  // (and the type docs now say so). This pins the current behaviour so a
  // future fix to the heuristic is a deliberate, visible change.
  const HYPHEN_TEMPLATE: ScheduleTemplate = {
    ...TEMPLATE,
    packages: [
      {
        code: "X",
        name: "Hyphenated",
        activities: [
          { localCode: "ENG-01", name: "a", duration: 1 },
          { localCode: "ENG-02", name: "b", duration: 1 },
        ],
        internalDependencies: [
          { predecessor: "ENG-01", successor: "ENG-02" },
        ],
      },
    ],
    crossPackageDependencies: [],
    projectFinishCode: "X-ENG-02",
  };

  it("does NOT prefix a hyphenated shorthand code (dangling ref)", () => {
    const r = instantiateTemplate(HYPHEN_TEMPLATE, { startDate: START });
    // Activity codes ARE correctly prefixed: "X-ENG-01".
    assert.ok(r.activities.some((a) => a.code === "X-ENG-01"));
    // But the shorthand dependency is left unprefixed — it points at
    // "ENG-01", which no activity is coded as.
    const link = r.dependencies[0];
    assert.equal(link.predecessorCode, "ENG-01"); // NOT "X-ENG-01"
    assert.ok(!r.activities.some((a) => a.code === link.predecessorCode));
  });
});

// ── Duplicate dependency dedup ──────────────────────────────────────
//
// generic-epc and hydro-epc both auto-chain their "MS" (contract
// milestones) and "INT" (handover) packages FS+0 via the default
// intra-package chain, AND separately restate some of those exact
// same (pred, succ) pairs in `crossPackageDependencies` (carrying a
// tooltip description the auto-chain can't express). Before the dedup
// fix this produced literal duplicate dependency rows. The explicit
// declaration must win — and the two lists must be compared on their
// FINAL absolutized codes, not raw template shorthand.

describe("instantiateTemplate — duplicate dependency dedup (real templates)", () => {
  const generic = instantiateTemplate(GENERIC_EPC, { startDate: START });
  const hydro = instantiateTemplate(HYDRO_EPC, { startDate: START });

  function pairKeys(deps: InstantiatedDependency[]): string[] {
    return deps.map((d) => `${d.predecessorCode}->${d.successorCode}`);
  }

  it("generic-epc: zero duplicate (predecessor, successor) pairs", () => {
    const keys = pairKeys(generic.dependencies);
    assert.equal(new Set(keys).size, generic.dependencies.length);
  });

  it("hydro-epc: zero duplicate (predecessor, successor) pairs", () => {
    const keys = pairKeys(hydro.dependencies);
    assert.equal(new Set(keys).size, hydro.dependencies.length);
  });

  it("generic-epc: post-dedup dependency count is pinned at 39 (43 raw − 4 dup pairs)", () => {
    assert.equal(generic.dependencies.length, 39);
  });

  it("hydro-epc: dependency count is pinned at 149 (network-quality rework: parallel supply lines, ENG/CIV handover gates, zero dup pairs)", () => {
    assert.equal(hydro.dependencies.length, 149);
  });

  it("generic-epc: the explicit MS-001 -> MS-002 declaration survives over the anonymous auto-chain link", () => {
    // The template declares this pair twice: once implicitly (MS
    // package activities chained in order) and once explicitly in
    // crossPackageDependencies with a description and no type/lag
    // override (so it resolves to the same fs/0 default as the
    // auto-chain). Only the explicit entry carries a description —
    // its presence on the surviving link proves the explicit
    // declaration won, not the auto-generated one.
    const link = dep(generic.dependencies, "MS-001", "MS-002");
    assert.ok(link, "expected MS-001 -> MS-002 to survive dedup");
    assert.equal(link!.type, "fs"); // template declares no explicit type -> fs default
    assert.equal(link!.lagDays, 0); // template declares no explicit lag -> 0 default
    assert.equal(link!.description, "Contract effective follows award.");
  });
});

describe("instantiateTemplate — dedup: explicit non-default type/lag wins over auto-chain default", () => {
  // Synthetic template isolating the dedup logic itself: a package
  // with no internalDependencies override (so MS-01 -> MS-02 and
  // MS-02 -> MS-03 auto-chain FS+0), plus an explicit
  // crossPackageDependencies entry that restates MS-01 -> MS-02 with
  // a non-default type/lag, plus a second explicit declaration of the
  // SAME pair (to exercise "dedup within the explicit list itself —
  // keep first occurrence").
  const DEDUP_TEMPLATE: ScheduleTemplate = {
    id: "dedup-test",
    name: "Dedup Test",
    tagline: "t",
    description: "d",
    typicalDurationDays: 5,
    packages: [
      {
        code: "MS",
        name: "Milestones",
        activities: [
          { localCode: "01", name: "A", duration: 0, activityType: "milestone" },
          { localCode: "02", name: "B", duration: 0, activityType: "milestone" },
          { localCode: "03", name: "C", duration: 0, activityType: "milestone" },
        ],
      },
    ],
    crossPackageDependencies: [
      {
        predecessor: "MS-01",
        successor: "MS-02",
        type: "ss",
        lagDays: 5,
        description: "first — should survive",
      },
      {
        predecessor: "MS-01",
        successor: "MS-02",
        type: "ff",
        lagDays: 99,
        description: "second — should be dropped",
      },
    ],
    projectFinishCode: "MS-03",
  };

  const result = instantiateTemplate(DEDUP_TEMPLATE, { startDate: START });

  it("keeps exactly one MS-01 -> MS-02 link", () => {
    const links = result.dependencies.filter(
      (d) => d.predecessorCode === "MS-01" && d.successorCode === "MS-02"
    );
    assert.equal(links.length, 1);
  });

  it("the surviving link is the FIRST explicit declaration, not the auto FS+0 default nor the second duplicate", () => {
    const link = dep(result.dependencies, "MS-01", "MS-02")!;
    assert.equal(link.type, "ss");
    assert.equal(link.lagDays, 5);
    assert.equal(link.description, "first — should survive");
  });

  it("leaves the untouched pair MS-02 -> MS-03 on the auto FS+0 chain", () => {
    const link = dep(result.dependencies, "MS-02", "MS-03");
    assert.ok(link && link.type === "fs" && link.lagDays === 0);
  });
});

// ── Seeded-template quality floor ─────────────────────────────────────
// Regression guard for the "every schedule starts at F" bug class: the
// built-in templates must instantiate into structurally healthy networks.
// Uses the local JS CPM (same fallback the studios use when the engine
// is offline), so this pins structure, not engine-specific float math.
describe("built-in templates: seeded schedule quality floor", () => {
  function gradeOf(tpl: ScheduleTemplate) {
    const { activities, dependencies } = instantiateTemplate(tpl, {
      startDate: "2026-07-12",
    });
    const cpm = computeCpmFromInstantiated(activities, dependencies);
    // Mirrors the Build Studio quality mapping exactly (build-studio.tsx
    // quality effect) so this pins what the user actually sees.
    const inputs = activities.map((a) => {
      const r = cpm.activities.get(a.code);
      return {
        id: a.code,
        code: a.code,
        name: a.name,
        duration: a.duration,
        totalFloat: r ? r.totalFloat : null,
        isCritical: r?.isCritical ?? false,
        status: "not_started" as const,
        activityType: a.activityType,
        constraintType: a.constraintType ?? null,
      };
    });
    const deps = dependencies.map((d) => ({
      predecessorId: d.predecessorCode,
      successorId: d.successorCode,
    }));
    return assessScheduleQuality(inputs, deps);
  }

  it("hydro-epc seeds at grade B with no critical issues and TIA-reliable floats", () => {
    const q = gradeOf(HYDRO_EPC);
    assert.equal(q.grade, "B");
    assert.equal(
      q.issues.filter((i) => i.severity === "critical").length,
      0
    );
    assert.equal(q.tiaReliable, true);
  });

  it("generic-epc seeds at grade C or better with no critical issues", () => {
    const q = gradeOf(GENERIC_EPC);
    assert.ok(["A", "B", "C"].includes(q.grade), `grade was ${q.grade}`);
    assert.equal(
      q.issues.filter((i) => i.severity === "critical").length,
      0
    );
  });

  it("hydro-epc has no dangling package tails (every activity except the finish has a successor)", () => {
    const { activities, dependencies } = instantiateTemplate(HYDRO_EPC, {
      startDate: "2026-07-12",
    });
    const hasSucc = new Set(dependencies.map((d) => d.predecessorCode));
    const tails = activities
      .map((a) => a.code)
      .filter((c) => !hasSucc.has(c) && c !== "INT-005");
    assert.deepEqual(tails, []);
  });
});

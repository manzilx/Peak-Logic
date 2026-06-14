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

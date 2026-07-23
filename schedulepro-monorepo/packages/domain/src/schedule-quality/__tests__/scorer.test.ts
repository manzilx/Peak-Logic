/**
 * Schedule Quality scorer tests.
 *
 * Run with: `node --experimental-strip-types --test src/schedule-quality/__tests__/scorer.test.ts`
 *
 * Covers:
 *  - Healthy network → grade A, no critical issues, tiaReliable=true
 *  - Pre-linkage network → grade F, hasCriticalIssues=true, the three
 *    headline issues from the user's screenshot are present
 *  - Negative-float network → critical negative_float issue
 *  - Stable issue ordering (critical → warning → info)
 *  - Score floor at 0
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import {
  healthyNetwork,
  negativeFloatNetwork,
  prelinkageNetwork,
} from "./fixtures";
import { assessScheduleQuality } from "../scorer";

describe("assessScheduleQuality — healthy network", () => {
  it("grades A and has no critical issues", () => {
    const { activities, dependencies } = healthyNetwork();
    const r = assessScheduleQuality(activities, dependencies);

    assert.equal(r.grade, "A");
    assert.equal(r.hasCriticalIssues, false);
    assert.equal(r.tiaReliable, true);
    assert.ok(
      r.score >= 90,
      `expected score >= 90, got ${r.score}`
    );
    // No critical issues
    const criticals = r.issues.filter((i) => i.severity === "critical");
    assert.equal(
      criticals.length,
      0,
      `expected no critical issues, got: ${criticals.map((c) => c.code).join(", ")}`
    );
  });

  it("computes critical-path coverage in the healthy band", () => {
    const { activities, dependencies } = healthyNetwork();
    const r = assessScheduleQuality(activities, dependencies);

    // Healthy fixture has ~6 critical out of 8 work activities (2 milestones excluded from "work")
    assert.ok(
      r.metrics.criticalPathCoverage >= 0.05 &&
        r.metrics.criticalPathCoverage <= 0.95,
      `coverage=${r.metrics.criticalPathCoverage}`
    );
  });
});

describe("assessScheduleQuality — pre-linkage network", () => {
  it("grades F and flags critical issues", () => {
    const { activities, dependencies } = prelinkageNetwork();
    const r = assessScheduleQuality(activities, dependencies);

    assert.equal(r.grade, "F");
    assert.equal(r.hasCriticalIssues, true);
    assert.equal(r.tiaReliable, false);
    // Multiplicative scoring asymptotes toward 0 rather than clamping to
    // it, so badly-broken schedules stay distinguishable from each other.
    assert.ok(r.score > 0 && r.score < 40, `expected F-range score, got ${r.score}`);
  });

  it("flags the three headline issues from the user's screenshot", () => {
    const { activities, dependencies } = prelinkageNetwork();
    const r = assessScheduleQuality(activities, dependencies);
    const codes = new Set(r.issues.map((i) => i.code));

    // 1. low critical path coverage
    assert.ok(
      codes.has("low_critical_path_coverage"),
      `expected low_critical_path_coverage; got: ${[...codes].join(", ")}`
    );
    // 2. excessive high float
    assert.ok(
      codes.has("excessive_high_float"),
      `expected excessive_high_float; got: ${[...codes].join(", ")}`
    );
    // 3. extreme max float
    assert.ok(
      codes.has("extreme_max_float"),
      `expected extreme_max_float; got: ${[...codes].join(", ")}`
    );
  });

  it("captures float distribution buckets", () => {
    const { activities, dependencies } = prelinkageNetwork();
    const r = assessScheduleQuality(activities, dependencies);

    const total = r.metrics.floatDistribution.reduce(
      (acc, b) => acc + b.count,
      0
    );
    // 48 task activities have float values; the 2 milestones don't get a float.
    assert.ok(total >= 40, `expected ~48 floats counted; got ${total}`);

    const over500 = r.metrics.floatDistribution.find(
      (b) => b.label === ">500d (likely open-end)"
    );
    assert.ok(
      over500 && over500.count > 0,
      `expected non-zero >500d bucket; got ${over500?.count ?? 0}`
    );
  });

  it("orders issues critical → warning → info", () => {
    const { activities, dependencies } = prelinkageNetwork();
    const r = assessScheduleQuality(activities, dependencies);

    const rank = { critical: 0, warning: 1, info: 2 };
    for (let i = 1; i < r.issues.length; i += 1) {
      assert.ok(
        rank[r.issues[i].severity] >= rank[r.issues[i - 1].severity],
        `issues out of order at index ${i}: ${r.issues[i - 1].severity} then ${r.issues[i].severity}`
      );
    }
  });

  it("includes example activity ids on high-float issue", () => {
    const { activities, dependencies } = prelinkageNetwork();
    const r = assessScheduleQuality(activities, dependencies);
    const highFloat = r.issues.find((i) => i.code === "excessive_high_float");

    assert.ok(highFloat, "expected excessive_high_float issue");
    assert.ok(
      highFloat.exampleActivityIds.length > 0,
      "expected example activity ids"
    );
    assert.ok(
      highFloat.exampleActivityIds.length <= 5,
      "expected at most 5 example activity ids"
    );
  });
});

describe("assessScheduleQuality — negative float network", () => {
  it("flags negative_float as critical", () => {
    const { activities, dependencies } = negativeFloatNetwork();
    const r = assessScheduleQuality(activities, dependencies);

    const neg = r.issues.find((i) => i.code === "negative_float");
    assert.ok(neg, "expected negative_float issue");
    assert.equal(neg.severity, "critical");
    assert.equal(r.metrics.negativeFloatCount, 6);
  });
});

describe("assessScheduleQuality — project-finish name detection", () => {
  it("does not flag a 'handover' milestone as an open end", () => {
    const r = assessScheduleQuality(
      [
        {
          id: "ms-start",
          code: "MS-001",
          name: "Notice to Proceed",
          duration: 0,
          totalFloat: 0,
          isCritical: true,
          status: "not_started",
          activityType: "milestone",
        },
        {
          id: "task-1",
          code: "T-1",
          name: "Construction",
          duration: 30,
          totalFloat: 0,
          isCritical: true,
          status: "not_started",
          activityType: "task",
        },
        {
          id: "ms-end",
          code: "INT-005",
          name: "Hydro project handover milestone",
          duration: 0,
          totalFloat: 0,
          isCritical: true,
          status: "not_started",
          activityType: "milestone",
        },
      ],
      [
        { predecessorId: "ms-start", successorId: "task-1" },
        { predecessorId: "task-1", successorId: "ms-end" },
      ]
    );

    const codes = new Set(r.issues.map((i) => i.code));
    assert.equal(
      codes.has("open_ends"),
      false,
      "expected 'handover' milestone NOT to be flagged as open-end"
    );
  });

  it("recognises common EPC project-end vocabulary", () => {
    const cases = [
      "Provisional Acceptance",
      "Taking-Over Certificate",
      "Substantial Completion",
      "Commercial Operation Date",
      "COD",
      "POH",
    ];
    for (const name of cases) {
      const r = assessScheduleQuality(
        [
          {
            id: "a",
            code: "A",
            name: "Work",
            duration: 5,
            totalFloat: 0,
            isCritical: true,
            status: "not_started",
            activityType: "task",
          },
          {
            id: "f",
            code: "F",
            name,
            duration: 0,
            totalFloat: 0,
            isCritical: true,
            status: "not_started",
            activityType: "milestone",
          },
        ],
        [{ predecessorId: "a", successorId: "f" }]
      );
      const codes = new Set(r.issues.map((i) => i.code));
      assert.equal(
        codes.has("open_ends"),
        false,
        `expected '${name}' milestone NOT to be flagged as open-end`
      );
    }
  });
});

describe("assessScheduleQuality — score grading boundaries", () => {
  it("grade boundaries match rule defaults", () => {
    // Empty network shouldn't crash and should grade A by default.
    const r = assessScheduleQuality([], []);
    assert.equal(r.grade, "A");
    assert.equal(r.score, 100);
    assert.equal(r.hasCriticalIssues, false);
    assert.equal(r.tiaReliable, true);
  });

  it("excludes complete activities from remaining count", () => {
    const r = assessScheduleQuality(
      [
        {
          id: "a",
          code: "A",
          name: "Done",
          duration: 5,
          totalFloat: 0,
          isCritical: true,
          status: "complete",
        },
        {
          id: "b",
          code: "B",
          name: "Open",
          duration: 5,
          totalFloat: 50,
          isCritical: false,
          status: "not_started",
        },
      ],
      []
    );
    assert.equal(r.metrics.completeActivities, 1);
    assert.equal(r.metrics.remainingActivities, 1);
  });
});

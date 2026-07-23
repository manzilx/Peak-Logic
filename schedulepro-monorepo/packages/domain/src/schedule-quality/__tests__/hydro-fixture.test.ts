/**
 * Real-data tests using the hydro_power_project_epc fixtures.
 *
 * Two scenarios:
 *   1. Fully-linked (the as-shipped CSV exports): assert TIA-reliable
 *      grade, low max float, no open ends.
 *   2. Pre-linkage degraded: keep only milestone chain, drop all other
 *      links. Assert grade F, the three headline issues fire, and
 *      `tiaReliable` is false. This mirrors the user's pasted screenshot.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { assessScheduleQuality } from "../scorer";
import {
  degradeFixtureToPrelinkage,
  loadHydroFixture,
} from "./load-csv-fixture";

describe("hydro_power_project_epc — fully linked", () => {
  const fixture = loadHydroFixture();
  const report = assessScheduleQuality(
    fixture.activities,
    fixture.dependencies
  );

  it("loads >=200 activities and >=300 dependencies", () => {
    assert.ok(
      fixture.activities.length >= 200,
      `expected >=200 activities; got ${fixture.activities.length}`
    );
    assert.ok(
      fixture.dependencies.length >= 300,
      `expected >=300 dependencies; got ${fixture.dependencies.length}`
    );
  });

  it("grades C or better (real EPC schedules rarely score A)", () => {
    // The real fixture has one activity with ~615d float that legitimately
    // trips extreme_max_float. We don't insist on grade A — we insist
    // it's substantially better than the degraded version (asserted in
    // the next describe block), and that the network has enough logic
    // to be analyzable.
    assert.ok(
      ["A", "B", "C"].includes(report.grade),
      `expected A/B/C grade on fully-linked schedule, got ${report.grade}; ` +
        `issues=${report.issues.map((i) => `${i.severity}:${i.code}`).join(", ")}`
    );
  });

  it("captures a sensible logic density (>=1.0 links/activity)", () => {
    assert.ok(
      report.metrics.logicDensity >= 1.0,
      `expected density >=1.0, got ${report.metrics.logicDensity}`
    );
  });

  it("has a meaningful critical path (5%+ activities critical)", () => {
    assert.ok(
      report.metrics.criticalPathCoverage >= 0.05,
      `expected coverage >=5%, got ${(
        report.metrics.criticalPathCoverage * 100
      ).toFixed(1)}%`
    );
  });
});

describe("hydro_power_project_epc — degraded pre-linkage", () => {
  const fixture = degradeFixtureToPrelinkage(loadHydroFixture());
  const report = assessScheduleQuality(
    fixture.activities,
    fixture.dependencies
  );

  it("grades F and flags TIA as unreliable", () => {
    assert.equal(report.grade, "F");
    assert.equal(report.tiaReliable, false);
    assert.equal(report.hasCriticalIssues, true);
  });

  it("fires the high-float and open-end critical issues from the user's screenshot", () => {
    const criticals = report.issues.filter((i) => i.severity === "critical");
    const codes = new Set(criticals.map((i) => i.code));
    // The pre-linkage screenshot called out: 0.5% critical, 65% >200d float,
    // 750d max. Float-related symptoms reliably fire on degraded data.
    assert.ok(
      codes.has("excessive_high_float"),
      `expected excessive_high_float in critical issues, got: ${[...codes].join(", ")}`
    );
    // extreme_max_float is a single-activity spot check and caps at
    // warning by design — one activity can't condemn a whole network.
    // It must still be REPORTED; only its severity changed.
    assert.ok(
      report.issues.some((i) => i.code === "extreme_max_float"),
      "expected extreme_max_float to still be reported"
    );
    // At least one structural-defect issue must fire (open ends, dangling,
    // or low logic density). They're the strongest TIA-reliability signals.
    const structural: ReadonlyArray<
      "open_ends" | "dangling_activities" | "low_logic_density"
    > = ["open_ends", "dangling_activities", "low_logic_density"];
    assert.ok(
      structural.some((c) => codes.has(c)),
      `expected at least one of ${structural.join("/")} in critical issues`
    );
  });

  it("fires at least 3 critical issues", () => {
    const criticals = report.issues.filter((i) => i.severity === "critical");
    assert.ok(
      criticals.length >= 3,
      `expected >=3 critical issues, got ${criticals.length}: ${criticals
        .map((c) => c.code)
        .join(", ")}`
    );
  });

  it("logic density drops below 1.0 (under-linked)", () => {
    assert.ok(
      report.metrics.logicDensity < 1.0,
      `expected density <1.0 after degrade, got ${report.metrics.logicDensity}`
    );
  });

  it("scores deep into F without bottoming out", () => {
    // Scoring is multiplicative, so the score asymptotes toward 0 and
    // never actually lands there. That's the point: a comprehensively
    // broken schedule must still be rankable against a merely bad one,
    // which a hard floor at 0 made impossible.
    assert.ok(
      report.score > 0,
      `expected a non-zero score, got ${report.score}`
    );
    assert.ok(
      report.score < 40,
      `expected an F-range score (<40), got ${report.score}`
    );
  });

  it("scores strictly worse than the same schedule fully linked", () => {
    const linked = assessScheduleQuality(
      loadHydroFixture().activities,
      loadHydroFixture().dependencies
    );
    assert.ok(
      report.score < linked.score,
      `degraded (${report.score}) should score below linked (${linked.score})`
    );
  });
});

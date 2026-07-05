/**
 * Tests for CPM-aware partial grading and milestone-constraint exclusion.
 *
 * A studio draft that hasn't been through the CPM engine yet has
 * totalFloat=null on every activity. Before this fix, that made
 * critical-path coverage compute as 0% and fire a critical issue —
 * every fresh template graded D/F regardless of structural quality.
 * Now the scorer grades on structural checks only, reports an info
 * `cpm_pending` issue, and never claims TIA reliability without floats.
 *
 * Similarly, hard constraints on MILESTONES are contract dates (MSO on
 * "Contract Award" etc.) and no longer count toward the
 * excessive-hard-constraints check — only constraints on work
 * activities block TIA propagation.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { assessScheduleQuality } from "../scorer";
import { healthyNetwork, prelinkageNetwork } from "./fixtures";
import type { ActivityInput } from "../types";

/** Simulate a pre-CPM studio draft: no floats, no criticality flags. */
function stripCpmData(activities: ActivityInput[]): ActivityInput[] {
  return activities.map((a) => ({ ...a, totalFloat: null, isCritical: false }));
}

describe("CPM-aware partial grading", () => {
  it("grades a fresh draft on structural checks only (no coverage critical)", () => {
    const { activities, dependencies } = healthyNetwork();
    const report = assessScheduleQuality(stripCpmData(activities), dependencies);

    assert.equal(report.metrics.floatDataAvailable, false);
    assert.ok(
      !report.issues.some((i) => i.code === "low_critical_path_coverage"),
      "coverage check must not fire without CPM data"
    );
    const pending = report.issues.find((i) => i.code === "cpm_pending");
    assert.ok(pending, "cpm_pending info issue expected");
    assert.equal(pending?.severity, "info");
    // Structurally healthy → only the info deduction. Must not be D/F.
    assert.ok(
      ["A", "B", "C"].includes(report.grade),
      `fresh healthy draft graded ${report.grade} (score ${report.score})`
    );
  });

  it("never claims TIA reliability without float data", () => {
    const { activities, dependencies } = healthyNetwork();
    const report = assessScheduleQuality(stripCpmData(activities), dependencies);
    assert.equal(report.tiaReliable, false);
  });

  it("still surfaces structural issues on a badly-linked draft", () => {
    const { activities, dependencies } = prelinkageNetwork();
    const report = assessScheduleQuality(stripCpmData(activities), dependencies);
    // Open ends + low logic density are float-independent and must
    // still drag the grade down.
    assert.ok(report.issues.some((i) => i.code === "open_ends"));
    assert.ok(report.issues.some((i) => i.code === "low_logic_density"));
    assert.ok(["D", "F"].includes(report.grade));
  });

  it("with CPM data present, behavior is unchanged", () => {
    const healthy = healthyNetwork();
    const report = assessScheduleQuality(healthy.activities, healthy.dependencies);
    assert.equal(report.metrics.floatDataAvailable, true);
    assert.ok(!report.issues.some((i) => i.code === "cpm_pending"));
    assert.equal(report.grade, "A");
    assert.equal(report.tiaReliable, true);

    const prelinked = prelinkageNetwork();
    const bad = assessScheduleQuality(prelinked.activities, prelinked.dependencies);
    assert.equal(bad.grade, "F");
  });
});

describe("milestone constraint exclusion", () => {
  function withConstraints(
    kind: "milestones" | "tasks"
  ): ReturnType<typeof healthyNetwork> {
    const net = healthyNetwork();
    const targets =
      kind === "milestones"
        ? net.activities.filter((a) => a.activityType === "milestone")
        : net.activities.filter((a) => a.activityType === "task").slice(0, 3);
    // healthyNetwork has 2 milestones; add a third constrained milestone
    // linked into the chain so both cases carry exactly 3 constraints.
    if (kind === "milestones") {
      net.activities.push({
        id: "ms-mid",
        code: "MS-MID",
        name: "Contract Award",
        duration: 0,
        totalFloat: 0,
        isCritical: true,
        status: "not_started",
        activityType: "milestone",
        constraintType: "mso",
      });
      net.dependencies.push({ predecessorId: "c-A", successorId: "ms-mid" });
      net.dependencies.push({ predecessorId: "ms-mid", successorId: "c-B" });
    }
    for (const t of targets) {
      t.constraintType = kind === "milestones" ? "mso" : "snet";
    }
    return net;
  }

  it("constrained contract milestones do NOT trigger the check", () => {
    const { activities, dependencies } = withConstraints("milestones");
    const report = assessScheduleQuality(activities, dependencies);
    assert.equal(report.metrics.hardConstraintCount, 0);
    assert.equal(report.metrics.hardConstraintMilestoneCount, 3);
    assert.ok(
      !report.issues.some((i) => i.code === "excessive_hard_constraints"),
      "milestone constraints are contract dates, not TIA blockers"
    );
  });

  it("the same number of constrained TASKS still fires critical", () => {
    const { activities, dependencies } = withConstraints("tasks");
    const report = assessScheduleQuality(activities, dependencies);
    assert.equal(report.metrics.hardConstraintCount, 3);
    const hc = report.issues.find(
      (i) => i.code === "excessive_hard_constraints"
    );
    assert.ok(hc, "constraints on work activities must still be flagged");
    assert.equal(hc?.severity, "critical");
  });
});

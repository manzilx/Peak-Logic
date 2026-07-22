/**
 * Grade saturation regression tests.
 *
 * The scorer used to combine absolute count thresholds with flat additive
 * deductions. Together those made the grade a function of schedule SIZE
 * more than schedule QUALITY: `finishCriticalCount: 5` is a quarter of a
 * 20-activity schedule and 1% of a 500-activity one, and three criticals
 * at -25 each left 25/100 — under the D threshold — however marginal each
 * one was. Real EPC schedules (hundreds of activities, a handful of real
 * open ends) bottomed out at F and the grade stopped saying anything.
 *
 * These tests pin the two properties that fixed it:
 *   1. Count thresholds scale with `remainingActivities`.
 *   2. Deductions scale with magnitude and compound multiplicatively.
 *
 * The `assert.ok(score > x)` bounds are deliberately loose — they exist to
 * catch a regression back to saturation, not to freeze the exact tuning.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { assessScheduleQuality, scoreFromIssues } from "../scorer";
import { criticalThreshold, DEFAULT_RULES } from "../rules";
import type { ActivityInput, DependencyInput } from "../types";

/**
 * `size` activities total: a fully-linked spine, plus `openEnds` leaf
 * activities that hang off it with a predecessor but no successor — the
 * shape a real "forgot to link it forward" defect takes.
 *
 * Every activity is anchored on the predecessor side so open ENDS are the
 * only variable. Floats are supplied so the scorer treats this as post-CPM
 * data rather than a pre-CPM draft.
 */
function chainWithOpenEnds(
  size: number,
  openEnds: number
): { activities: ActivityInput[]; dependencies: DependencyInput[] } {
  const spine = Math.max(1, size - openEnds);
  const activities: ActivityInput[] = [];
  const dependencies: DependencyInput[] = [];

  const act = (
    id: string,
    name: string,
    over: Partial<ActivityInput> = {}
  ): ActivityInput => ({
    id,
    code: id.toUpperCase(),
    name,
    duration: 10,
    totalFloat: 0,
    isCritical: true,
    status: "not_started",
    activityType: "task",
    ...over,
  });

  for (let i = 0; i < spine; i += 1) {
    activities.push(act(`a${i}`, `Activity ${i}`));
    if (i > 0) {
      dependencies.push({ predecessorId: `a${i - 1}`, successorId: `a${i}` });
    }
  }

  // Terminal milestone — legitimately has no successor, so it must not
  // itself register as an open end.
  activities.push(
    act("finish", "Project Completion", {
      duration: 0,
      activityType: "milestone",
    })
  );
  dependencies.push({ predecessorId: `a${spine - 1}`, successorId: "finish" });

  // The defect under test: linked in, never linked out.
  for (let i = 0; i < openEnds; i += 1) {
    activities.push(act(`leaf${i}`, `Unlinked work ${i}`, { totalFloat: 5 }));
    dependencies.push({
      predecessorId: `a${i % spine}`,
      successorId: `leaf${i}`,
    });
  }

  return { activities, dependencies };
}

describe("proportional thresholds", () => {
  it("scales the critical threshold with schedule size", () => {
    const rule = DEFAULT_RULES.openEnds.finish;
    // Small schedule: the absolute floor governs.
    assert.equal(criticalThreshold(rule, 10), 3);
    // Large schedule: the proportion governs.
    assert.equal(criticalThreshold(rule, 500), 50);
  });

  it("treats the same open-end COUNT differently by schedule size", () => {
    // 8 open ends is 40% of a 20-activity network — structurally broken.
    const small = assessScheduleQuality(...toArgs(chainWithOpenEnds(20, 8)));
    // The same 8 open ends is 1.6% of a 500-activity network — a snag list.
    const large = assessScheduleQuality(...toArgs(chainWithOpenEnds(500, 8)));

    const sev = (r: typeof small) =>
      r.issues.find((i) => i.code === "open_ends")?.severity;

    assert.equal(sev(small), "critical", "8/20 open ends should be critical");
    assert.equal(sev(large), "warning", "8/500 open ends should be a warning");
    assert.ok(
      large.score > small.score + 10,
      `large (${large.score}) should score well above small (${small.score})`
    );
  });

  it("does not fail a large schedule for a proportionally small defect", () => {
    // This is the exact shape that used to grade F: a big, well-linked
    // schedule with a couple of percent of open ends.
    const r = assessScheduleQuality(...toArgs(chainWithOpenEnds(400, 10)));
    assert.ok(
      r.grade !== "F",
      `400-activity schedule with 10 open ends graded ${r.grade} (score ${r.score})`
    );
  });
});

describe("magnitude-scaled deductions", () => {
  it("charges more for a worse defect of the same severity", () => {
    const mild = assessScheduleQuality(...toArgs(chainWithOpenEnds(500, 6)));
    const bad = assessScheduleQuality(...toArgs(chainWithOpenEnds(500, 40)));

    const mildIssue = mild.issues.find((i) => i.code === "open_ends");
    const badIssue = bad.issues.find((i) => i.code === "open_ends");
    assert.ok(mildIssue && badIssue, "expected open_ends on both");
    assert.equal(mildIssue.severity, "warning");
    assert.ok(
      badIssue.magnitude > mildIssue.magnitude,
      `40 open ends (mag ${badIssue.magnitude}) should outrank 6 (mag ${mildIssue.magnitude})`
    );
    assert.ok(
      bad.score < mild.score,
      `40 open ends (${bad.score}) should score below 6 (${mild.score})`
    );
  });

  it("keeps every issue's magnitude within 0..1", () => {
    for (const size of [5, 20, 200, 1000]) {
      for (const open of [0, 1, 5, size]) {
        const r = assessScheduleQuality(
          ...toArgs(chainWithOpenEnds(size, Math.min(open, size)))
        );
        for (const i of r.issues) {
          assert.ok(
            i.magnitude >= 0 && i.magnitude <= 1,
            `${i.code} magnitude ${i.magnitude} out of range (size=${size}, open=${open})`
          );
        }
      }
    }
  });
});

describe("no saturation floor", () => {
  it("never drives the score to zero", () => {
    // Worst case the fixture can express: almost everything dangling.
    // It grades D rather than F because this synthetic network is clean
    // in every OTHER dimension (uniform floats, no open starts, density
    // ~1.0), so only two checks fire. Real broken schedules trip several
    // more — prelinkage and hydro-degraded both still grade F.
    const r = assessScheduleQuality(...toArgs(chainWithOpenEnds(60, 59)));
    assert.ok(
      ["D", "F"].includes(r.grade),
      `expected a failing grade, got ${r.grade} (${r.score})`
    );
    assert.ok(r.score > 0, `expected a non-zero score, got ${r.score}`);
  });

  it("still fails a schedule with three saturated criticals", () => {
    // Guards the other direction: the recalibration must not have made
    // genuinely broken schedules passable. Three full-magnitude
    // criticals score 100 x 0.7^3 = 34, the same F the old flat -25x3
    // produced.
    const { score, grade } = scoreFromIssues(
      (["open_ends", "low_logic_density", "excessive_high_float"] as const).map(
        (code) => ({
          code,
          severity: "critical" as const,
          title: code,
          message: "",
          fixSuggestion: "",
          tiaImpact: "blocks_propagation" as const,
          count: 1,
          magnitude: 1,
          exampleActivityIds: [],
        })
      ),
      DEFAULT_RULES
    );
    assert.equal(grade, "F");
    assert.ok(score < 40, `expected F-range score, got ${score}`);
  });

  it("keeps bad schedules ordered below the saturation point", () => {
    // Magnitude deliberately saturates at 3x the critical threshold —
    // past that a network is comprehensively broken and finer ranking
    // is meaningless. Compare two points inside the graded band.
    const bad = assessScheduleQuality(...toArgs(chainWithOpenEnds(60, 8)));
    const worse = assessScheduleQuality(...toArgs(chainWithOpenEnds(60, 18)));

    assert.ok(
      worse.score < bad.score,
      `worse (${worse.score}) must rank below bad (${bad.score}) — a score floor would tie them`
    );
  });

  it("three marginal issues no longer force an F on their own", () => {
    // Under the old rules any three criticals summed to exactly 25/100.
    const r = assessScheduleQuality(...toArgs(chainWithOpenEnds(300, 12)));
    const criticals = r.issues.filter((i) => i.severity === "critical").length;
    assert.ok(
      r.grade !== "F" || criticals === 0,
      `graded F with ${criticals} criticals at score ${r.score}`
    );
  });
});

describe("monotonicity", () => {
  it("never rewards a schedule for getting worse", () => {
    // Crossing a severity threshold restarts the magnitude ramp at 0. If
    // the higher band's floor sat below the lower band's ceiling, one
    // extra open end would IMPROVE the score. Sweep across every
    // threshold a 200-activity network can cross.
    let prev = Infinity;
    for (let open = 0; open <= 80; open += 1) {
      const { score } = assessScheduleQuality(
        ...toArgs(chainWithOpenEnds(200, open))
      );
      assert.ok(
        score <= prev,
        `score rose from ${prev} to ${score} when open ends went ${open - 1} -> ${open}`
      );
      prev = score;
    }
  });

  it("does not reward one more day of float at the extreme-float threshold", () => {
    const withFloat = (maxFloat: number) =>
      assessScheduleQuality(
        [
          {
            id: "a",
            code: "A",
            name: "Anchor",
            duration: 10,
            totalFloat: 0,
            isCritical: true,
            status: "not_started",
            activityType: "task",
          },
          {
            id: "b",
            code: "B",
            name: "Floaty",
            duration: 10,
            totalFloat: maxFloat,
            isCritical: false,
            status: "not_started",
            activityType: "task",
          },
          {
            id: "f",
            code: "F",
            name: "Project Completion",
            duration: 0,
            totalFloat: 0,
            isCritical: true,
            status: "not_started",
            activityType: "milestone",
          },
        ],
        [
          { predecessorId: "a", successorId: "b" },
          { predecessorId: "b", successorId: "f" },
        ]
      ).score;

    const at = DEFAULT_RULES.floatDistribution.maxFloatCriticalDays;
    assert.ok(
      withFloat(at) <= withFloat(at - 1),
      `${at}d float scored ${withFloat(at)}, better than ${at - 1}d at ${withFloat(at - 1)}`
    );
  });
});

describe("tiaReliable", () => {
  it("is never true while a critical issue is open", () => {
    // A lone critical that has only just crossed its threshold still
    // leaves a B-range score — grade alone must not clear an EOT claim.
    for (const size of [20, 60, 200, 500, 1200]) {
      for (let open = 0; open <= 60; open += 3) {
        const r = assessScheduleQuality(
          ...toArgs(chainWithOpenEnds(size, open))
        );
        if (!r.hasCriticalIssues) continue;
        assert.equal(
          r.tiaReliable,
          false,
          `size=${size} open=${open} graded ${r.grade} (${r.score}) with a critical but tiaReliable=true`
        );
      }
    }
  });
});

/** Spread helper — keeps the call sites above readable. */
function toArgs(spec: {
  activities: ActivityInput[];
  dependencies: DependencyInput[];
}): [ActivityInput[], DependencyInput[]] {
  return [spec.activities, spec.dependencies];
}

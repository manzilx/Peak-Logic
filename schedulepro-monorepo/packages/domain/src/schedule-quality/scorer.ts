/**
 * Schedule Quality Scorer — metrics → issues → score → grade.
 *
 * The pipeline:
 *   1. computeMetrics(...)             // from metrics.ts
 *   2. evaluateIssues(metrics, rules)  // this file: rules → ScheduleQualityIssue[]
 *   3. scoreFromIssues(issues, rules)  // 0-100 score + A/B/C/D/F grade
 *   4. assembleReport(...)             // public entrypoint
 *
 * Each rule is a small named function so tests can hit them individually
 * and audit-log codes stay stable when we tune thresholds.
 */

import type {
  ActivityInput,
  DependencyInput,
  IssueCode,
  IssueSeverity,
  ScheduleQualityGrade,
  ScheduleQualityIssue,
  ScheduleQualityMetrics,
  ScheduleQualityReport,
} from "./types";
import {
  DEFAULT_RULES,
  criticalThreshold,
  type ProportionalCountRule,
  type ScheduleQualityRules,
} from "./rules";
import { computeMetrics } from "./metrics";

const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

/**
 * How far a measurement has travelled into its severity band: 0 at the
 * threshold that raised the issue, 1 once it reaches `full` (the point past
 * which "worse" stops meaning anything for scoring purposes). Drives the
 * magnitude scaling in `scoreFromIssues` so a defect that barely crossed
 * its threshold doesn't cost the same as one that blew through it.
 */
function ramp(value: number, start: number, full: number): number {
  if (full <= start) return value >= full ? 1 : 0;
  const t = (value - start) / (full - start);
  return t < 0 ? 0 : t > 1 ? 1 : t;
}

/**
 * Severity + magnitude for a proportional count check, or null when the
 * count is below even the warn threshold.
 */
function gradeCount(
  count: number,
  remaining: number,
  rule: ProportionalCountRule
): { severity: IssueSeverity; magnitude: number; criticalAt: number } | null {
  const criticalAt = criticalThreshold(rule, remaining);
  if (count >= criticalAt) {
    // Saturate at 3x the critical threshold — past that the network is
    // comprehensively broken and further counts don't change the verdict.
    return {
      severity: "critical",
      magnitude: ramp(count, criticalAt, criticalAt * 3),
      criticalAt,
    };
  }
  if (count >= rule.warnCount) {
    return {
      severity: "warning",
      magnitude: ramp(count, rule.warnCount, criticalAt),
      criticalAt,
    };
  }
  return null;
}

// ── Issue helpers ───────────────────────────────────────────────────

function issue(opts: {
  code: IssueCode;
  severity: IssueSeverity;
  title: string;
  message: string;
  fixSuggestion: string;
  tiaImpact: ScheduleQualityIssue["tiaImpact"];
  count: number;
  /** 0..1 — how deep into the severity band. See `ramp`. */
  magnitude: number;
  exampleActivityIds?: string[];
}): ScheduleQualityIssue {
  return {
    code: opts.code,
    severity: opts.severity,
    title: opts.title,
    message: opts.message,
    fixSuggestion: opts.fixSuggestion,
    tiaImpact: opts.tiaImpact,
    count: opts.count,
    magnitude: opts.magnitude,
    exampleActivityIds: opts.exampleActivityIds ?? [],
  };
}

// ── Individual rule evaluators ──────────────────────────────────────

function evalCriticalPathCoverage(
  m: ScheduleQualityMetrics,
  rules: ScheduleQualityRules
): ScheduleQualityIssue | null {
  const cfg = rules.criticalPathCoverage;
  if (m.remainingActivities === 0) return null;

  const cov = m.criticalPathCoverage;

  if (cov < cfg.minAcceptable) {
    return issue({
      code: "low_critical_path_coverage",
      severity: "critical",
      title: "Critical path barely defined",
      message: `Only ${m.criticalActivities} of ${m.remainingActivities} remaining activities (${pct(cov)}) are on the critical path. A healthy EPC network usually shows 5–25%. Low coverage means the network is barely constraining the finish — TIA results will under-state real impact.`,
      fixSuggestion:
        "Add missing successor links so impacts can propagate. Most projects achieve 5-25% critical path coverage. Re-run CPM after wiring up dangling activities.",
      tiaImpact: "under_states_impact",
      count: m.remainingActivities - m.criticalActivities,
      magnitude: ramp(cfg.minAcceptable - cov, 0, cfg.minAcceptable),
    });
  }
  if (cov < cfg.minHealthy) {
    return issue({
      code: "low_critical_path_coverage",
      severity: "warning",
      title: "Critical path coverage low",
      message: `${pct(cov)} of remaining activities are on the critical path. Healthy networks show 5–25%; below 5% suggests under-linkage.`,
      fixSuggestion:
        "Review activities with very high float — they're often missing successor links rather than genuinely floating.",
      tiaImpact: "under_states_impact",
      count: m.remainingActivities - m.criticalActivities,
      magnitude: ramp(
        cfg.minHealthy - cov,
        0,
        cfg.minHealthy - cfg.minAcceptable
      ),
    });
  }
  if (cov > cfg.maxHealthy) {
    return issue({
      code: "high_critical_path_coverage",
      severity: "warning",
      title: "Critical path coverage very high",
      message: `${pct(cov)} of remaining activities are critical. Above 40% usually means the network is over-constrained — small delays will look catastrophic and TIA will over-state impact.`,
      fixSuggestion:
        "Review hard constraints (Must-Start-On / Must-Finish-On) and tight lags. Replace constraints with logic links where possible.",
      tiaImpact: "over_states_impact",
      count: m.criticalActivities,
      magnitude: ramp(cov, cfg.maxHealthy, 1),
    });
  }
  return null;
}

function evalFloatDistribution(
  m: ScheduleQualityMetrics,
  rules: ScheduleQualityRules,
  activitiesById: Map<string, ActivityInput>
): ScheduleQualityIssue[] {
  const cfg = rules.floatDistribution;
  const out: ScheduleQualityIssue[] = [];

  if (m.remainingActivities === 0 || m.maxFloat === null) return out;

  // High-float bucket: > highFloatDays
  const highFloatBucket = m.floatDistribution
    .filter((b) => (b.fromDays ?? -Infinity) > cfg.highFloatDays - 0.5)
    .reduce((acc, b) => acc + b.count, 0);
  const highFloatPct = highFloatBucket / m.remainingActivities;

  if (highFloatPct >= cfg.highFloatPctCritical) {
    const examples = pickHighFloatExamples(activitiesById, cfg.highFloatDays);
    out.push(
      issue({
        code: "excessive_high_float",
        severity: "critical",
        title: `${pct(highFloatPct)} of activities have excessive float`,
        message: `${highFloatBucket} of ${m.remainingActivities} remaining activities (${pct(highFloatPct)}) have more than ${cfg.highFloatDays}d of total float. This is almost always a sign of missing successor links rather than genuine slack. TIA will under-state real impact.`,
        fixSuggestion:
          "Sort the activity list by descending float and review each high-float activity for missing successors. Typical pre-linkage networks fix to 25-50% high-float after one pass.",
        tiaImpact: "under_states_impact",
        count: highFloatBucket,
        magnitude: ramp(highFloatPct, cfg.highFloatPctCritical, 1),
        exampleActivityIds: examples,
      })
    );
  } else if (highFloatPct >= cfg.highFloatPctWarn) {
    const examples = pickHighFloatExamples(activitiesById, cfg.highFloatDays);
    out.push(
      issue({
        code: "excessive_high_float",
        severity: "warning",
        title: "Many activities have very high float",
        message: `${highFloatBucket} of ${m.remainingActivities} remaining activities (${pct(highFloatPct)}) carry more than ${cfg.highFloatDays}d of float.`,
        fixSuggestion:
          "Spot-check the highest-float activities — many will be missing successor links to downstream work.",
        tiaImpact: "under_states_impact",
        count: highFloatBucket,
        magnitude: ramp(
          highFloatPct,
          cfg.highFloatPctWarn,
          cfg.highFloatPctCritical
        ),
        exampleActivityIds: examples,
      })
    );
  }

  // Single-activity max float.
  //
  // This looks at exactly ONE activity, so it stays a warning however
  // extreme the number: condemning a 500-activity network because one
  // activity carries a big float is the same non-proportional reasoning
  // this scorer exists to avoid. When high float is genuinely systemic,
  // `excessive_high_float` above fires as a critical and says so.
  // Magnitude still grows with the number, so a 2,000d float outranks a
  // 520d one.
  if (m.maxFloat >= cfg.maxFloatCriticalDays) {
    const example = findActivityWithFloat(activitiesById, m.maxFloat);
    out.push(
      issue({
        code: "extreme_max_float",
        severity: "warning",
        title: "Extreme single-activity float",
        message: `Highest activity float is ${m.maxFloat} working days — that's roughly ${(m.maxFloat / 250).toFixed(1)} years of slack on a single activity. Almost certainly a structural defect rather than a real planning buffer.`,
        fixSuggestion:
          "Inspect the highest-float activity. If it's missing successors, link it to the next dependent activity or to the project finish milestone.",
        tiaImpact: "blocks_propagation",
        count: 1,
        // One continuous ramp across BOTH bands. Restarting it at the
        // critical threshold would make 500d score better than 499d,
        // since both bands carry the same (warning) weight.
        magnitude: ramp(
          m.maxFloat,
          cfg.maxFloatWarnDays,
          cfg.maxFloatCriticalDays * 3
        ),
        exampleActivityIds: example ? [example] : [],
      })
    );
  } else if (m.maxFloat >= cfg.maxFloatWarnDays) {
    const example = findActivityWithFloat(activitiesById, m.maxFloat);
    out.push(
      issue({
        code: "extreme_max_float",
        severity: "warning",
        title: "Single activity carries unusually high float",
        message: `Highest activity float is ${m.maxFloat} working days. Verify this is genuine planning slack and not a missing link.`,
        fixSuggestion:
          "Open the highest-float activity and confirm its successors are correctly wired.",
        tiaImpact: "under_states_impact",
        count: 1,
        // Same ramp as the branch above — see the note there.
        magnitude: ramp(
          m.maxFloat,
          cfg.maxFloatWarnDays,
          cfg.maxFloatCriticalDays * 3
        ),
        exampleActivityIds: example ? [example] : [],
      })
    );
  }

  return out;
}

function pickHighFloatExamples(
  activitiesById: Map<string, ActivityInput>,
  thresholdDays: number
): string[] {
  return [...activitiesById.values()]
    .filter(
      (a) =>
        a.totalFloat !== null &&
        a.totalFloat !== undefined &&
        a.totalFloat > thresholdDays
    )
    .sort((a, b) => (b.totalFloat ?? 0) - (a.totalFloat ?? 0))
    .slice(0, 5)
    .map((a) => a.id);
}

function findActivityWithFloat(
  activitiesById: Map<string, ActivityInput>,
  targetFloat: number
): string | undefined {
  for (const a of activitiesById.values()) {
    if (a.totalFloat === targetFloat) return a.id;
  }
  return undefined;
}

function evalOpenEnds(
  m: ScheduleQualityMetrics,
  rules: ScheduleQualityRules
): ScheduleQualityIssue[] {
  const cfg = rules.openEnds;
  const out: ScheduleQualityIssue[] = [];
  const remaining = m.remainingActivities;

  const finish = gradeCount(m.openFinishCount, remaining, cfg.finish);
  if (finish) {
    const share = remaining > 0 ? m.openFinishCount / remaining : 0;
    out.push(
      issue({
        code: "open_ends",
        severity: finish.severity,
        title:
          finish.severity === "critical"
            ? "Activities have no successors (open ends)"
            : "A few activities have no successors",
        message: `${m.openFinishCount} of ${remaining} remaining activities (${pct(share)}) have no outgoing logic link. Their finish dates are indeterminate — TIA cannot propagate impact through them. This is flagged as ${finish.severity} because ${finish.severity === "critical" ? `${m.openFinishCount} open ends is at or above the ${finish.criticalAt} expected to break a network this size` : `${m.openFinishCount} is below the ${finish.criticalAt} that would indicate a systemically broken network at this size`}.`,
        fixSuggestion:
          "Add a successor link to each open-end activity (typically to the project finish milestone or the next dependent activity). The Quality panel lists them with one-click jumps.",
        tiaImpact: "blocks_propagation",
        count: m.openFinishCount,
        magnitude: finish.magnitude,
        exampleActivityIds: m.openEndExamples
          .filter((e) => e.kind === "no_successor")
          .map((e) => e.activityId),
      })
    );
  }

  // Open starts sit one severity notch below open ends throughout, so
  // this check tops out at `warning` and never raises a critical. That
  // matches the previous behaviour exactly (it was warning/info before,
  // on the same warn count of 2) — only the escalation point moved from
  // an absolute 10 to a proportional threshold.
  const start = gradeCount(m.openStartCount, remaining, cfg.start);
  if (start) {
    const share = remaining > 0 ? m.openStartCount / remaining : 0;
    out.push(
      issue({
        code: "open_starts",
        severity: start.severity === "critical" ? "warning" : "info",
        title:
          start.severity === "critical"
            ? "Activities have no predecessors"
            : "Some activities lack predecessors",
        message: `${m.openStartCount} of ${remaining} remaining activities (${pct(share)}) have no incoming logic link. Their start dates may drift; the schedule isn't anchored to the start milestone.`,
        fixSuggestion:
          "Add a predecessor link to each open-start activity (typically to project start milestone or upstream design/procurement).",
        tiaImpact: "blocks_propagation",
        count: m.openStartCount,
        magnitude: start.magnitude,
        exampleActivityIds: m.openEndExamples
          .filter((e) => e.kind === "no_predecessor")
          .map((e) => e.activityId),
      })
    );
  }

  return out;
}

function evalNegativeFloat(
  m: ScheduleQualityMetrics,
  rules: ScheduleQualityRules
): ScheduleQualityIssue | null {
  if (m.negativeFloatCount === 0) return null;

  const g = gradeCount(
    m.negativeFloatCount,
    m.remainingActivities,
    rules.negativeFloat
  );
  if (!g) return null;

  if (g.severity === "critical") {
    return issue({
      code: "negative_float",
      severity: "critical",
      title: "Negative float across multiple activities",
      message: `${m.negativeFloatCount} activities have negative total float, meaning the schedule is already in conflict with its constraints. TIA results will over-state impact because the baseline itself is infeasible.`,
      fixSuggestion:
        "Resolve constraint conflicts first — relax SNLT/FNLT constraints, or break long-duration activities. Re-run CPM after each fix.",
      tiaImpact: "over_states_impact",
      count: m.negativeFloatCount,
      magnitude: g.magnitude,
    });
  }
  return issue({
    code: "negative_float",
    severity: "warning",
    title: "Some activities have negative float",
    message: `${m.negativeFloatCount} activities are showing negative total float — typically caused by hard constraints conflicting with logic.`,
    fixSuggestion:
      "Review constraints on activities with negative float; consider replacing them with logic links.",
    tiaImpact: "over_states_impact",
    count: m.negativeFloatCount,
    magnitude: g.magnitude,
  });
}

function evalLogicDensity(
  m: ScheduleQualityMetrics,
  rules: ScheduleQualityRules
): ScheduleQualityIssue | null {
  const cfg = rules.logicDensity;
  if (m.remainingActivities === 0) return null;

  if (m.logicDensity < cfg.minAcceptable) {
    return issue({
      code: "low_logic_density",
      severity: "critical",
      title: "Schedule is under-linked",
      message: `Only ${m.logicDensity.toFixed(2)} links per remaining activity (DCMA-14 expects ~2). Logic is sparse — the critical path is unlikely to reflect real precedence.`,
      fixSuggestion:
        "Add finish-to-start links between obvious sequential work. Aim for 1.5–2.5 links per activity.",
      tiaImpact: "under_states_impact",
      count: m.totalLinks,
      magnitude: ramp(cfg.minAcceptable - m.logicDensity, 0, cfg.minAcceptable),
    });
  }
  if (m.logicDensity < cfg.minHealthy) {
    return issue({
      code: "low_logic_density",
      severity: "warning",
      title: "Logic density below industry norm",
      message: `${m.logicDensity.toFixed(2)} links per activity — below the 1.5 healthy threshold. Schedule may be missing precedence relationships.`,
      fixSuggestion:
        "Inspect activities with only one predecessor or one successor.",
      tiaImpact: "under_states_impact",
      count: m.totalLinks,
      magnitude: ramp(
        cfg.minHealthy - m.logicDensity,
        0,
        cfg.minHealthy - cfg.minAcceptable
      ),
    });
  }
  return null;
}

function evalHardConstraints(
  m: ScheduleQualityMetrics,
  rules: ScheduleQualityRules
): ScheduleQualityIssue | null {
  const cfg = rules.hardConstraints;
  if (m.remainingActivities === 0 || m.hardConstraintCount === 0) return null;

  if (m.hardConstraintPct >= cfg.pctCritical) {
    return issue({
      code: "excessive_hard_constraints",
      severity: "critical",
      title: "Excessive hard constraints",
      message: `${m.hardConstraintCount} work activities (${pct(m.hardConstraintPct)}, contract milestones excluded) carry hard date constraints. Hard constraints break TIA propagation — delays stop at constrained activities instead of pushing the finish.`,
      fixSuggestion:
        "Replace Must-Start-On / Must-Finish-On / Start-No-Earlier-Than constraints with logic links where possible. Reserve hard constraints for genuine contractual milestones.",
      tiaImpact: "blocks_propagation",
      count: m.hardConstraintCount,
      magnitude: ramp(m.hardConstraintPct, cfg.pctCritical, cfg.pctCritical * 4),
    });
  }
  if (m.hardConstraintPct >= cfg.pctWarn) {
    return issue({
      code: "excessive_hard_constraints",
      severity: "warning",
      title: "Hard constraint usage above norm",
      message: `${m.hardConstraintCount} work activities (${pct(m.hardConstraintPct)}, contract milestones excluded) have hard date constraints.`,
      fixSuggestion:
        "Audit hard constraints — most can be replaced with logic links.",
      tiaImpact: "blocks_propagation",
      count: m.hardConstraintCount,
      magnitude: ramp(m.hardConstraintPct, cfg.pctWarn, cfg.pctCritical),
    });
  }
  return null;
}

function evalLongDurations(
  m: ScheduleQualityMetrics,
  rules: ScheduleQualityRules
): ScheduleQualityIssue | null {
  const cfg = rules.longDurations;
  if (m.remainingActivities === 0 || m.longDurationCount === 0) return null;

  if (m.longDurationPct >= cfg.pctCritical) {
    return issue({
      code: "long_duration_activities",
      severity: "warning",
      title: "Many long-duration activities",
      message: `${m.longDurationCount} activities exceed ${cfg.thresholdDays}d (${pct(m.longDurationPct)} of remaining work). Long activities limit TIA granularity — partial impacts can't be modeled cleanly.`,
      fixSuggestion:
        "Break activities longer than 44 working days into milestones-bracketed sub-activities for cleaner impact attribution.",
      tiaImpact: "granularity",
      count: m.longDurationCount,
      magnitude: ramp(m.longDurationPct, cfg.pctCritical, 1),
    });
  }
  if (m.longDurationPct >= cfg.pctWarn) {
    return issue({
      code: "long_duration_activities",
      severity: "info",
      title: "Some activities are long-duration",
      message: `${m.longDurationCount} activities are longer than ${cfg.thresholdDays}d.`,
      fixSuggestion:
        "Consider splitting the longest activities to improve TIA granularity.",
      tiaImpact: "granularity",
      count: m.longDurationCount,
      magnitude: ramp(m.longDurationPct, cfg.pctWarn, cfg.pctCritical),
    });
  }
  return null;
}

function evalCpmPending(
  m: ScheduleQualityMetrics
): ScheduleQualityIssue | null {
  if (m.remainingActivities === 0 || m.floatDataAvailable) return null;
  return issue({
    code: "cpm_pending",
    severity: "info",
    title: "CPM pending — structural checks only",
    message:
      "Float and critical-path data isn't available yet. The grade reflects structural checks (logic density, open ends, constraints, durations) only and will update when CPM completes.",
    fixSuggestion:
      "No action needed — the grade refreshes automatically after CPM runs.",
    tiaImpact: "granularity",
    count: m.remainingActivities,
    // A notice, not a defect — it should barely move the score.
    magnitude: 0,
  });
}

function evalDanglingActivities(
  m: ScheduleQualityMetrics,
  rules: ScheduleQualityRules
): ScheduleQualityIssue | null {
  // "Dangling": high float AND no successor — strong signal of broken logic.
  // We already capture open-end + high-float separately, but the intersection
  // is a much stronger TIA-killer than either alone.
  //
  // CAVEAT: `openEndExamples` is capped at 10 entries (max 5 no-successor)
  // by computeMetrics, so `danglers` is a *sample*, not a population count.
  // Under the old flat rule that still forced a critical on any schedule
  // with one dangler. Scoring it against `remainingActivities` means a
  // large schedule can no longer reach the critical threshold from a
  // 5-item sample — deliberately conservative, since we can't see the true
  // count. Small schedules, where the cap doesn't bite, still go critical.
  // Counting the population properly needs a new metric; see the
  // follow-up task.
  const danglers = m.openEndExamples.filter(
    (e) =>
      e.kind === "no_successor" &&
      e.totalFloat !== null &&
      e.totalFloat > rules.dangling.floatDays
  );
  if (danglers.length === 0) return null;

  const g = gradeCount(danglers.length, m.remainingActivities, rules.dangling);
  if (!g) return null;

  return issue({
    code: "dangling_activities",
    severity: g.severity,
    title: "Activities are dangling (high float + no successor)",
    // "At least" because `danglers` is a capped sample, not a count —
    // stating it as the population would be a number we haven't measured.
    message: `At least ${danglers.length} activities combine more than ${rules.dangling.floatDays}d of float with no successor — the strongest signal of broken logic. TIA on these activities will produce nonsense.`,
    fixSuggestion:
      "These activities almost certainly need successor links. The Open Ends panel lists them — fix in priority order.",
    tiaImpact: "blocks_propagation",
    count: danglers.length,
    magnitude: g.magnitude,
    exampleActivityIds: danglers.map((d) => d.activityId),
  });
}

// ── Aggregate ──────────────────────────────────────────────────────

export function evaluateIssues(
  m: ScheduleQualityMetrics,
  activities: ActivityInput[],
  rules: ScheduleQualityRules
): ScheduleQualityIssue[] {
  const activitiesById = new Map<string, ActivityInput>();
  for (const a of activities) activitiesById.set(a.id, a);

  const issues: ScheduleQualityIssue[] = [];

  // Critical-path coverage is the one check that MISFIRES without CPM
  // data: with every float null, coverage computes as 0% and fires a
  // critical. The other float checks below already self-skip on null
  // floats (maxFloat === null early return, zero counts). So on a
  // pre-CPM draft we swap this check for an info-level "CPM pending"
  // notice and grade on structural checks only.
  if (m.floatDataAvailable) {
    const cpc = evalCriticalPathCoverage(m, rules);
    if (cpc) issues.push(cpc);
  } else {
    const pending = evalCpmPending(m);
    if (pending) issues.push(pending);
  }

  issues.push(...evalFloatDistribution(m, rules, activitiesById));
  issues.push(...evalOpenEnds(m, rules));

  const neg = evalNegativeFloat(m, rules);
  if (neg) issues.push(neg);

  const ld = evalLogicDensity(m, rules);
  if (ld) issues.push(ld);

  const hc = evalHardConstraints(m, rules);
  if (hc) issues.push(hc);

  const lng = evalLongDurations(m, rules);
  if (lng) issues.push(lng);

  const dang = evalDanglingActivities(m, rules);
  if (dang) issues.push(dang);

  // Stable ordering: critical first, then warning, then info, then by code.
  const severityRank: Record<IssueSeverity, number> = {
    critical: 0,
    warning: 1,
    info: 2,
  };
  issues.sort(
    (a, b) =>
      severityRank[a.severity] - severityRank[b.severity] ||
      a.code.localeCompare(b.code)
  );
  return issues;
}

/**
 * The impact range [min, max] each severity can remove from the score.
 *
 * The floors are *stacked*: a severity's minimum impact is never below the
 * severity beneath it can reach at full magnitude. Without that, the score
 * is non-monotonic at every band boundary — a schedule that gets worse
 * scores better. Concretely, with a raw floor of 0.4: 35 open ends is a
 * warning at magnitude ~1 (impact 0.170), while 36 open ends escalates to
 * critical where the magnitude ramp restarts at 0 (impact 0.120), so the
 * worse schedule gained 5 points by crossing the threshold.
 *
 * Stacking the floors makes crossing a threshold monotonic by construction
 * rather than by careful choice of constants, so retuning the weights later
 * can't silently reintroduce the inversion.
 */
function impactBands(
  rules: ScheduleQualityRules
): Record<IssueSeverity, readonly [number, number]> {
  const { critical, warning, info } = rules.severityWeights;
  const f = rules.magnitudeFloor;
  return {
    info: [info * f, info],
    warning: [Math.max(warning * f, info), warning],
    critical: [Math.max(critical * f, warning), critical],
  };
}

/**
 * Turn issues into a 0-100 score.
 *
 * Each issue removes a share of the score still standing:
 *
 *     score = 100 × Π (1 − weight(severity) × scaledMagnitude)
 *
 * Two properties matter, and both were missing from the previous additive
 * version. First, magnitude: an issue that has just crossed its threshold
 * costs `magnitudeFloor` of its weight, one at full saturation costs all of
 * it — so 10 open ends out of 350 no longer costs what 200 out of 350 does.
 * Second, diminishing returns: because each factor multiplies what remains,
 * the fifth issue removes far fewer points than the first, and the score
 * asymptotes toward 0 without ever piling up into a floor where every
 * defective schedule looks identical.
 */
export function scoreFromIssues(
  issues: ScheduleQualityIssue[],
  rules: ScheduleQualityRules
): { score: number; grade: ScheduleQualityGrade } {
  const bands = impactBands(rules);
  let standing = 1;
  for (const i of issues) {
    // Number.isFinite also rejects NaN, which would otherwise poison the
    // whole product and only surface as a contract validation error.
    const magnitude = Number.isFinite(i.magnitude)
      ? Math.min(1, Math.max(0, i.magnitude))
      : 0;
    const [lo, hi] = bands[i.severity];
    standing *= 1 - (lo + (hi - lo) * magnitude);
  }
  const score = Math.round(100 * standing);

  const t = rules.gradeThresholds;
  let grade: ScheduleQualityGrade;
  if (score >= t.A) grade = "A";
  else if (score >= t.B) grade = "B";
  else if (score >= t.C) grade = "C";
  else if (score >= t.D) grade = "D";
  else grade = "F";

  return { score, grade };
}

/**
 * Public entrypoint. Pass activities + dependencies + optional rule
 * overrides; get a fully-formed report.
 */
export function assessScheduleQuality(
  activities: ActivityInput[],
  dependencies: DependencyInput[],
  rules: ScheduleQualityRules = DEFAULT_RULES
): ScheduleQualityReport {
  const metrics = computeMetrics(activities, dependencies);
  const issues = evaluateIssues(metrics, activities, rules);
  const { score, grade } = scoreFromIssues(issues, rules);
  const hasCriticalIssues = issues.some((i) => i.severity === "critical");
  // Three independent conditions, all required:
  //  - Grade A or B.
  //  - No critical issue. Grade alone isn't sufficient: a single critical
  //    that has only just crossed its threshold costs one band's impact,
  //    which still leaves a B. Stamping "reliable enough for an EOT claim"
  //    on a schedule with an open critical — `blocks_propagation`, no less
  //    — is exactly the claim we must not make.
  //  - Float data present: a structural-only (pre-CPM) grade says nothing
  //    about float, and float is what TIA propagates through.
  const tiaReliable =
    (grade === "A" || grade === "B") &&
    !hasCriticalIssues &&
    metrics.floatDataAvailable;

  return {
    score,
    grade,
    issues,
    metrics,
    hasCriticalIssues,
    tiaReliable,
  };
}

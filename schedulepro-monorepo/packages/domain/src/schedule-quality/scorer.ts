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
import { DEFAULT_RULES, type ScheduleQualityRules } from "./rules";
import { computeMetrics } from "./metrics";

const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

// ── Issue helpers ───────────────────────────────────────────────────

function issue(opts: {
  code: IssueCode;
  severity: IssueSeverity;
  title: string;
  message: string;
  fixSuggestion: string;
  tiaImpact: ScheduleQualityIssue["tiaImpact"];
  count: number;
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
        exampleActivityIds: examples,
      })
    );
  }

  // Single-activity max float
  if (m.maxFloat >= cfg.maxFloatCriticalDays) {
    const example = findActivityWithFloat(activitiesById, m.maxFloat);
    out.push(
      issue({
        code: "extreme_max_float",
        severity: "critical",
        title: "Extreme single-activity float",
        message: `Highest activity float is ${m.maxFloat} working days — that's roughly ${(m.maxFloat / 250).toFixed(1)} years of slack on a single activity. Almost certainly a structural defect rather than a real planning buffer.`,
        fixSuggestion:
          "Inspect the highest-float activity. If it's missing successors, link it to the next dependent activity or to the project finish milestone.",
        tiaImpact: "blocks_propagation",
        count: 1,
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

  if (m.openFinishCount >= cfg.finishCriticalCount) {
    out.push(
      issue({
        code: "open_ends",
        severity: "critical",
        title: "Activities have no successors (open ends)",
        message: `${m.openFinishCount} activities have no outgoing logic link. Their finish dates are indeterminate — TIA cannot propagate impact through them.`,
        fixSuggestion:
          "Add a successor link to each open-end activity (typically to the project finish milestone or the next dependent activity). The Quality panel lists them with one-click jumps.",
        tiaImpact: "blocks_propagation",
        count: m.openFinishCount,
        exampleActivityIds: m.openEndExamples
          .filter((e) => e.kind === "no_successor")
          .map((e) => e.activityId),
      })
    );
  } else if (m.openFinishCount >= cfg.finishWarnCount) {
    out.push(
      issue({
        code: "open_ends",
        severity: "warning",
        title: "A few activities have no successors",
        message: `${m.openFinishCount} non-milestone activities have no outgoing link. Even one open end can leave a chunk of work disconnected from the project finish.`,
        fixSuggestion:
          "Review the Open Ends list and add successor links where appropriate.",
        tiaImpact: "blocks_propagation",
        count: m.openFinishCount,
        exampleActivityIds: m.openEndExamples
          .filter((e) => e.kind === "no_successor")
          .map((e) => e.activityId),
      })
    );
  }

  if (m.openStartCount >= cfg.startCriticalCount) {
    out.push(
      issue({
        code: "open_starts",
        severity: "warning",
        title: "Activities have no predecessors",
        message: `${m.openStartCount} activities have no incoming logic link. Their start dates may drift; the schedule isn't anchored to the start milestone.`,
        fixSuggestion:
          "Add a predecessor link to each open-start activity (typically to project start milestone or upstream design/procurement).",
        tiaImpact: "blocks_propagation",
        count: m.openStartCount,
        exampleActivityIds: m.openEndExamples
          .filter((e) => e.kind === "no_predecessor")
          .map((e) => e.activityId),
      })
    );
  } else if (m.openStartCount >= cfg.startWarnCount) {
    out.push(
      issue({
        code: "open_starts",
        severity: "info",
        title: "Some activities lack predecessors",
        message: `${m.openStartCount} activities have no incoming link.`,
        fixSuggestion: "Verify start dates are properly anchored.",
        tiaImpact: "blocks_propagation",
        count: m.openStartCount,
      })
    );
  }

  return out;
}

function evalNegativeFloat(
  m: ScheduleQualityMetrics,
  rules: ScheduleQualityRules
): ScheduleQualityIssue | null {
  const cfg = rules.negativeFloat;
  if (m.negativeFloatCount === 0) return null;

  if (m.negativeFloatCount >= cfg.criticalCount) {
    return issue({
      code: "negative_float",
      severity: "critical",
      title: "Negative float across multiple activities",
      message: `${m.negativeFloatCount} activities have negative total float, meaning the schedule is already in conflict with its constraints. TIA results will over-state impact because the baseline itself is infeasible.`,
      fixSuggestion:
        "Resolve constraint conflicts first — relax SNLT/FNLT constraints, or break long-duration activities. Re-run CPM after each fix.",
      tiaImpact: "over_states_impact",
      count: m.negativeFloatCount,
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
  });
}

function evalDanglingActivities(
  m: ScheduleQualityMetrics
): ScheduleQualityIssue | null {
  // "Dangling": high float AND no successor — strong signal of broken logic.
  // We already capture open-end + high-float separately, but the intersection
  // is a much stronger TIA-killer than either alone.
  const danglers = m.openEndExamples.filter(
    (e) =>
      e.kind === "no_successor" &&
      e.totalFloat !== null &&
      e.totalFloat > 100
  );
  if (danglers.length === 0) return null;

  return issue({
    code: "dangling_activities",
    severity: "critical",
    title: "Activities are dangling (high float + no successor)",
    message: `${danglers.length} activities combine high float with no successor — the strongest signal of broken logic. TIA on these activities will produce nonsense.`,
    fixSuggestion:
      "These activities almost certainly need successor links. The Open Ends panel lists them — fix in priority order.",
    tiaImpact: "blocks_propagation",
    count: danglers.length,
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

  const dang = evalDanglingActivities(m);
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

export function scoreFromIssues(
  issues: ScheduleQualityIssue[],
  rules: ScheduleQualityRules
): { score: number; grade: ScheduleQualityGrade } {
  let score = 100;
  for (const i of issues) {
    score -= rules.deductions[i.severity];
  }
  if (score < 0) score = 0;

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
  // Never claim TIA-reliable from a structural-only (pre-CPM) grade —
  // float data is exactly what TIA propagates through.
  const tiaReliable =
    (grade === "A" || grade === "B") && metrics.floatDataAvailable;

  return {
    score,
    grade,
    issues,
    metrics,
    hasCriticalIssues,
    tiaReliable,
  };
}

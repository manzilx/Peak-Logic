#!/usr/bin/env node --import tsx --no-warnings=ExperimentalWarning
/**
 * One-off CLI: parse a Primavera P6 XER file, run the schedule-quality
 * assessment defined in @schedulepro/domain, and print a concise report
 * plus an "actionable fixes" plan.
 *
 *   pnpm dlx tsx scripts/check-xer-quality.mts <path-to-xer>
 *
 * No DB needed. Useful for sanity-checking files before import or for
 * answering "is this XER clean enough for an EOT TIA?".
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve, basename } from "node:path";

import {
  assessScheduleQuality,
  type ActivityInput,
  type DependencyInput,
} from "../packages/domain/src/schedule-quality/index.ts";

// ── XER parsing ──────────────────────────────────────────────────

interface XerSection {
  fields: string[];
  rows: string[][];
}

/**
 * Parse an XER file into a `{ sectionName -> { fields, rows } }` map.
 * XER format: tab-separated. `%T` introduces a section, `%F` the field
 * names, `%R` is a data row. Anything else (comments, the file header)
 * is ignored.
 */
function parseXer(text: string): Record<string, XerSection> {
  const sections: Record<string, XerSection> = {};
  let current: { name: string; section: XerSection } | null = null;

  // XER text isn't always UTF-8 on Windows-edited files; handle BOM.
  const cleaned = text.replace(/^﻿/, "");

  for (const rawLine of cleaned.split(/\r?\n/)) {
    if (!rawLine) continue;
    const fields = rawLine.split("\t");
    const tag = fields[0];

    if (tag === "%T") {
      const name = fields[1];
      sections[name] = { fields: [], rows: [] };
      current = { name, section: sections[name] };
    } else if (tag === "%F" && current) {
      // The first field of a %F row is "%F" itself — skip it.
      current.section.fields = fields.slice(1);
    } else if (tag === "%R" && current) {
      // Same skip for %R — first column is the literal "%R".
      current.section.rows.push(fields.slice(1));
    }
  }
  return sections;
}

// ── Mapping helpers ──────────────────────────────────────────────

const TASK_TYPE_MAP: Record<string, ActivityInput["activityType"]> = {
  TT_Task: "task",
  TT_Mile: "milestone",
  TT_FinMile: "milestone",
  TT_RsrcMile: "milestone",
  TT_LOE: "loe",
  TT_WBS: "summary",
};

const STATUS_MAP: Record<string, ActivityInput["status"]> = {
  TK_NotStart: "not_started",
  TK_Active: "in_progress",
  TK_Complete: "complete",
};

const CONSTRAINT_MAP: Record<string, ActivityInput["constraintType"]> = {
  CS_MEO: "asap",
  CS_MEOA: "asap",
  CS_MEOB: "asap",
  CS_ALAP: "alap",
  CS_MSO: "snet",
  CS_MSOA: "snet",
  CS_MSOB: "snet",
  CS_MEOAONLY: "snlt",
  CS_MEOBONLY: "fnet",
  CS_MUSTSTART: "mso",
  CS_MUSTFINISH: "mfo",
};

/**
 * Convert XER activities + dependencies to the shape `assessScheduleQuality`
 * expects. Float comes out of XER in hours; we convert to working days
 * using the file's most common calendar hours_per_day (default 8h).
 */
function buildInputs(
  sections: Record<string, XerSection>,
  hoursPerDay: number
): { activities: ActivityInput[]; dependencies: DependencyInput[] } {
  const taskSection = sections["TASK"];
  const predSection = sections["TASKPRED"];
  if (!taskSection) throw new Error("XER has no TASK section");

  const fi = (col: string) => {
    const i = taskSection.fields.indexOf(col);
    if (i < 0) throw new Error(`TASK section missing field "${col}"`);
    return i;
  };

  const tFinish = fi("task_id");
  const tCode = fi("task_code");
  const tName = fi("task_name");
  const tType = fi("task_type");
  const tStatus = fi("status_code");
  const tFloat = fi("total_float_hr_cnt");
  const tDuration = fi("target_drtn_hr_cnt");
  const tCstr = fi("cstr_type");

  const activities: ActivityInput[] = taskSection.rows.map((row) => {
    const floatHr = parseFloat(row[tFloat] || "0");
    const totalFloat = isFinite(floatHr) ? Math.round(floatHr / hoursPerDay) : null;

    const drtnHr = parseFloat(row[tDuration] || "0");
    const duration = isFinite(drtnHr) ? Math.round(drtnHr / hoursPerDay) : 0;

    const taskType = TASK_TYPE_MAP[row[tType]] ?? "task";
    const status = STATUS_MAP[row[tStatus]] ?? "not_started";

    return {
      id: row[tFinish],
      code: row[tCode],
      name: row[tName] || row[tCode],
      duration: taskType === "milestone" ? 0 : duration,
      // XER carries no "isCritical" column directly. We infer: any
      // remaining activity with total_float ≤ 0 is critical. Completed
      // activities are excluded from the analysis anyway.
      isCritical:
        totalFloat !== null &&
        totalFloat <= 0 &&
        status !== "complete",
      totalFloat,
      status,
      activityType: taskType,
      constraintType: CONSTRAINT_MAP[row[tCstr]] ?? null,
    };
  });

  let dependencies: DependencyInput[] = [];
  if (predSection) {
    const pi = (col: string) => {
      const i = predSection.fields.indexOf(col);
      if (i < 0) throw new Error(`TASKPRED missing field "${col}"`);
      return i;
    };
    const succCol = pi("task_id"); // XER convention: task_id is the SUCCESSOR
    const predCol = pi("pred_task_id");
    dependencies = predSection.rows.map((row) => ({
      predecessorId: row[predCol],
      successorId: row[succCol],
    }));
  }

  return { activities, dependencies };
}

/**
 * Pick the hours_per_day to use for float→day conversion. We read each
 * CALENDAR row's `clndr_data` (a P6-encoded blob) and pull the
 * `daHrCnt(NN)` token; fall back to 8h.
 */
function detectHoursPerDay(sections: Record<string, XerSection>): number {
  const cal = sections["CALENDAR"];
  if (!cal || cal.rows.length === 0) return 8;
  const dataIdx = cal.fields.indexOf("clndr_data");
  if (dataIdx < 0) return 8;
  for (const row of cal.rows) {
    const blob = row[dataIdx] || "";
    const m = blob.match(/daHrCnt\(([0-9.]+)\)/);
    if (m) {
      const n = parseFloat(m[1]);
      if (n > 0 && n <= 24) return n;
    }
  }
  return 8;
}

// ── Reporter ─────────────────────────────────────────────────────

function fmt(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  return Number.isInteger(n) ? `${n}` : n.toFixed(1);
}

function printReport(
  filePath: string,
  activities: ActivityInput[],
  dependencies: DependencyInput[],
  hoursPerDay: number
) {
  const report = assessScheduleQuality(activities, dependencies);

  const m = report.metrics;
  const completed = activities.filter((a) => a.status === "complete").length;

  console.log();
  console.log("═".repeat(78));
  console.log(`Schedule Quality Report: ${basename(filePath)}`);
  console.log(`Calendar: ${hoursPerDay}h/day`);
  console.log("═".repeat(78));
  console.log();
  console.log(`Score:              ${report.score}/100  (grade ${report.grade})`);
  console.log(`TIA-reliable:       ${report.tiaReliable ? "yes" : "NO"}`);
  console.log(`Critical issues:    ${report.hasCriticalIssues ? "yes" : "no"}`);
  console.log();
  console.log(`Activities:         ${activities.length} total · ${completed} done · ${m.remainingActivities} remaining`);
  console.log(`Critical path:      ${m.criticalActivities} of ${m.remainingActivities} remaining (${(m.criticalPathCoverage * 100).toFixed(1)}%)`);
  console.log(`Logic density:      ${m.logicDensity.toFixed(2)} links/activity (${m.totalLinks} total)`);
  console.log(`Float spread:       max ${fmt(m.maxFloat)}d, median ${fmt(m.medianFloat)}d, avg ${fmt(m.averageFloat)}d`);
  console.log(`Open ends:          ${m.openFinishCount} no-successor, ${m.openStartCount} no-predecessor`);
  console.log(`Hard constraints:   ${m.hardConstraintCount} (${(m.hardConstraintPct * 100).toFixed(1)}%)`);
  console.log(`Long durations:     ${m.longDurationCount} (${(m.longDurationPct * 100).toFixed(1)}%)`);
  console.log(`Negative float:     ${m.negativeFloatCount}`);
  console.log();

  console.log("Float distribution");
  console.log("─".repeat(78));
  for (const b of m.floatDistribution) {
    const bar =
      b.count === 0
        ? ""
        : "█".repeat(Math.max(1, Math.round((b.count / Math.max(...m.floatDistribution.map((x) => x.count))) * 30)));
    console.log(
      `  ${b.label.padEnd(28)} ${String(b.count).padStart(4)}  ${bar}`
    );
  }
  console.log();

  if (report.issues.length === 0) {
    console.log("✓ No quality issues detected. Schedule is TIA-ready.");
  } else {
    console.log(`Issues detected (${report.issues.length})`);
    console.log("─".repeat(78));
    for (const issue of report.issues) {
      const sevLabel =
        issue.severity === "critical"
          ? "CRITICAL"
          : issue.severity === "warning"
            ? "WARNING "
            : "INFO    ";
      console.log();
      console.log(`  [${sevLabel}] ${issue.title}  (count: ${issue.count})`);
      console.log(`            ${issue.message}`);
      console.log(`    Fix:    ${issue.fixSuggestion}`);
      console.log(`    Effect: ${issue.tiaImpact.replace(/_/g, " ")}`);
      if (issue.exampleActivityIds.length > 0) {
        const examples = issue.exampleActivityIds
          .map((id) => activities.find((a) => a.id === id)?.code ?? id)
          .join(", ");
        console.log(`    Sample activity codes: ${examples}`);
      }
    }
  }

  if (m.openEndExamples.length > 0) {
    console.log();
    console.log("Open-end / Open-start examples");
    console.log("─".repeat(78));
    for (const e of m.openEndExamples) {
      const code = activities.find((a) => a.id === e.activityId)?.code ?? e.activityId;
      console.log(
        `  ${code.padEnd(15)} ${(e.name ?? "").slice(0, 40).padEnd(40)} float=${fmt(e.totalFloat)}d  ${e.kind}`
      );
    }
  }

  return report;
}

// ── Fixer (open-end auto-link to project finish) ─────────────────

interface ProposedFix {
  description: string;
  newDependencies: DependencyInput[];
}

/**
 * Mirror of api/schedule-quality.service.ts#fixOpenEnds — pick the
 * project-finish milestone (latest finish-date task whose name/type
 * looks like "finish") and link every other open-end activity to it
 * with FS+0. This is the same fix the web "Auto-fix" button applies.
 */
function proposeOpenEndFix(
  activities: ActivityInput[],
  dependencies: DependencyInput[]
): ProposedFix | null {
  // Same regex as packages/domain/src/schedule-quality/metrics.ts.
  const FINISH_NAME =
    /(\bfinish|\bcompletion|\bproject\s*end|\bend\s*of\b|\bhandover\b|\btaking[\s-]*over\b|\bprovisional\s+acceptance\b|\bfinal\s+acceptance\b|\bsubstantial\s+completion\b|\bcommercial\s+operation\b|\bcod\b|\bpoh\b)/i;

  // Re-derive successor counts from the dep list (don't trust report's
  // open-end counts here because we may have to act on activities that
  // weren't in the top-5 examples list).
  const successorCount = new Map<string, number>();
  for (const d of dependencies) {
    successorCount.set(
      d.predecessorId,
      (successorCount.get(d.predecessorId) ?? 0) + 1
    );
  }

  // Eligible "remaining work" only — skip already-complete activities
  // because retrofitting links to them changes nothing.
  const remaining = activities.filter((a) => a.status !== "complete");
  const remainingIds = new Set(remaining.map((a) => a.id));

  // Pick the project-finish milestone. When there are multiple
  // candidates whose name matches FINISH_NAME (e.g. both "Mechanical
  // Completion" and "Project Handover" match), prefer the one that
  // already has zero successors — that's the genuine terminal node.
  // Falling back to the last candidate by file order.
  const milestones = remaining.filter((a) => a.activityType === "milestone");
  const finishCandidates = milestones.filter((a) => FINISH_NAME.test(a.name));
  const terminalCandidates = finishCandidates.filter(
    (a) => (successorCount.get(a.id) ?? 0) === 0
  );
  const finish =
    terminalCandidates[terminalCandidates.length - 1] ??
    finishCandidates[finishCandidates.length - 1] ??
    milestones[milestones.length - 1] ??
    remaining[remaining.length - 1];

  if (!finish) return null;

  const openEnds = remaining.filter(
    (a) =>
      a.id !== finish.id &&
      remainingIds.has(a.id) &&
      (successorCount.get(a.id) ?? 0) === 0 &&
      // Don't propose linking other matched-name finish candidates to
      // the chosen finish — they're typically intermediate "Mechanical
      // Completion" milestones that already feed into the handover.
      !FINISH_NAME.test(a.name)
  );

  if (openEnds.length === 0) return null;

  const newDependencies: DependencyInput[] = openEnds.map((a) => ({
    predecessorId: a.id,
    successorId: finish.id,
  }));

  return {
    description: `Link ${openEnds.length} open-end activities to project-finish milestone "${finish.code} ${finish.name}" with FS+0`,
    newDependencies,
  };
}

// ── XER writer (apply the fix) ───────────────────────────────────

/**
 * Emit a corrected XER. We append new TASKPRED rows for the proposed
 * fixes — every other section is preserved verbatim. The corrected XER
 * is written to `<original>.fixed.xer` so the caller can re-import or
 * diff.
 */
function emitFixedXer(
  originalText: string,
  newDeps: DependencyInput[],
  outPath: string,
  taskRows: string[][],
  taskFields: string[]
) {
  // Generate new task_pred_id values. The XER convention seems to use
  // 400000-series IDs starting from the highest existing id + 1.
  const sections = parseXer(originalText);
  const predSection = sections["TASKPRED"];
  if (!predSection) {
    throw new Error("Cannot apply fix: TASKPRED section missing.");
  }
  const idIdx = predSection.fields.indexOf("task_pred_id");
  let nextId = 400000;
  for (const row of predSection.rows) {
    const id = parseInt(row[idIdx] || "0", 10);
    if (id >= nextId) nextId = id + 1;
  }

  // Pull proj_id from any task row so the new TASKPRED rows are valid.
  const projIdIdx = taskFields.indexOf("proj_id");
  const projId = taskRows[0]?.[projIdIdx] ?? "9201";

  // Build the synthetic %R rows with the same field order TASKPRED uses.
  const buildRow = (predId: string, succId: string): string => {
    const cells = predSection.fields.map((field) => {
      switch (field) {
        case "task_pred_id":
          return String(nextId++);
        case "task_id":
          return succId;
        case "pred_task_id":
          return predId;
        case "proj_id":
        case "pred_proj_id":
          return projId;
        case "pred_type":
          return "PR_FS";
        case "lag_hr_cnt":
          return "0";
        default:
          return "";
      }
    });
    return ["%R", ...cells].join("\t");
  };

  const newRowLines = newDeps.map((d) =>
    buildRow(d.predecessorId, d.successorId)
  );

  // Splice the new rows into the file right after the last existing
  // TASKPRED %R row. Doing it this way (rather than fully re-emitting)
  // keeps every byte of the original file intact, which matters for P6
  // round-tripping (xerparser libraries are picky).
  const lines = originalText.split(/\r?\n/);
  // Find the last %R line within the TASKPRED section.
  let inTaskpred = false;
  let lastTaskpredR = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === "%T\tTASKPRED") {
      inTaskpred = true;
      continue;
    }
    if (line.startsWith("%T\t")) {
      inTaskpred = false;
      continue;
    }
    if (inTaskpred && line.startsWith("%R\t")) {
      lastTaskpredR = i;
    }
  }
  if (lastTaskpredR < 0) {
    throw new Error("Could not locate TASKPRED rows for splice.");
  }

  const fixed = [
    ...lines.slice(0, lastTaskpredR + 1),
    ...newRowLines,
    ...lines.slice(lastTaskpredR + 1),
  ].join("\n");

  writeFileSync(outPath, fixed, "utf-8");
}

// ── Main ─────────────────────────────────────────────────────────

function main() {
  const inPath = process.argv[2];
  if (!inPath) {
    console.error("Usage: tsx scripts/check-xer-quality.mts <path-to-xer> [--fix]");
    process.exit(1);
  }
  const applyFix = process.argv.includes("--fix");
  const absolute = resolve(inPath);
  const text = readFileSync(absolute, "utf-8");
  const sections = parseXer(text);
  const hoursPerDay = detectHoursPerDay(sections);
  const { activities, dependencies } = buildInputs(sections, hoursPerDay);

  const before = printReport(absolute, activities, dependencies, hoursPerDay);

  // Always show the proposed open-end fix, but only write a new XER
  // when --fix is passed.
  const proposed = proposeOpenEndFix(activities, dependencies);
  if (proposed) {
    console.log();
    console.log("Proposed fix");
    console.log("─".repeat(78));
    console.log(`  ${proposed.description}`);
    console.log(`  Adds ${proposed.newDependencies.length} new FS dependencies.`);

    // Project the post-fix score so the user sees what the fix buys.
    const projected = assessScheduleQuality(activities, [
      ...dependencies,
      ...proposed.newDependencies,
    ]);
    console.log(
      `  Projected score after fix: ${projected.score}/100 (grade ${projected.grade}, tiaReliable=${projected.tiaReliable})`
    );
    if (applyFix) {
      const taskSection = sections["TASK"];
      const outPath = absolute.replace(/\.xer$/i, ".fixed.xer");
      emitFixedXer(
        text,
        proposed.newDependencies,
        outPath,
        taskSection.rows,
        taskSection.fields
      );
      console.log(`  Wrote corrected file: ${outPath}`);
    } else {
      console.log("  Pass --fix to write a corrected .xer alongside the original.");
    }
  }

  // Exit code mirrors the gate: 0 if TIA-reliable, 1 if not.
  process.exit(before.tiaReliable ? 0 : 1);
}

main();

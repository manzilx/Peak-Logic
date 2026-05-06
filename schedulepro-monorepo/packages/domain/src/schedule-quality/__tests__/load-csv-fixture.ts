/**
 * Tiny CSV reader for the hydro_power_project fixtures.
 *
 * Why bespoke: the fixtures use double-quote-wrapped fields with embedded
 * commas (activity names like "Project mobilization, kickoff..."), but
 * we don't want to add a CSV library to the domain package just for tests.
 * The reader handles enough of RFC 4180 for these files: quoted strings
 * with escaped doubled quotes, no multiline records.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import type { ActivityInput, DependencyInput } from "../types";

const HERE = dirname(fileURLToPath(import.meta.url));

function parseLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function readCsv(path: string): { header: string[]; rows: string[][] } {
  const raw = readFileSync(path, "utf-8");
  const lines = raw.split(/\r?\n/).filter((l) => l.length > 0);
  const header = parseLine(lines[0]);
  const rows = lines.slice(1).map(parseLine);
  return { header, rows };
}

/**
 * Load the hydro_power_project_epc fixtures (220 activities, ~335 deps).
 *
 * The CSVs match the FIXED, fully-linked version of the schedule —
 * tests can therefore assert "this should be reliable for TIA". For the
 * pre-linkage scenario we produce a degraded version on the fly by
 * dropping relationships.
 */
export function loadHydroFixture(): {
  activities: ActivityInput[];
  dependencies: DependencyInput[];
} {
  const taskCsv = readCsv(resolve(HERE, "fixtures-data/hydro-task-float.csv"));
  const relCsv = readCsv(
    resolve(HERE, "fixtures-data/hydro-relationships.csv")
  );

  const idx = (header: string[], col: string) => {
    const i = header.indexOf(col);
    if (i < 0) throw new Error(`Missing CSV column "${col}"`);
    return i;
  };

  const tIdCol = idx(taskCsv.header, "activity_id");
  const tNameCol = idx(taskCsv.header, "activity_name");
  const tEsCol = idx(taskCsv.header, "early_start");
  const tEfCol = idx(taskCsv.header, "early_finish");
  const tFloatCol = idx(taskCsv.header, "total_float_days");
  const tCritCol = idx(taskCsv.header, "critical");
  const tPhaseCol = idx(taskCsv.header, "phase_code");

  // Working-day duration ≈ EF - ES + 1 (calendar-day proxy is fine for
  // the schedule-quality long-duration metric — DCMA-14 uses calendar
  // days too on most projects).
  const dayDiff = (a: string, b: string): number => {
    if (!a || !b) return 0;
    const da = new Date(a).getTime();
    const db = new Date(b).getTime();
    if (isNaN(da) || isNaN(db)) return 0;
    return Math.max(0, Math.round((db - da) / 86400000));
  };

  const activities: ActivityInput[] = taskCsv.rows.map((r) => {
    const dur = dayDiff(r[tEsCol], r[tEfCol]);
    const isMilestone = (r[tPhaseCol] ?? "").toUpperCase() === "MILE";
    return {
      id: r[tIdCol],
      code: r[tIdCol],
      name: r[tNameCol],
      duration: isMilestone ? 0 : Math.max(1, dur),
      totalFloat: parseInt(r[tFloatCol] ?? "0", 10) || 0,
      isCritical: (r[tCritCol] ?? "").toUpperCase() === "Y",
      status: "not_started",
      activityType: isMilestone ? "milestone" : "task",
    };
  });

  const sIdCol = idx(relCsv.header, "successor_activity_id");
  const pIdCol = idx(relCsv.header, "predecessor_activity_id");
  const dependencies: DependencyInput[] = relCsv.rows
    .filter((r) => r[pIdCol] && r[sIdCol])
    .map((r) => ({
      predecessorId: r[pIdCol],
      successorId: r[sIdCol],
    }));

  return { activities, dependencies };
}

/**
 * Strip almost all relationships to mimic a pre-linkage XER.
 * Keeps just the chain through MS milestones (a typical "we set up the
 * milestones first, then forgot to link the work") so we end up with a
 * single critical chain and ~95% of the schedule floating.
 */
export function degradeFixtureToPrelinkage(input: {
  activities: ActivityInput[];
  dependencies: DependencyInput[];
}): { activities: ActivityInput[]; dependencies: DependencyInput[] } {
  const { activities, dependencies } = input;
  const milestoneIds = new Set(
    activities
      .filter((a) => a.activityType === "milestone")
      .map((a) => a.id)
  );

  // Keep only milestone-to-milestone links — typical pre-linkage shape.
  const keptDeps = dependencies.filter(
    (d) => milestoneIds.has(d.predecessorId) && milestoneIds.has(d.successorId)
  );

  // Recompute float to mimic pre-linkage CPM output: every activity
  // EXCEPT those on the milestone chain becomes high-float (250-700d).
  const onChain = new Set<string>(milestoneIds);
  const degradedActivities: ActivityInput[] = activities.map((a, idx) => {
    const onCriticalChain = onChain.has(a.id);
    const fakeFloat = onCriticalChain ? 0 : 250 + ((idx * 13) % 500);
    return {
      ...a,
      isCritical: onCriticalChain,
      totalFloat: fakeFloat,
    };
  });

  return {
    activities: degradedActivities,
    dependencies: keptDeps,
  };
}

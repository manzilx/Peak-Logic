import type { GeneratedSchedule } from "./pipeline";
import type { GenActivity, GenDependency, GenWbsNode } from "./stage-schemas";

/**
 * Structural diff between two schedules, keyed by activity code and
 * dependency pair. Powers the copilot's pending-change preview card:
 * the diff is computed from the ACTUAL before/after schedules (after
 * applyRefineOps + validateAndRepair), never from the raw ops list —
 * repairs can rename duplicate codes or drop edges, and the preview
 * must show exactly what Apply will produce.
 */

export type ActivityField =
  | "name"
  | "duration"
  | "wbsCode"
  | "activityType"
  | "responsibility"
  | "constraintType"
  | "constraintDate"
  | "description";

export interface ActivityChange {
  kind: "added" | "removed" | "modified";
  code: string;
  before?: GenActivity;
  after?: GenActivity;
  /** Only for kind === "modified". */
  changedFields?: ActivityField[];
}

export interface DependencyChange {
  kind: "added" | "removed" | "modified";
  /** `${predecessorCode}→${successorCode}` */
  key: string;
  before?: GenDependency;
  after?: GenDependency;
}

export interface ScheduleDiff {
  activities: ActivityChange[];
  dependencies: DependencyChange[];
  wbsAdded: GenWbsNode[];
  counts: {
    actAdded: number;
    actModified: number;
    actRemoved: number;
    depAdded: number;
    depModified: number;
    depRemoved: number;
  };
  isEmpty: boolean;
}

const ACTIVITY_FIELDS: ActivityField[] = [
  "name",
  "duration",
  "wbsCode",
  "activityType",
  "responsibility",
  "constraintType",
  "constraintDate",
  "description",
];

/** Treat null and undefined as the same "unset" state when diffing
 *  optional rich fields — a round-trip must not read as a change. */
function fieldChanged(b: GenActivity, a: GenActivity, f: ActivityField): boolean {
  const bv = b[f] ?? undefined;
  const av = a[f] ?? undefined;
  return bv !== av;
}

function depKey(d: GenDependency): string {
  return `${d.predecessorCode}→${d.successorCode}`;
}

export function diffSchedules(
  before: GeneratedSchedule,
  after: GeneratedSchedule
): ScheduleDiff {
  const beforeActs = new Map(before.activities.map((a) => [a.code, a]));
  const afterActs = new Map(after.activities.map((a) => [a.code, a]));

  const activities: ActivityChange[] = [];
  for (const [code, b] of beforeActs) {
    const a = afterActs.get(code);
    if (!a) {
      activities.push({ kind: "removed", code, before: b });
      continue;
    }
    const changedFields = ACTIVITY_FIELDS.filter((f) => fieldChanged(b, a, f));
    if (changedFields.length > 0) {
      activities.push({ kind: "modified", code, before: b, after: a, changedFields });
    }
  }
  for (const [code, a] of afterActs) {
    if (!beforeActs.has(code)) {
      activities.push({ kind: "added", code, after: a });
    }
  }

  const beforeDeps = new Map(before.dependencies.map((d) => [depKey(d), d]));
  const afterDeps = new Map(after.dependencies.map((d) => [depKey(d), d]));

  const dependencies: DependencyChange[] = [];
  for (const [key, b] of beforeDeps) {
    const a = afterDeps.get(key);
    if (!a) {
      dependencies.push({ kind: "removed", key, before: b });
      continue;
    }
    if (b.depType !== a.depType || b.lag !== a.lag) {
      dependencies.push({ kind: "modified", key, before: b, after: a });
    }
  }
  for (const [key, a] of afterDeps) {
    if (!beforeDeps.has(key)) {
      dependencies.push({ kind: "added", key, after: a });
    }
  }

  const beforeWbs = new Set(before.wbs.map((w) => w.code));
  const wbsAdded = after.wbs.filter((w) => !beforeWbs.has(w.code));

  const counts = {
    actAdded: activities.filter((c) => c.kind === "added").length,
    actModified: activities.filter((c) => c.kind === "modified").length,
    actRemoved: activities.filter((c) => c.kind === "removed").length,
    depAdded: dependencies.filter((c) => c.kind === "added").length,
    depModified: dependencies.filter((c) => c.kind === "modified").length,
    depRemoved: dependencies.filter((c) => c.kind === "removed").length,
  };

  return {
    activities,
    dependencies,
    wbsAdded,
    counts,
    isEmpty:
      activities.length === 0 &&
      dependencies.length === 0 &&
      wbsAdded.length === 0,
  };
}

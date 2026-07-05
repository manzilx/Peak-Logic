import type {
  InstantiatedActivity,
  InstantiatedDependency,
} from "@schedulepro/domain";

import type { GeneratedSchedule } from "./pipeline";

/**
 * Type bridges between Build Studio's Instantiated* schedule and the
 * refine pipeline's Gen* schedule.
 *
 * Precedence on the way back (fromGenSchedule) is GEN-WINS with
 * prev-fallback, using null/undefined to distinguish intent:
 *   - undefined  = the ops never touched the field → keep prev
 *   - null       = a clearing op (set_constraint null) → clear it
 *   - a value    = an op set it → take it
 * Get this wrong and either copilot field edits silently revert, or
 * untouched fields get wiped on every refine round-trip.
 */

export function toGenSchedule(
  activities: InstantiatedActivity[],
  dependencies: InstantiatedDependency[]
): GeneratedSchedule {
  const wbsCodes = [...new Set(activities.map((a) => a.wbsCode))];
  return {
    wbs: wbsCodes.map((code) => ({ code, name: code, parentCode: null })),
    activities: activities.map((a) => ({
      code: a.code,
      name: a.name,
      wbsCode: a.wbsCode,
      duration: a.duration,
      // Refine schema only knows task|milestone; LOE/summary are
      // treated as tasks for the chat round-trip (rare in templates).
      activityType:
        a.activityType === "milestone" ? ("milestone" as const) : ("task" as const),
      responsibility: a.responsibility,
      constraintType: a.constraintType,
      constraintDate: a.constraintDate,
      description: a.description,
    })),
    dependencies: dependencies.map((d) => ({
      predecessorCode: d.predecessorCode,
      successorCode: d.successorCode,
      depType: d.type.toUpperCase() as "FS" | "SS" | "FF" | "SF",
      lag: d.lagDays,
    })),
  };
}

/**
 * Map manual editor/inspector edits (Instantiated form) back into Gen
 * form while PRESERVING the schedule's real WBS tree. Plain
 * toGenSchedule synthesizes a flat WBS (name=code, parent=null) from
 * activity wbsCodes — using it directly for a table edit would silently
 * flatten the generator's WBS names and parents. Here the previous
 * schedule's wbs nodes are kept verbatim; only genuinely new wbsCodes
 * get a flat placeholder node.
 */
export function applyInstantiatedEdits(
  prev: GeneratedSchedule,
  activities: InstantiatedActivity[],
  dependencies: InstantiatedDependency[]
): GeneratedSchedule {
  const mapped = toGenSchedule(activities, dependencies);
  const known = new Set(prev.wbs.map((w) => w.code));
  return {
    wbs: [...prev.wbs, ...mapped.wbs.filter((w) => !known.has(w.code))],
    activities: mapped.activities,
    dependencies: mapped.dependencies,
  };
}

/**
 * SEMANTIC equality for schedules — the editor's debounced apply fires
 * once on mount with unchanged state, and without this guard that echo
 * becomes a new schedule identity that re-triggers CPM, draft save,
 * and copilot pending-proposal recompute.
 *
 * Field-wise (not JSON) because the Gen→Instantiated→Gen round trip
 * normalizes optional fields: responsibility undefined ≡ "contractor"
 * (the domain default) and constraint null ≡ undefined. A mount echo
 * must compare equal despite those normalizations or the guard is
 * useless on pipeline-generated schedules.
 */
export function genSchedulesEqual(
  a: GeneratedSchedule,
  b: GeneratedSchedule
): boolean {
  if (
    a.wbs.length !== b.wbs.length ||
    a.activities.length !== b.activities.length ||
    a.dependencies.length !== b.dependencies.length
  ) {
    return false;
  }
  for (let i = 0; i < a.wbs.length; i += 1) {
    const x = a.wbs[i];
    const y = b.wbs[i];
    if (x.code !== y.code || x.name !== y.name || x.parentCode !== y.parentCode) {
      return false;
    }
  }
  const norm = {
    resp: (v: string | undefined) => v ?? "contractor",
    opt: (v: string | null | undefined) => v ?? undefined,
  };
  for (let i = 0; i < a.activities.length; i += 1) {
    const x = a.activities[i];
    const y = b.activities[i];
    if (
      x.code !== y.code ||
      x.name !== y.name ||
      x.wbsCode !== y.wbsCode ||
      x.duration !== y.duration ||
      x.activityType !== y.activityType ||
      norm.resp(x.responsibility) !== norm.resp(y.responsibility) ||
      norm.opt(x.constraintType) !== norm.opt(y.constraintType) ||
      norm.opt(x.constraintDate) !== norm.opt(y.constraintDate) ||
      norm.opt(x.description) !== norm.opt(y.description)
    ) {
      return false;
    }
  }
  for (let i = 0; i < a.dependencies.length; i += 1) {
    const x = a.dependencies[i];
    const y = b.dependencies[i];
    if (
      x.predecessorCode !== y.predecessorCode ||
      x.successorCode !== y.successorCode ||
      x.depType !== y.depType ||
      x.lag !== y.lag
    ) {
      return false;
    }
  }
  return true;
}

export function fromGenSchedule(
  g: GeneratedSchedule,
  previous: InstantiatedActivity[]
): { activities: InstantiatedActivity[]; dependencies: InstantiatedDependency[] } {
  const prevByCode = new Map(previous.map((a) => [a.code, a]));
  return {
    activities: g.activities.map((a) => {
      const prev = prevByCode.get(a.code);

      let constraintType: InstantiatedActivity["constraintType"];
      let constraintDate: InstantiatedActivity["constraintDate"];
      if (a.constraintType === null) {
        // Explicitly cleared by a set_constraint null op.
        constraintType = undefined;
        constraintDate = undefined;
      } else if (a.constraintType !== undefined) {
        constraintType = a.constraintType;
        constraintDate = a.constraintDate ?? undefined;
      } else {
        constraintType = prev?.constraintType;
        constraintDate = prev?.constraintDate;
      }

      return {
        code: a.code,
        wbsCode: a.wbsCode,
        name: a.name,
        duration: a.duration,
        activityType: a.activityType,
        responsibility: a.responsibility ?? prev?.responsibility ?? "contractor",
        constraintType,
        constraintDate,
        description: a.description ?? prev?.description,
      };
    }),
    dependencies: g.dependencies.map((d) => ({
      predecessorCode: d.predecessorCode,
      successorCode: d.successorCode,
      type: d.depType.toLowerCase() as "fs" | "ss" | "ff" | "sf",
      lagDays: d.lag,
    })),
  };
}

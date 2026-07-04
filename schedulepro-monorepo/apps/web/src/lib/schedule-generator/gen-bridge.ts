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

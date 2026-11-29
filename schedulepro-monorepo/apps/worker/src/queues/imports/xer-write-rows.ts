import type { XerImportPlan } from "./xer-mapping";

type PlanActivity = XerImportPlan["activities"][number];
type PlanDependency = XerImportPlan["dependencies"][number];

export interface XerActivityRow {
  projectId: string;
  code: string;
  name: string;
  activityType: PlanActivity["activityType"];
  duration: number;
  status: PlanActivity["status"];
  percentComplete: number;
  plannedStart: Date | null;
  plannedFinish: Date | null;
  actualStart: Date | null;
  actualFinish: Date | null;
  calendarId: string;
  wbsId: string | null;
  constraintType: PlanActivity["constraintType"];
  constraintDate: Date | null;
}

export interface XerDependencyRow {
  predecessorId: string;
  successorId: string;
  type: PlanDependency["type"];
  lagDays: number;
}

/** "YYYY-MM-DD" (as produced by xer-mapping) -> UTC-midnight Date. */
const isoToDate = (iso: string | null): Date | null =>
  iso === null ? null : new Date(iso + "T00:00:00Z");

/**
 * Rows for activity.createMany. Early/late dates, float and criticality are
 * deliberately absent: no P6-computed value is imported, the engine writes
 * them. An activity whose calendar was not created is an error, never a
 * silent null calendar.
 */
export function buildXerActivityRows(
  plan: XerImportPlan,
  projectId: string,
  calIds: Map<string, string>,
  wbsIds: Map<string, string>
): XerActivityRow[] {
  return plan.activities.map((a) => {
    const calendarId = calIds.get(a.xerCalendarId);
    if (!calendarId) {
      throw new Error(
        `Calendar ${a.xerCalendarId} for activity ${a.code} was not created`
      );
    }
    return {
      projectId,
      code: a.code,
      name: a.name,
      activityType: a.activityType,
      duration: a.duration,
      status: a.status,
      percentComplete: a.percentComplete,
      plannedStart: isoToDate(a.plannedStart),
      plannedFinish: isoToDate(a.plannedFinish),
      actualStart: isoToDate(a.actualStart),
      actualFinish: isoToDate(a.actualFinish),
      calendarId,
      wbsId: (a.xerWbsId ? wbsIds.get(a.xerWbsId) : undefined) ?? null,
      constraintType: a.constraintType,
      constraintDate: isoToDate(a.constraintDate)
    };
  });
}

/** Rows for dependency.createMany: every planned link, parallel ones included. */
export function buildXerDependencyRows(
  plan: XerImportPlan,
  taskIds: Map<string, string>
): XerDependencyRow[] {
  return plan.dependencies.map((d) => {
    const predecessorId = taskIds.get(d.xerPredTaskId);
    const successorId = taskIds.get(d.xerSuccTaskId);
    if (!predecessorId || !successorId) {
      throw new Error(
        `Relationship ${d.xerPredTaskId} -> ${d.xerSuccTaskId} references an activity that was not imported`
      );
    }
    return { predecessorId, successorId, type: d.type, lagDays: d.lagDays };
  });
}

// Import TYPE ONLY — this module must have no runtime dependency on
// @schedulepro/db so tests can stub the client.
import type { prisma as PrismaDb } from "@schedulepro/db";
export type Db = typeof PrismaDb;

/** Resolve a resource id to its owning organizationId, or null if absent. */
export type OrgResolver = (db: Db, id: string) => Promise<string | null>;
export interface OrgScopeRule {
  param: string;
  resolve: OrgResolver;
}

const viaProject = { project: { select: { organizationId: true } } } as const;

const project: OrgResolver = async (db, id) =>
  (await db.project.findUnique({ where: { id }, select: { organizationId: true } }))
    ?.organizationId ?? null;
const activity: OrgResolver = async (db, id) =>
  (await db.activity.findUnique({ where: { id }, select: viaProject }))?.project
    .organizationId ?? null;
const calendarException: OrgResolver = async (db, id) =>
  (
    await db.calendarException.findUnique({
      where: { id },
      select: { calendar: { select: viaProject } }
    })
  )?.calendar.project.organizationId ?? null;
const dependency: OrgResolver = async (db, id) =>
  (
    await db.dependency.findUnique({
      where: { id },
      select: { predecessor: { select: viaProject } }
    })
  )?.predecessor.project.organizationId ?? null;
const resourceAssignment: OrgResolver = async (db, id) =>
  (
    await db.resourceAssignment.findUnique({
      where: { id },
      select: { activity: { select: viaProject } }
    })
  )?.activity.project.organizationId ?? null;
const baseline: OrgResolver = async (db, id) =>
  (await db.baseline.findUnique({ where: { id }, select: viaProject }))?.project
    .organizationId ?? null;
const calendar: OrgResolver = async (db, id) =>
  (await db.calendar.findUnique({ where: { id }, select: viaProject }))?.project
    .organizationId ?? null;
const resource: OrgResolver = async (db, id) =>
  (await db.resource.findUnique({ where: { id }, select: viaProject }))?.project
    .organizationId ?? null;
const wbsNode: OrgResolver = async (db, id) =>
  (await db.wBSNode.findUnique({ where: { id }, select: viaProject }))?.project
    .organizationId ?? null;
const delayEvent: OrgResolver = async (db, id) =>
  (await db.delayEvent.findUnique({ where: { id }, select: viaProject }))?.project
    .organizationId ?? null;
const importJob: OrgResolver = async (db, id) =>
  (await db.importJob.findUnique({ where: { id }, select: viaProject }))?.project
    .organizationId ?? null;
const exportJob: OrgResolver = async (db, id) =>
  (await db.exportJob.findUnique({ where: { id }, select: viaProject }))?.project
    .organizationId ?? null;

export const ORG_SCOPE_RULES: Record<string, OrgScopeRule> = {
  "GET /projects/:id": { param: "id", resolve: project },
  "DELETE /projects/:id": { param: "id", resolve: project },
  "GET /activities/:id": { param: "id", resolve: activity },
  "PATCH /activities/:id": { param: "id", resolve: activity },
  "DELETE /activities/:id": { param: "id", resolve: activity },
  "PATCH /baselines/:id": { param: "id", resolve: baseline },
  "POST /baselines/:id/set-active": { param: "id", resolve: baseline },
  "DELETE /baselines/:id": { param: "id", resolve: baseline },
  "GET /baselines/:id/compare": { param: "id", resolve: baseline },
  "PATCH /calendars/:id": { param: "id", resolve: calendar },
  "DELETE /calendars/:id": { param: "id", resolve: calendar },
  "GET /calendars/:calendarId/exceptions": { param: "calendarId", resolve: calendar },
  "DELETE /calendars/exceptions/:id": { param: "id", resolve: calendarException },
  "DELETE /dependencies/:id": { param: "id", resolve: dependency },
  "PATCH /resources/:id": { param: "id", resolve: resource },
  "DELETE /resources/:id": { param: "id", resolve: resource },
  "DELETE /resources/assignments/:id": { param: "id", resolve: resourceAssignment },
  "GET /delay-events/:id": { param: "id", resolve: delayEvent },
  "PATCH /delay-events/:id": { param: "id", resolve: delayEvent },
  "PATCH /delay-events/:id/status": { param: "id", resolve: delayEvent },
  "DELETE /delay-events/:id": { param: "id", resolve: delayEvent },
  "PATCH /wbs/:id": { param: "id", resolve: wbsNode },
  "DELETE /wbs/:id": { param: "id", resolve: wbsNode },
  "GET /imports/:id": { param: "id", resolve: importJob },
  "DELETE /imports/:id": { param: "id", resolve: importJob },
  "GET /exports/:id": { param: "id", resolve: exportJob }
};

export function buildRouteKey(
  method: string,
  controllerPath: string,
  methodPath: string
): string {
  const joined =
    ["", controllerPath, methodPath].join("/").replace(/\/+/g, "/").replace(/\/$/, "") ||
    "/";
  return `${method} ${joined}`;
}

export function unscopedParams(routeKey: string): string[] {
  return (routeKey.match(/:[A-Za-z0-9_]+/g) ?? [])
    .map((p) => p.slice(1))
    .filter((p) => p !== "projectId");
}

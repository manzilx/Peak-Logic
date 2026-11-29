import { Injectable, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";

import {
  ActivitySchema,
  type ActivityFilter,
  type CreateActivity,
  CreateActivitySchema,
  type UpdateActivity
} from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";

const dateToIso = (d: Date | null | undefined) =>
  d ? d.toISOString().split("T")[0] : null;

const dbToContract = (a: Prisma.ActivityGetPayload<object>) => ({
  id: a.id,
  projectId: a.projectId,
  wbsId: a.wbsId,
  calendarId: a.calendarId,
  code: a.code,
  name: a.name,
  description: a.description,
  activityType: a.activityType.toLowerCase(),
  duration: a.duration,
  percentComplete: a.percentComplete,
  status: a.status.toLowerCase().replace(/_/g, "_"),
  plannedStart: dateToIso(a.plannedStart),
  plannedFinish: dateToIso(a.plannedFinish),
  actualStart: dateToIso(a.actualStart),
  actualFinish: dateToIso(a.actualFinish),
  earlyStart: dateToIso(a.earlyStart),
  earlyFinish: dateToIso(a.earlyFinish),
  lateStart: dateToIso(a.lateStart),
  lateFinish: dateToIso(a.lateFinish),
  totalFloat: a.totalFloat,
  freeFloat: a.freeFloat,
  isCritical: a.isCritical,
  constraintType: a.constraintType?.toLowerCase() ?? null,
  constraintDate: dateToIso(a.constraintDate),
  createdAt: a.createdAt.toISOString(),
  updatedAt: a.updatedAt.toISOString()
});

const statusMap: Record<string, string> = {
  not_started: "NOT_STARTED",
  in_progress: "IN_PROGRESS",
  complete: "COMPLETE"
};

const typeMap: Record<string, string> = {
  task: "TASK",
  milestone: "MILESTONE",
  loe: "LOE",
  summary: "SUMMARY"
};

@Injectable()
export class ActivitiesService {
  async listActivities(filter: ActivityFilter) {
    const where: Prisma.ActivityWhereInput = {
      projectId: filter.projectId
    };

    if (filter.wbsId) where.wbsId = filter.wbsId;
    if (filter.status) where.status = statusMap[filter.status] as Prisma.EnumActivityStatusFilter;
    if (filter.isCritical !== undefined) where.isCritical = filter.isCritical;
    if (filter.search) {
      where.OR = [
        { name: { contains: filter.search, mode: "insensitive" } },
        { code: { contains: filter.search, mode: "insensitive" } }
      ];
    }

    const [activities, total] = await Promise.all([
      prisma.activity.findMany({
        where,
        orderBy: [
          { earlyStart: "asc" },
          { code: "asc" },
        ],
        skip: (filter.page - 1) * filter.pageSize,
        take: filter.pageSize
      }),
      prisma.activity.count({ where })
    ]);

    return {
      items: ActivitySchema.array().parse(activities.map(dbToContract)),
      total,
      page: filter.page,
      pageSize: filter.pageSize
    };
  }

  async getActivity(id: string) {
    const activity = await prisma.activity.findUnique({ where: { id } });
    if (!activity) throw new NotFoundException(`Activity ${id} not found`);
    return ActivitySchema.parse(dbToContract(activity));
  }

  async createActivity(body: CreateActivity) {
    const input = CreateActivitySchema.parse(body);

    const activity = await prisma.activity.create({
      data: {
        projectId: input.projectId,
        wbsId: input.wbsId,
        calendarId: input.calendarId,
        code: input.code,
        name: input.name,
        description: input.description,
        activityType: (typeMap[input.activityType] ?? "TASK") as "TASK",
        duration: input.duration,
        percentComplete: input.percentComplete,
        status: (statusMap[input.status] ?? "NOT_STARTED") as "NOT_STARTED",
        plannedStart: input.plannedStart ? new Date(input.plannedStart) : null,
        plannedFinish: input.plannedFinish
          ? new Date(input.plannedFinish)
          : null,
        constraintType: input.constraintType
          ? (input.constraintType.toUpperCase() as "ASAP")
          : null,
        constraintDate: input.constraintDate
          ? new Date(input.constraintDate)
          : null
      }
    });

    return ActivitySchema.parse(dbToContract(activity));
  }

  async updateActivity(id: string, body: UpdateActivity) {
    const existing = await prisma.activity.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Activity ${id} not found`);

    const data: Prisma.ActivityUpdateInput = {};

    if (body.wbsId !== undefined) data.wbsNode = body.wbsId ? { connect: { id: body.wbsId } } : { disconnect: true };
    if (body.calendarId !== undefined) data.calendar = body.calendarId ? { connect: { id: body.calendarId } } : { disconnect: true };
    if (body.code !== undefined) data.code = body.code;
    if (body.name !== undefined) data.name = body.name;
    if (body.description !== undefined) data.description = body.description;
    if (body.activityType !== undefined) data.activityType = (typeMap[body.activityType] ?? "TASK") as "TASK";
    if (body.duration !== undefined) data.duration = body.duration;
    if (body.percentComplete !== undefined) data.percentComplete = body.percentComplete;
    if (body.status !== undefined) data.status = (statusMap[body.status] ?? "NOT_STARTED") as "NOT_STARTED";
    if (body.plannedStart !== undefined) data.plannedStart = body.plannedStart ? new Date(body.plannedStart) : null;
    if (body.plannedFinish !== undefined) data.plannedFinish = body.plannedFinish ? new Date(body.plannedFinish) : null;
    if (body.actualStart !== undefined) data.actualStart = body.actualStart ? new Date(body.actualStart) : null;
    if (body.actualFinish !== undefined) data.actualFinish = body.actualFinish ? new Date(body.actualFinish) : null;
    if (body.constraintType !== undefined) data.constraintType = body.constraintType ? (body.constraintType.toUpperCase() as "ASAP") : null;
    if (body.constraintDate !== undefined) data.constraintDate = body.constraintDate ? new Date(body.constraintDate) : null;

    const activity = await prisma.activity.update({ where: { id }, data });
    return ActivitySchema.parse(dbToContract(activity));
  }

  async deleteActivity(id: string) {
    const existing = await prisma.activity.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Activity ${id} not found`);
    await prisma.activity.delete({ where: { id } });
  }

  async bulkImport(
    projectId: string,
    data: {
      wbs: Array<{ code: string; name: string; parentCode?: string | null }>;
      activities: Array<{
        code: string;
        name: string;
        wbsCode: string;
        duration: number;
        activityType?: string;
        description?: string;
        constraintType?: string;
        constraintDate?: string;
      }>;
      dependencies: Array<{
        predecessorCode: string;
        successorCode: string;
        type?: string;
        lag?: number;
      }>;
    }
  ) {
    // Idempotent by (projectId, code): exporting a generated schedule into
    // a project that already holds some of those codes — a re-export, or a
    // project that isn't empty — must update in place, not 500 on the first
    // collision. This mirrors the file-import worker, which upserts on the
    // same `projectId_code` key (see import-queue.worker.ts). A plain
    // `create` here failed the (projectId, code) unique constraint the
    // moment any code already existed.
    return prisma.$transaction(async (tx) => {
      // 1. WBS nodes, resolving parent references.
      const wbsCodeToId = new Map<string, string>();

      // Sort so parents come before children (by code depth)
      const sortedWbs = [...data.wbs].sort(
        (a, b) => (a.parentCode ? 1 : 0) - (b.parentCode ? 1 : 0)
      );

      for (const wbs of sortedWbs) {
        const parentId = wbs.parentCode
          ? wbsCodeToId.get(wbs.parentCode) ?? null
          : null;

        // `update: {}` — never clobber an existing node's name/parent on
        // re-export, matching the import worker's WBS upsert.
        const node = await tx.wBSNode.upsert({
          where: { projectId_code: { projectId, code: wbs.code } },
          create: {
            projectId,
            code: wbs.code,
            name: wbs.name,
            parentId,
            sortOrder: wbsCodeToId.size
          },
          update: {}
        });
        wbsCodeToId.set(wbs.code, node.id);
      }

      // 2. Activities.
      const actCodeToId = new Map<string, string>();

      for (const act of data.activities) {
        const wbsId = wbsCodeToId.get(act.wbsCode) ?? null;
        const isMilestone =
          act.activityType === "milestone" || act.duration === 0;

        // Fields the generated schedule owns. `status` and progress live
        // only on `create`: a re-export must not reset an activity that's
        // already in progress back to NOT_STARTED — and the generator has
        // no status to contribute anyway.
        const editable = {
          wbsId,
          name: act.name,
          duration: act.duration,
          activityType: (isMilestone ? "MILESTONE" : "TASK") as
            | "MILESTONE"
            | "TASK",
          description: act.description ?? undefined,
          constraintType: act.constraintType
            ? (act.constraintType.toUpperCase() as "ASAP")
            : null,
          constraintDate: act.constraintDate
            ? new Date(`${act.constraintDate}T00:00:00Z`)
            : null
        };

        const activity = await tx.activity.upsert({
          where: { projectId_code: { projectId, code: act.code } },
          create: {
            projectId,
            code: act.code,
            status: "NOT_STARTED",
            ...editable
          },
          update: editable
        });
        actCodeToId.set(act.code, activity.id);
      }

      // 3. Dependencies. Dedup within the payload, then find-then-write so
      // a pair that already exists is updated rather than duplicated —
      // the schema's unique is (pred, succ, type, lag), so a plain create
      // could add a second edge for the same pair with a different
      // type/lag. One link per pair, last wins. Mirrors the worker.
      let depCount = 0;
      const seenPairs = new Set<string>();
      for (const dep of data.dependencies) {
        const predecessorId = actCodeToId.get(dep.predecessorCode);
        const successorId = actCodeToId.get(dep.successorCode);
        if (!predecessorId || !successorId) continue;

        const pairKey = `${predecessorId}->${successorId}`;
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);

        const type = (dep.type?.toUpperCase() ?? "FS") as "FS";
        const lagDays = dep.lag ?? 0;

        const existing = await tx.dependency.findFirst({
          where: { predecessorId, successorId }
        });
        if (existing) {
          await tx.dependency.update({
            where: { id: existing.id },
            data: { type, lagDays }
          });
        } else {
          await tx.dependency.create({
            data: { predecessorId, successorId, type, lagDays }
          });
        }
        depCount++;
      }

      return {
        wbsCreated: wbsCodeToId.size,
        activitiesCreated: actCodeToId.size,
        dependenciesCreated: depCount
      };
    });
  }

  async getStats(projectId: string) {
    const [total, critical, nearCritical, complete, inProgress, openFinish, actualFinish] = await Promise.all([
      prisma.activity.count({ where: { projectId } }),
      prisma.activity.count({ where: { projectId, isCritical: true } }),
      prisma.activity.count({ where: { projectId, isCritical: false, totalFloat: { lte: 5, not: null } } }),
      prisma.activity.count({ where: { projectId, status: "COMPLETE" } }),
      prisma.activity.count({ where: { projectId, status: "IN_PROGRESS" } }),
      // Project finish = max(actualFinish ?? earlyFinish): early finish only over rows without an actual finish
      prisma.activity.aggregate({
        where: { projectId, actualFinish: null },
        _max: { earlyFinish: true },
        _count: { _all: true },
      }),
      prisma.activity.aggregate({
        where: { projectId },
        _max: { actualFinish: true },
      }),
    ]);

    const finishCandidates = [openFinish._max.earlyFinish, actualFinish._max.actualFinish].filter(
      (d): d is Date => d != null
    );
    // Open activities that were never scheduled (no earlyFinish) mean the finish is unknown;
    // falling back to the latest actual finish would report a past date, so return null instead.
    const hasUnscheduledOpen = openFinish._count._all > 0 && openFinish._max.earlyFinish == null;
    const projectFinish = !hasUnscheduledOpen && finishCandidates.length
      ? dateToIso(new Date(Math.max(...finishCandidates.map((d) => d.getTime()))))
      : null;

    return {
      totalActivities: total,
      criticalCount: critical,
      nearCriticalCount: nearCritical,
      completeCount: complete,
      inProgressCount: inProgress,
      notStartedCount: total - complete - inProgress,
      percentComplete: total > 0 ? Math.round((complete / total) * 100) : 0,
      projectFinish,
    };
  }
}

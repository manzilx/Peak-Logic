import { Injectable, NotFoundException, ConflictException } from "@nestjs/common";

import {
  BaselineComparisonSchema,
  BaselineSchema,
  type CreateBaseline,
  type UpdateBaseline,
  CreateBaselineSchema,
  UpdateBaselineSchema,
} from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";

const dateToIso = (d: Date | null | undefined) =>
  d ? d.toISOString().split("T")[0] : null;

@Injectable()
export class BaselinesService {
  async listBaselines(projectId: string) {
    const baselines = await prisma.baseline.findMany({
      where: { projectId },
      include: { _count: { select: { activities: true } } },
      orderBy: { createdAt: "desc" },
    });

    return BaselineSchema.array().parse(
      baselines.map((b) => ({
        id: b.id,
        projectId: b.projectId,
        name: b.name,
        description: b.description,
        baselineType: b.baselineType,
        isActive: b.isActive,
        approvedBy: b.approvedBy,
        approvedAt: b.approvedAt ? b.approvedAt.toISOString() : null,
        createdAt: b.createdAt.toISOString(),
        activityCount: b._count.activities,
      }))
    );
  }

  async createBaseline(body: CreateBaseline) {
    const input = CreateBaselineSchema.parse(body);

    const baseline = await prisma.$transaction(async (tx) => {
      const project = await tx.project.findUnique({
        where: { id: input.projectId },
        select: {
          startDate: true,
          dataDate: true,
          activities: true,
          calendars: {
            orderBy: { id: "asc" },
            select: {
              id: true,
              workDays: true,
              isDefault: true,
              exceptions: { select: { date: true, isWorking: true } },
            },
          },
        },
      });

      if (!project?.activities.length) {
        throw new NotFoundException(
          `No activities found for project ${input.projectId}`
        );
      }

      if (input.baselineType === "ORIGINAL") {
        const existing = await tx.baseline.findFirst({
          where: { projectId: input.projectId, baselineType: "ORIGINAL" },
        });
        if (existing) {
          throw new ConflictException(
            "An ORIGINAL baseline already exists for this project. Use REBASELINE or FORECAST type."
          );
        }
      }

      const dependencies = await tx.dependency.findMany({
        where: {
          predecessor: { projectId: input.projectId },
          successor: { projectId: input.projectId },
        },
        select: { id: true, predecessorId: true, successorId: true, type: true, lagDays: true },
      });

      const capturedAt = new Date();
      return tx.baseline.create({
        data: {
          projectId: input.projectId,
          name: input.name,
          description: input.description,
          baselineType: input.baselineType ?? "FORECAST",
          isActive: true,
          scheduleSnapshot: {
            version: 1,
            project_start: dateToIso(project.startDate ?? capturedAt),
            data_date: dateToIso(project.dataDate),
            captured_date: dateToIso(capturedAt),
            activities: project.activities.map((a) => ({
              id: a.id,
              code: a.code,
              name: a.name,
              calendarId: a.calendarId,
              duration: a.duration,
              status: a.status,
              percentComplete: a.percentComplete,
              plannedStart: dateToIso(a.plannedStart),
              plannedFinish: dateToIso(a.plannedFinish),
              actualStart: dateToIso(a.actualStart),
              actualFinish: dateToIso(a.actualFinish),
              earlyStart: dateToIso(a.earlyStart),
              earlyFinish: dateToIso(a.earlyFinish),
              constraintType: a.constraintType,
              constraintDate: dateToIso(a.constraintDate),
            })),
            dependencies,
            calendars: project.calendars.map((c) => ({
              ...c,
              exceptions: c.exceptions.map((e) => ({
                date: dateToIso(e.date),
                isWorking: e.isWorking,
              })),
            })),
          },
          activities: {
            create: project.activities.map((a) => ({
              activityId: a.id,
              plannedStart: a.earlyStart ?? a.plannedStart ?? capturedAt,
              plannedFinish: a.earlyFinish ?? a.plannedFinish ?? capturedAt,
              duration: a.duration,
              totalFloat: a.totalFloat,
              isCritical: a.isCritical,
            })),
          },
        },
        include: { _count: { select: { activities: true } } },
      });
    }, { isolationLevel: "Serializable" });

    return BaselineSchema.parse({
      id: baseline.id,
      projectId: baseline.projectId,
      name: baseline.name,
      description: baseline.description,
      baselineType: baseline.baselineType,
      isActive: baseline.isActive,
      approvedBy: baseline.approvedBy,
      approvedAt: baseline.approvedAt
        ? baseline.approvedAt.toISOString()
        : null,
      createdAt: baseline.createdAt.toISOString(),
      activityCount: baseline._count.activities,
    });
  }

  async updateBaseline(id: string, body: UpdateBaseline) {
    const input = UpdateBaselineSchema.parse(body);

    const existing = await prisma.baseline.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Baseline ${id} not found`);

    const data: Record<string, unknown> = {};
    if (input.name !== undefined) data.name = input.name;
    if (input.description !== undefined) data.description = input.description;
    if (input.baselineType !== undefined)
      data.baselineType = input.baselineType;
    if (input.isActive !== undefined) data.isActive = input.isActive;
    if (input.approvedBy !== undefined) data.approvedBy = input.approvedBy;
    if (input.approvedAt !== undefined)
      data.approvedAt = input.approvedAt ? new Date(input.approvedAt) : null;

    const baseline = await prisma.baseline.update({
      where: { id },
      data,
      include: { _count: { select: { activities: true } } },
    });

    return BaselineSchema.parse({
      id: baseline.id,
      projectId: baseline.projectId,
      name: baseline.name,
      description: baseline.description,
      baselineType: baseline.baselineType,
      isActive: baseline.isActive,
      approvedBy: baseline.approvedBy,
      approvedAt: baseline.approvedAt
        ? baseline.approvedAt.toISOString()
        : null,
      createdAt: baseline.createdAt.toISOString(),
      activityCount: baseline._count.activities,
    });
  }

  async setActiveBaseline(id: string, projectId: string) {
    // Deactivate all baselines for the project, then activate the specified one
    await prisma.$transaction([
      prisma.baseline.updateMany({
        where: { projectId },
        data: { isActive: false },
      }),
      prisma.baseline.update({
        where: { id },
        data: { isActive: true },
      }),
    ]);

    return { success: true };
  }

  async deleteBaseline(id: string) {
    const existing = await prisma.baseline.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Baseline ${id} not found`);

    // Prevent deleting ORIGINAL baseline
    if (existing.baselineType === "ORIGINAL") {
      throw new ConflictException(
        "Cannot delete the ORIGINAL baseline. It serves as the permanent project record."
      );
    }

    await prisma.baseline.delete({ where: { id } });
  }

  async compareBaseline(baselineId: string) {
    const baseline = await prisma.baseline.findUnique({
      where: { id: baselineId },
      include: {
        activities: { include: { activity: true } },
      },
    });

    if (!baseline)
      throw new NotFoundException(`Baseline ${baselineId} not found`);

    const comparison = baseline.activities.map((ba) => ({
      activityId: ba.activityId,
      code: ba.activity.code,
      name: ba.activity.name,
      baselineStart: dateToIso(ba.plannedStart),
      baselineFinish: dateToIso(ba.plannedFinish),
      currentStart: dateToIso(
        ba.activity.earlyStart ?? ba.activity.plannedStart
      ),
      currentFinish: dateToIso(
        ba.activity.earlyFinish ?? ba.activity.plannedFinish
      ),
      startVarianceDays: computeVariance(
        ba.plannedStart,
        ba.activity.earlyStart ?? ba.activity.plannedStart
      ),
      finishVarianceDays: computeVariance(
        ba.plannedFinish,
        ba.activity.earlyFinish ?? ba.activity.plannedFinish
      ),
    }));

    return BaselineComparisonSchema.array().parse(comparison);
  }

  async compareTwo(baselineAId: string, baselineBId: string) {
    const [a, b] = await Promise.all([
      prisma.baseline.findUnique({
        where: { id: baselineAId },
        include: { activities: { include: { activity: true } } },
      }),
      prisma.baseline.findUnique({
        where: { id: baselineBId },
        include: { activities: true },
      }),
    ]);

    if (!a) throw new NotFoundException(`Baseline ${baselineAId} not found`);
    if (!b) throw new NotFoundException(`Baseline ${baselineBId} not found`);

    // Index baseline B activities by activityId
    const bMap = new Map(b.activities.map((ba) => [ba.activityId, ba]));

    const comparison = a.activities.map((ba) => {
      const bb = bMap.get(ba.activityId);
      return {
        activityId: ba.activityId,
        code: ba.activity.code,
        name: ba.activity.name,
        baselineStart: dateToIso(ba.plannedStart),
        baselineFinish: dateToIso(ba.plannedFinish),
        currentStart: bb ? dateToIso(bb.plannedStart) : null,
        currentFinish: bb ? dateToIso(bb.plannedFinish) : null,
        startVarianceDays: bb
          ? computeVariance(ba.plannedStart, bb.plannedStart)
          : null,
        finishVarianceDays: bb
          ? computeVariance(ba.plannedFinish, bb.plannedFinish)
          : null,
      };
    });

    return BaselineComparisonSchema.array().parse(comparison);
  }
}

function computeVariance(
  baseline: Date | null,
  current: Date | null | undefined
): number | null {
  if (!baseline || !current) return null;
  const diffMs = current.getTime() - baseline.getTime();
  return Math.round(diffMs / (1000 * 60 * 60 * 24));
}

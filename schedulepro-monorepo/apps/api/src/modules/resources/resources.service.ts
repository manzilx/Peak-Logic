import { Injectable, NotFoundException } from "@nestjs/common";

import {
  type CreateResource,
  type CreateResourceAssignment,
  CreateResourceAssignmentSchema,
  CreateResourceSchema,
  ResourceAssignmentSchema,
  ResourceSchema,
  type UpdateResource
} from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";

const resourceTypeMap: Record<string, string> = {
  labor: "LABOR",
  material: "MATERIAL",
  equipment: "EQUIPMENT"
};

@Injectable()
export class ResourcesService {
  async listResources(projectId: string) {
    const resources = await prisma.resource.findMany({
      where: { projectId },
      orderBy: { name: "asc" }
    });

    return ResourceSchema.array().parse(
      resources.map((r) => ({
        id: r.id,
        projectId: r.projectId,
        name: r.name,
        resourceType: r.resourceType.toLowerCase(),
        maxUnits: r.maxUnits,
        costPerHour: r.costPerHour,
        calendarId: r.calendarId,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString()
      }))
    );
  }

  async createResource(body: CreateResource) {
    const input = CreateResourceSchema.parse(body);

    const resource = await prisma.resource.create({
      data: {
        projectId: input.projectId,
        name: input.name,
        resourceType: (resourceTypeMap[input.resourceType] ?? "LABOR") as "LABOR",
        maxUnits: input.maxUnits,
        costPerHour: input.costPerHour,
        calendarId: input.calendarId
      }
    });

    return ResourceSchema.parse({
      ...resource,
      resourceType: resource.resourceType.toLowerCase(),
      createdAt: resource.createdAt.toISOString(),
      updatedAt: resource.updatedAt.toISOString()
    });
  }

  async updateResource(id: string, body: UpdateResource) {
    const existing = await prisma.resource.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Resource ${id} not found`);

    const data: Record<string, unknown> = {};
    if (body.name !== undefined) data.name = body.name;
    if (body.resourceType !== undefined)
      data.resourceType = resourceTypeMap[body.resourceType] ?? "LABOR";
    if (body.maxUnits !== undefined) data.maxUnits = body.maxUnits;
    if (body.costPerHour !== undefined) data.costPerHour = body.costPerHour;
    if (body.calendarId !== undefined) data.calendarId = body.calendarId;

    const resource = await prisma.resource.update({ where: { id }, data });

    return ResourceSchema.parse({
      ...resource,
      resourceType: resource.resourceType.toLowerCase(),
      createdAt: resource.createdAt.toISOString(),
      updatedAt: resource.updatedAt.toISOString()
    });
  }

  async deleteResource(id: string) {
    const existing = await prisma.resource.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Resource ${id} not found`);
    await prisma.resource.delete({ where: { id } });
  }

  async listResourcesWithAssignments(projectId: string) {
    const resources = await prisma.resource.findMany({
      where: { projectId },
      orderBy: { name: "asc" },
      include: {
        assignments: {
          include: {
            activity: {
              select: {
                id: true,
                code: true,
                name: true,
                duration: true,
                earlyStart: true,
                earlyFinish: true,
                status: true,
                totalFloat: true,
                isCritical: true,
              }
            }
          }
        }
      }
    });

    return resources.map((r) => ({
      id: r.id,
      projectId: r.projectId,
      name: r.name,
      resourceType: r.resourceType.toLowerCase(),
      maxUnits: r.maxUnits,
      costPerHour: r.costPerHour,
      assignmentCount: r.assignments.length,
      assignments: r.assignments.map((a) => ({
        id: a.id,
        units: a.units,
        cost: a.cost,
        activityId: a.activity.id,
        activityCode: a.activity.code,
        activityName: a.activity.name,
        duration: a.activity.duration,
        earlyStart: a.activity.earlyStart?.toISOString().split("T")[0] ?? null,
        earlyFinish: a.activity.earlyFinish?.toISOString().split("T")[0] ?? null,
        status: a.activity.status.toLowerCase().replace("not_started", "not_started"),
        totalFloat: a.activity.totalFloat,
        isCritical: a.activity.isCritical,
      }))
    }));
  }

  // ── Assignments ──────────────────────────────

  async listAssignments(activityId: string) {
    const assignments = await prisma.resourceAssignment.findMany({
      where: { activityId }
    });

    return ResourceAssignmentSchema.array().parse(
      assignments.map((a) => ({
        id: a.id,
        activityId: a.activityId,
        resourceId: a.resourceId,
        units: a.units,
        cost: a.cost
      }))
    );
  }

  async createAssignment(body: CreateResourceAssignment) {
    const input = CreateResourceAssignmentSchema.parse(body);

    const assignment = await prisma.resourceAssignment.create({
      data: {
        activityId: input.activityId,
        resourceId: input.resourceId,
        units: input.units,
        cost: input.cost
      }
    });

    return ResourceAssignmentSchema.parse(assignment);
  }

  async deleteAssignment(id: string) {
    const existing = await prisma.resourceAssignment.findUnique({
      where: { id }
    });
    if (!existing)
      throw new NotFoundException(`Resource assignment ${id} not found`);
    await prisma.resourceAssignment.delete({ where: { id } });
  }
}

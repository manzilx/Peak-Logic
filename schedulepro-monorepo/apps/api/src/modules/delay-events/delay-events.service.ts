import { Injectable, NotFoundException } from "@nestjs/common";

import {
  type CreateDelayEvent,
  CreateDelayEventSchema,
  DelayEventSchema,
  type UpdateDelayEvent,
  type UpdateDelayEventStatus
} from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";

const delayTypeMap: Record<string, string> = {
  duration_extension: "DURATION_EXTENSION",
  late_start: "LATE_START",
  suspension: "SUSPENSION",
  added_activity: "ADDED_ACTIVITY"
};

const responsibilityMap: Record<string, string> = {
  employer: "EMPLOYER",
  contractor: "CONTRACTOR",
  neutral: "NEUTRAL"
};

const categoryMap: Record<string, string> = {
  access: "ACCESS",
  design: "DESIGN",
  weather: "WEATHER",
  variation: "VARIATION",
  rfi: "RFI",
  material: "MATERIAL",
  subcontractor: "SUBCONTRACTOR",
  permit: "PERMIT",
  other: "OTHER"
};

const statusMap: Record<string, string> = {
  draft: "DRAFT",
  approved: "APPROVED",
  rejected: "REJECTED"
};

const dbToContract = (de: {
  id: string;
  projectId: string;
  name: string;
  description: string;
  delayType: string;
  responsibility: string;
  category: string;
  startDate: Date;
  durationDays: number;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  affectedActivities?: { activityId: string }[];
}) => ({
  id: de.id,
  projectId: de.projectId,
  name: de.name,
  description: de.description,
  delayType: de.delayType.toLowerCase(),
  responsibility: de.responsibility.toLowerCase(),
  category: de.category.toLowerCase(),
  startDate: de.startDate.toISOString().split("T")[0],
  durationDays: de.durationDays,
  status: de.status.toLowerCase(),
  createdAt: de.createdAt.toISOString(),
  updatedAt: de.updatedAt.toISOString(),
  affectedActivityIds: de.affectedActivities?.map((a) => a.activityId)
});

@Injectable()
export class DelayEventsService {
  async listDelayEvents(projectId: string) {
    const events = await prisma.delayEvent.findMany({
      where: { projectId },
      include: { affectedActivities: true },
      orderBy: { startDate: "asc" }
    });

    return DelayEventSchema.array().parse(events.map(dbToContract));
  }

  async getDelayEvent(id: string) {
    const event = await prisma.delayEvent.findUnique({
      where: { id },
      include: { affectedActivities: true }
    });
    if (!event) throw new NotFoundException(`Delay event ${id} not found`);
    return DelayEventSchema.parse(dbToContract(event));
  }

  async createDelayEvent(body: CreateDelayEvent) {
    const input = CreateDelayEventSchema.parse(body);

    const event = await prisma.delayEvent.create({
      data: {
        projectId: input.projectId,
        name: input.name,
        description: input.description,
        delayType: (delayTypeMap[input.delayType] ?? "DURATION_EXTENSION") as "DURATION_EXTENSION",
        responsibility: (responsibilityMap[input.responsibility] ?? "EMPLOYER") as "EMPLOYER",
        category: (categoryMap[input.category] ?? "OTHER") as "OTHER",
        startDate: new Date(input.startDate),
        durationDays: input.durationDays,
        status: "DRAFT",
        affectedActivities: {
          create: input.affectedActivityIds.map((activityId) => ({
            activityId
          }))
        }
      },
      include: { affectedActivities: true }
    });

    return DelayEventSchema.parse(dbToContract(event));
  }

  async updateDelayEvent(id: string, body: UpdateDelayEvent) {
    const existing = await prisma.delayEvent.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Delay event ${id} not found`);

    const data: Record<string, unknown> = {};
    if (body.name !== undefined) data.name = body.name;
    if (body.description !== undefined) data.description = body.description;
    if (body.delayType !== undefined)
      data.delayType = delayTypeMap[body.delayType] ?? "DURATION_EXTENSION";
    if (body.responsibility !== undefined)
      data.responsibility =
        responsibilityMap[body.responsibility] ?? "EMPLOYER";
    if (body.category !== undefined)
      data.category = categoryMap[body.category] ?? "OTHER";
    if (body.startDate !== undefined)
      data.startDate = new Date(body.startDate);
    if (body.durationDays !== undefined) data.durationDays = body.durationDays;

    // Update affected activities if provided
    if (body.affectedActivityIds !== undefined) {
      await prisma.delayEventActivity.deleteMany({
        where: { delayEventId: id }
      });
      if (body.affectedActivityIds.length > 0) {
        await prisma.delayEventActivity.createMany({
          data: body.affectedActivityIds.map((activityId) => ({
            delayEventId: id,
            activityId
          }))
        });
      }
    }

    const event = await prisma.delayEvent.update({
      where: { id },
      data,
      include: { affectedActivities: true }
    });

    return DelayEventSchema.parse(dbToContract(event));
  }

  async updateStatus(id: string, body: UpdateDelayEventStatus) {
    const existing = await prisma.delayEvent.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Delay event ${id} not found`);

    const event = await prisma.delayEvent.update({
      where: { id },
      data: { status: (statusMap[body.status] ?? "DRAFT") as "DRAFT" },
      include: { affectedActivities: true }
    });

    return DelayEventSchema.parse(dbToContract(event));
  }

  async deleteDelayEvent(id: string) {
    const existing = await prisma.delayEvent.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Delay event ${id} not found`);
    await prisma.delayEvent.delete({ where: { id } });
  }
}

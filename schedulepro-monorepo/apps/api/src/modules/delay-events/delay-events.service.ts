import { Injectable, NotFoundException } from "@nestjs/common";

import {
  type CreateDelayEvent,
  CreateDelayEventSchema,
  DelayEventSchema,
  type UpdateDelayEvent,
  type UpdateDelayEventStatus,
  type SuggestDelayActivitiesRequest,
  type SuggestDelayActivitiesResponse,
  SuggestDelayActivitiesResponseSchema,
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

  /**
   * Suggest activities that are actually exposed to a given delay window.
   *
   * The pain this solves: a user trying to model a "Client Suspension of
   * Work" picks "...-01" entry-point activities (which are typically
   * already complete on a partially-progressed schedule) and gets 0d
   * EOT. The deterministic query below — "what's running between the
   * delay's start and end, with float less than the delay duration" —
   * returns the activities that would actually be touched. The web UI
   * uses this to populate a one-click "Suggest activities" button.
   *
   * Algorithm:
   *   1. Compute window = [startDate, startDate + durationDays] in
   *      *calendar* days (a forgiving upper bound; the engine then uses
   *      proper working-day math when actually applying the delay).
   *   2. For every NOT-completed activity:
   *        - status = IN_PROGRESS  → always include (it's literally
   *          happening during the delay)
   *        - status = NOT_STARTED with earlyStart inside the window →
   *          include
   *        - status = NOT_STARTED with earlyStart before window AND
   *          earlyFinish inside the window → include (rare; only if
   *          the user picks a delay starting mid-activity)
   *      THEN gate on `totalFloat < maxFloatDays` (default = duration)
   *      so we exclude rows whose float would absorb the whole delay.
   *   3. Sort by float ascending, then earlyStart ascending — most
   *      critical first.
   */
  async suggestActivities(
    body: SuggestDelayActivitiesRequest
  ): Promise<SuggestDelayActivitiesResponse> {
    const project = await prisma.project.findUnique({
      where: { id: body.projectId },
    });
    if (!project) throw new NotFoundException(`Project ${body.projectId} not found`);

    // Calendar-day window. Working-day math would be tighter but needs
    // the project calendar — calendar days is a safe upper bound; we'd
    // rather suggest one extra activity than miss one that should fire.
    const windowStart = new Date(body.startDate + "T00:00:00Z");
    if (Number.isNaN(windowStart.getTime())) {
      throw new NotFoundException(`Invalid startDate "${body.startDate}"`);
    }
    // Approximate working-day span as 1.5x calendar days for Mon-Fri
    // calendars (matches the existing `isActivityImpactableBy` logic on
    // the web). Tighten later if a calendar id is supplied.
    const windowEndApprox = new Date(
      windowStart.getTime() +
        Math.ceil(body.durationDays * 1.5) * 24 * 60 * 60 * 1000
    );

    const ws = body.startDate;
    const we = windowEndApprox.toISOString().slice(0, 10);
    const maxFloat = body.maxFloatDays ?? body.durationDays;

    const activities = await prisma.activity.findMany({
      where: {
        projectId: body.projectId,
        // Skip completed work — pinned to actuals, can't be retroactively delayed.
        NOT: { status: "COMPLETE" },
      },
      select: {
        id: true,
        code: true,
        name: true,
        status: true,
        earlyStart: true,
        earlyFinish: true,
        plannedStart: true,
        plannedFinish: true,
        totalFloat: true,
        isCritical: true,
      },
    });

    type Cand = SuggestDelayActivitiesResponse["candidates"][number];
    const candidates: Cand[] = [];

    for (const a of activities) {
      const tf = a.totalFloat ?? 0;
      // Float ceiling — anything bigger than maxFloat absorbs the
      // entire delay and won't push the finish, so skip.
      if (tf >= maxFloat) continue;

      const status = a.status.toLowerCase();
      const esIso = (a.earlyStart ?? a.plannedStart)
        ?.toISOString()
        .slice(0, 10);
      const efIso = (a.earlyFinish ?? a.plannedFinish)
        ?.toISOString()
        .slice(0, 10);

      let reason: string | null = null;
      if (status === "in_progress") {
        reason = "in_progress";
      } else if (status === "not_started") {
        if (esIso && esIso >= ws && esIso <= we) {
          reason = "starts_in_window";
        } else if (esIso && efIso && esIso < ws && efIso >= ws) {
          reason = "finishes_in_window";
        }
      }
      if (!reason) continue;

      candidates.push({
        id: a.id,
        code: a.code,
        name: a.name,
        status,
        earlyStart: esIso ?? null,
        earlyFinish: efIso ?? null,
        totalFloat: a.totalFloat ?? null,
        isCritical: a.isCritical,
        reason,
      });
    }

    // Most critical first; ties broken by earliest start.
    candidates.sort((a, b) => {
      const fa = a.totalFloat ?? 999_999;
      const fb = b.totalFloat ?? 999_999;
      if (fa !== fb) return fa - fb;
      return (a.earlyStart ?? "") < (b.earlyStart ?? "") ? -1 : 1;
    });

    const criticalCount = candidates.filter((c) => c.isCritical).length;

    return SuggestDelayActivitiesResponseSchema.parse({
      windowStart: ws,
      windowEnd: we,
      durationDays: body.durationDays,
      totalCandidates: candidates.length,
      criticalCount,
      candidates,
    });
  }
}

import { Injectable, NotFoundException } from "@nestjs/common";

import {
  CalendarExceptionSchema,
  CalendarSchema,
  type CreateCalendar,
  CreateCalendarSchema,
  type CreateCalendarException,
  CreateCalendarExceptionSchema,
  type UpdateCalendar
} from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";

@Injectable()
export class CalendarsService {
  async listCalendars(projectId: string) {
    const calendars = await prisma.calendar.findMany({
      where: { projectId },
      include: { exceptions: true },
      orderBy: { createdAt: "asc" }
    });

    return CalendarSchema.array().parse(
      calendars.map((c) => ({
        id: c.id,
        projectId: c.projectId,
        name: c.name,
        workDays: c.workDays,
        hoursPerDay: c.hoursPerDay,
        isDefault: c.isDefault,
        createdAt: c.createdAt.toISOString(),
        updatedAt: c.updatedAt.toISOString()
      }))
    );
  }

  async createCalendar(body: CreateCalendar) {
    const input = CreateCalendarSchema.parse(body);

    const calendar = await prisma.calendar.create({
      data: {
        projectId: input.projectId,
        name: input.name,
        workDays: input.workDays,
        hoursPerDay: input.hoursPerDay,
        isDefault: input.isDefault
      }
    });

    return CalendarSchema.parse({
      ...calendar,
      createdAt: calendar.createdAt.toISOString(),
      updatedAt: calendar.updatedAt.toISOString()
    });
  }

  async updateCalendar(id: string, body: UpdateCalendar) {
    const existing = await prisma.calendar.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Calendar ${id} not found`);

    const calendar = await prisma.calendar.update({
      where: { id },
      data: body
    });

    return CalendarSchema.parse({
      ...calendar,
      createdAt: calendar.createdAt.toISOString(),
      updatedAt: calendar.updatedAt.toISOString()
    });
  }

  async deleteCalendar(id: string) {
    const existing = await prisma.calendar.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Calendar ${id} not found`);
    await prisma.calendar.delete({ where: { id } });
  }

  // ── Exceptions ───────────────────────────────

  async listExceptions(calendarId: string) {
    const exceptions = await prisma.calendarException.findMany({
      where: { calendarId },
      orderBy: { date: "asc" }
    });

    return CalendarExceptionSchema.array().parse(
      exceptions.map((e) => ({
        id: e.id,
        calendarId: e.calendarId,
        date: e.date.toISOString().split("T")[0],
        isWorking: e.isWorking,
        description: e.description
      }))
    );
  }

  async createException(body: CreateCalendarException) {
    const input = CreateCalendarExceptionSchema.parse(body);

    const exception = await prisma.calendarException.create({
      data: {
        calendarId: input.calendarId,
        date: new Date(input.date),
        isWorking: input.isWorking,
        description: input.description
      }
    });

    return CalendarExceptionSchema.parse({
      id: exception.id,
      calendarId: exception.calendarId,
      date: exception.date.toISOString().split("T")[0],
      isWorking: exception.isWorking,
      description: exception.description
    });
  }

  async deleteException(id: string) {
    const existing = await prisma.calendarException.findUnique({
      where: { id }
    });
    if (!existing)
      throw new NotFoundException(`Calendar exception ${id} not found`);
    await prisma.calendarException.delete({ where: { id } });
  }
}

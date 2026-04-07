import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query
} from "@nestjs/common";

import type {
  CreateCalendar,
  CreateCalendarException,
  UpdateCalendar
} from "@schedulepro/contracts";

import { CalendarsService } from "./calendars.service";

@Controller("calendars")
export class CalendarsController {
  constructor(private readonly calendarsService: CalendarsService) {}

  @Get()
  listCalendars(@Query("projectId") projectId: string) {
    return this.calendarsService.listCalendars(projectId);
  }

  @Post()
  createCalendar(@Body() body: CreateCalendar) {
    return this.calendarsService.createCalendar(body);
  }

  @Patch(":id")
  updateCalendar(@Param("id") id: string, @Body() body: UpdateCalendar) {
    return this.calendarsService.updateCalendar(id, body);
  }

  @Delete(":id")
  deleteCalendar(@Param("id") id: string) {
    return this.calendarsService.deleteCalendar(id);
  }

  // ── Exceptions ───────────────────────────────

  @Get(":calendarId/exceptions")
  listExceptions(@Param("calendarId") calendarId: string) {
    return this.calendarsService.listExceptions(calendarId);
  }

  @Post("exceptions")
  createException(@Body() body: CreateCalendarException) {
    return this.calendarsService.createException(body);
  }

  @Delete("exceptions/:id")
  deleteException(@Param("id") id: string) {
    return this.calendarsService.deleteException(id);
  }
}

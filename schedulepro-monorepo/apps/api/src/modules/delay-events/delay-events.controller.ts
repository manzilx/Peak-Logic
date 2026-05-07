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
  CreateDelayEvent,
  UpdateDelayEvent,
  UpdateDelayEventStatus,
  SuggestDelayActivitiesRequest
} from "@schedulepro/contracts";
import { SuggestDelayActivitiesRequestSchema } from "@schedulepro/contracts";

import { DelayEventsService } from "./delay-events.service";

@Controller("delay-events")
export class DelayEventsController {
  constructor(private readonly delayEventsService: DelayEventsService) {}

  @Get()
  listDelayEvents(@Query("projectId") projectId: string) {
    return this.delayEventsService.listDelayEvents(projectId);
  }

  @Get(":id")
  getDelayEvent(@Param("id") id: string) {
    return this.delayEventsService.getDelayEvent(id);
  }

  @Post()
  createDelayEvent(@Body() body: CreateDelayEvent) {
    return this.delayEventsService.createDelayEvent(body);
  }

  @Patch(":id")
  updateDelayEvent(
    @Param("id") id: string,
    @Body() body: UpdateDelayEvent
  ) {
    return this.delayEventsService.updateDelayEvent(id, body);
  }

  @Patch(":id/status")
  updateStatus(
    @Param("id") id: string,
    @Body() body: UpdateDelayEventStatus
  ) {
    return this.delayEventsService.updateStatus(id, body);
  }

  @Delete(":id")
  deleteDelayEvent(@Param("id") id: string) {
    return this.delayEventsService.deleteDelayEvent(id);
  }

  /**
   * Suggest activities exposed to a delay window. POST so the caller
   * can pass start_date + duration in the body without URL escaping.
   * The response feeds the "Suggest activities" button in the form
   * picker — replaces the current "I have to know which activities to
   * pick" pain.
   */
  @Post("suggest-activities")
  suggestActivities(@Body() body: SuggestDelayActivitiesRequest) {
    const parsed = SuggestDelayActivitiesRequestSchema.parse(body);
    return this.delayEventsService.suggestActivities(parsed);
  }
}

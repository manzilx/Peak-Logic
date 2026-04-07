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
  UpdateDelayEventStatus
} from "@schedulepro/contracts";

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
}

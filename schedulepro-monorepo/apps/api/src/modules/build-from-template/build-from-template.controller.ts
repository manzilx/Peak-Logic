import { Body, Controller, Get, HttpCode, HttpStatus, Post, UseGuards } from "@nestjs/common";

import type { BuildFromTemplateRequest } from "@schedulepro/contracts";

import { SchedulerAccessGuard } from "../../common/guards/scheduler-access.guard";
import { BuildFromTemplateService } from "./build-from-template.service";

/**
 * Endpoints for the "Build from Scratch" workflow.
 *
 *   GET  /schedule-templates              → list available templates
 *   POST /projects/build-from-template    → build into an empty project
 */
@Controller()
export class BuildFromTemplateController {
  constructor(private readonly service: BuildFromTemplateService) {}

  @Get("schedule-templates")
  list() {
    return this.service.listTemplates();
  }

  @Post("projects/build-from-template")
  @UseGuards(SchedulerAccessGuard)
  @HttpCode(HttpStatus.OK)
  build(@Body() body: BuildFromTemplateRequest) {
    return this.service.build(body);
  }
}

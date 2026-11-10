import { Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from "@nestjs/common";

import {
  RunInlineCpmRequestSchema,
  type RunInlineCpmRequest,
  type RunInlineCpmResponse,
} from "@schedulepro/contracts";

import { SchedulerAccessGuard } from "../../common/guards/scheduler-access.guard";
import { CpmService } from "./cpm.service";

/**
 * Stateless / inline CPM endpoint.
 *
 *   POST /cpm/run-inline
 *
 * Forwards activities + dependencies straight to the Python
 * scheduler engine's `/cpm/run-inline` route. Used by the Build-
 * from-Scratch wizard's editor for live ES/EF/LS/LF preview.
 */
@Controller("cpm")
export class CpmController {
  constructor(private readonly service: CpmService) {}

  @Post("run-inline")
  @UseGuards(SchedulerAccessGuard)
  @HttpCode(HttpStatus.OK)
  async runInline(
    @Body() body: RunInlineCpmRequest
  ): Promise<RunInlineCpmResponse> {
    const parsed = RunInlineCpmRequestSchema.parse(body);
    return this.service.runInline(parsed);
  }
}

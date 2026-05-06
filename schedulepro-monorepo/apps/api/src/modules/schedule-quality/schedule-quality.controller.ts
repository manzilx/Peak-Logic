import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  HttpCode,
  HttpStatus,
} from "@nestjs/common";

import {
  RunScheduleQualitySchema,
  AutoFixScheduleQualitySchema,
  type RunScheduleQuality,
  type AutoFixScheduleQuality,
} from "@schedulepro/contracts";

import { ScheduleQualityService } from "./schedule-quality.service";

/**
 * Schedule Quality endpoints — all scoped to a project.
 *
 *   GET    /projects/:projectId/quality            → latest report (or null)
 *   GET    /projects/:projectId/quality/history    → last N runs (trend)
 *   POST   /projects/:projectId/quality/run        → recompute on demand
 *   POST   /projects/:projectId/quality/auto-fix   → apply known one-shot fix
 */
@Controller("projects/:projectId/quality")
export class ScheduleQualityController {
  constructor(private readonly service: ScheduleQualityService) {}

  @Get()
  async getLatest(@Param("projectId") projectId: string) {
    return this.service.getLatest(projectId);
  }

  @Get("history")
  async getHistory(
    @Param("projectId") projectId: string,
    @Query("limit") limit?: string
  ) {
    const n = limit ? Math.min(100, Math.max(1, parseInt(limit, 10) || 20)) : 20;
    return this.service.getHistory(projectId, n);
  }

  @Post("run")
  @HttpCode(HttpStatus.OK)
  async runAssessment(
    @Param("projectId") projectId: string,
    @Body() body: RunScheduleQuality
  ) {
    const parsed = RunScheduleQualitySchema.parse(body ?? {});
    return this.service.runAssessment(projectId, parsed.triggeredBy);
  }

  @Post("auto-fix")
  @HttpCode(HttpStatus.OK)
  async autoFix(
    @Param("projectId") projectId: string,
    @Body() body: AutoFixScheduleQuality
  ) {
    const parsed = AutoFixScheduleQualitySchema.parse(body);
    return this.service.autoFix(projectId, parsed);
  }
}

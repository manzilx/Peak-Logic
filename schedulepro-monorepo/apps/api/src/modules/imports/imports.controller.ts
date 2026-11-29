import { Body, Controller, Delete, Get, Param, Post, Query, UseGuards } from "@nestjs/common";

import type { CreateImportJob } from "@schedulepro/contracts";

import { SchedulerAccessGuard } from "../../common/guards/scheduler-access.guard";
import { ImportsService } from "./imports.service";

/**
 * Parse an optional numeric query param, ignoring anything that isn't a
 * finite number. Returning undefined (not NaN) matters: NaN would defeat
 * the service's default parameters and reach Prisma as `skip: NaN`, which
 * throws — turning `?page=abc` into a 500 instead of being ignored.
 */
function parsePositiveInt(value?: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

@Controller("imports")
export class ImportsController {
  constructor(private readonly importsService: ImportsService) {}

  @Get()
  listImportJobs(
    @Query("projectId") projectId: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string
  ) {
    return this.importsService.listJobs(
      projectId,
      parsePositiveInt(page),
      parsePositiveInt(pageSize)
    );
  }

  @Get(":id")
  getImportJob(@Param("id") id: string) {
    return this.importsService.getJob(id);
  }

  @Post()
  // All formats are gated: the guard is per route, and an XER import runs the engine on the worker's credential.
  @UseGuards(SchedulerAccessGuard)
  createImportJob(@Body() body: CreateImportJob) {
    return this.importsService.createJob(body);
  }

  @Delete(":id")
  deleteImportJob(@Param("id") id: string) {
    return this.importsService.deleteJob(id);
  }
}

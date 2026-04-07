import { Body, Controller, Get, Param, Post, Query } from "@nestjs/common";

import type { CreateExportJob } from "@schedulepro/contracts";

import { ExportsService } from "./exports.service";

@Controller("exports")
export class ExportsController {
  constructor(private readonly exportsService: ExportsService) {}

  @Get()
  listExportJobs(@Query("projectId") projectId: string) {
    return this.exportsService.listJobs(projectId);
  }

  @Get(":id")
  getExportJob(@Param("id") id: string) {
    return this.exportsService.getJob(id);
  }

  @Post()
  createExportJob(@Body() body: CreateExportJob) {
    return this.exportsService.createJob(body);
  }
}

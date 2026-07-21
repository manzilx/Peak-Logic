import { Body, Controller, Delete, Get, Param, Post, Query } from "@nestjs/common";

import type { CreateImportJob } from "@schedulepro/contracts";

import { ImportsService } from "./imports.service";

@Controller("imports")
export class ImportsController {
  constructor(private readonly importsService: ImportsService) {}

  @Get()
  listImportJobs(@Query("projectId") projectId: string) {
    return this.importsService.listJobs(projectId);
  }

  @Get(":id")
  getImportJob(@Param("id") id: string) {
    return this.importsService.getJob(id);
  }

  @Post()
  createImportJob(@Body() body: CreateImportJob) {
    return this.importsService.createJob(body);
  }

  @Delete(":id")
  deleteImportJob(@Param("id") id: string) {
    return this.importsService.deleteJob(id);
  }
}

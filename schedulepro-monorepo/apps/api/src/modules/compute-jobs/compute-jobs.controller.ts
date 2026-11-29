import { Body, Controller, Get, Post, Query, UseGuards } from "@nestjs/common";

import type { CreateComputeJob } from "@schedulepro/contracts";

import { SchedulerAccessGuard } from "../../common/guards/scheduler-access.guard";
import { ComputeJobsService } from "./compute-jobs.service";

@Controller("compute-jobs")
export class ComputeJobsController {
  constructor(private readonly computeJobsService: ComputeJobsService) {}

  @Post()
  @UseGuards(SchedulerAccessGuard)
  async createComputeJob(@Body() body: CreateComputeJob) {
    return this.computeJobsService.createJob(body);
  }

  @Get()
  async listComputeJobs(@Query("projectId") projectId?: string) {
    return this.computeJobsService.listJobs(projectId);
  }
}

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

import type { CreateActivity, UpdateActivity } from "@schedulepro/contracts";

import { ActivitiesService } from "./activities.service";

@Controller("activities")
export class ActivitiesController {
  constructor(private readonly activitiesService: ActivitiesService) {}

  @Get()
  listActivities(
    @Query("projectId") projectId: string,
    @Query("wbsId") wbsId?: string,
    @Query("status") status?: string,
    @Query("isCritical") isCritical?: string,
    @Query("search") search?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string
  ) {
    return this.activitiesService.listActivities({
      projectId,
      wbsId,
      status: status as "not_started" | "in_progress" | "complete" | undefined,
      isCritical: isCritical === "true" ? true : isCritical === "false" ? false : undefined,
      search,
      page: page ? Number.parseInt(page, 10) : 1,
      pageSize: pageSize ? Number.parseInt(pageSize, 10) : 50
    });
  }

  @Get("stats")
  getStats(@Query("projectId") projectId: string) {
    return this.activitiesService.getStats(projectId);
  }

  @Get(":id")
  getActivity(@Param("id") id: string) {
    return this.activitiesService.getActivity(id);
  }

  @Post()
  createActivity(@Body() body: CreateActivity) {
    return this.activitiesService.createActivity(body);
  }

  @Post("bulk-import")
  bulkImport(
    @Body()
    body: {
      projectId: string;
      wbs: Array<{ code: string; name: string; parentCode?: string | null }>;
      activities: Array<{
        code: string;
        name: string;
        wbsCode: string;
        duration: number;
        activityType?: string;
        description?: string;
        constraintType?: string;
        constraintDate?: string;
      }>;
      dependencies: Array<{
        predecessorCode: string;
        successorCode: string;
        type?: string;
        lag?: number;
      }>;
    }
  ) {
    return this.activitiesService.bulkImport(body.projectId, {
      wbs: body.wbs,
      activities: body.activities,
      dependencies: body.dependencies
    });
  }

  @Patch(":id")
  updateActivity(@Param("id") id: string, @Body() body: UpdateActivity) {
    return this.activitiesService.updateActivity(id, body);
  }

  @Delete(":id")
  deleteActivity(@Param("id") id: string) {
    return this.activitiesService.deleteActivity(id);
  }
}

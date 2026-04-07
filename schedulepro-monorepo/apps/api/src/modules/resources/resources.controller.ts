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
  CreateResource,
  CreateResourceAssignment,
  UpdateResource
} from "@schedulepro/contracts";

import { ResourcesService } from "./resources.service";

@Controller("resources")
export class ResourcesController {
  constructor(private readonly resourcesService: ResourcesService) {}

  @Get()
  listResources(@Query("projectId") projectId: string) {
    return this.resourcesService.listResources(projectId);
  }

  @Get("with-assignments")
  listResourcesWithAssignments(@Query("projectId") projectId: string) {
    return this.resourcesService.listResourcesWithAssignments(projectId);
  }

  @Post()
  createResource(@Body() body: CreateResource) {
    return this.resourcesService.createResource(body);
  }

  @Patch(":id")
  updateResource(@Param("id") id: string, @Body() body: UpdateResource) {
    return this.resourcesService.updateResource(id, body);
  }

  @Delete(":id")
  deleteResource(@Param("id") id: string) {
    return this.resourcesService.deleteResource(id);
  }

  // ── Assignments ──────────────────────────────

  @Get("assignments")
  listAssignments(@Query("activityId") activityId: string) {
    return this.resourcesService.listAssignments(activityId);
  }

  @Post("assignments")
  createAssignment(@Body() body: CreateResourceAssignment) {
    return this.resourcesService.createAssignment(body);
  }

  @Delete("assignments/:id")
  deleteAssignment(@Param("id") id: string) {
    return this.resourcesService.deleteAssignment(id);
  }
}

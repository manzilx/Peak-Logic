import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query
} from "@nestjs/common";

import type { CreateDependency } from "@schedulepro/contracts";

import { DependenciesService } from "./dependencies.service";

@Controller("dependencies")
export class DependenciesController {
  constructor(private readonly dependenciesService: DependenciesService) {}

  @Get()
  listDependencies(@Query("projectId") projectId: string) {
    return this.dependenciesService.listDependencies(projectId);
  }

  @Post()
  createDependency(@Body() body: CreateDependency) {
    return this.dependenciesService.createDependency(body);
  }

  @Delete(":id")
  deleteDependency(@Param("id") id: string) {
    return this.dependenciesService.deleteDependency(id);
  }
}

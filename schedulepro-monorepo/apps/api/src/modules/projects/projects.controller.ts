import { Controller, Delete, Get, Param } from "@nestjs/common";

import { ProjectsService } from "./projects.service";

@Controller("projects")
export class ProjectsController {
  constructor(private readonly projectsService: ProjectsService) {}

  @Get()
  getProjects() {
    return this.projectsService.listProjects();
  }

  @Get(":id")
  getProject(@Param("id") id: string) {
    return this.projectsService.getProject(id);
  }

  @Delete(":id")
  deleteProject(@Param("id") id: string) {
    return this.projectsService.deleteProject(id);
  }
}

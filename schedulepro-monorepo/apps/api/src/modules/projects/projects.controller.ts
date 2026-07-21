import { Controller, Delete, Get, Param, Req } from "@nestjs/common";

import type { Session } from "@schedulepro/contracts";
import { ProjectsService } from "./projects.service";

@Controller("projects")
export class ProjectsController {
  constructor(private readonly projectsService: ProjectsService) {}

  @Get()
  getProjects(@Req() request: { session: Session }) {
    return this.projectsService.listProjects(request.session.organizationId);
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

import { Injectable, NotFoundException } from "@nestjs/common";

import { ProjectSummarySchema } from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";

@Injectable()
export class ProjectsService {
  async getProject(id: string) {
    const project = await prisma.project.findUnique({ where: { id } });
    if (!project) throw new NotFoundException(`Project ${id} not found`);

    return ProjectSummarySchema.parse({
      id: project.id,
      organizationId: project.organizationId,
      name: project.name,
      status: project.status.toLowerCase(),
      dataDate: project.dataDate?.toISOString() ?? null,
      startDate: project.startDate?.toISOString().split("T")[0] ?? null,
    });
  }

  async listProjects(organizationId: string) {
    const projects = await prisma.project.findMany({
      where: { organizationId },
      orderBy: { createdAt: "desc" }
    });

    return ProjectSummarySchema.array().parse(
      projects.map((project: (typeof projects)[number]) => ({
        id: project.id,
        organizationId: project.organizationId,
        name: project.name,
        status: project.status.toLowerCase(),
        dataDate: project.dataDate?.toISOString() ?? null
      }))
    );
  }

  async deleteProject(id: string) {
    const project = await prisma.project.findUnique({ where: { id } });
    if (!project) throw new NotFoundException(`Project ${id} not found`);

    // Cascade delete handles all child records (activities, dependencies, baselines, etc.)
    await prisma.project.delete({ where: { id } });

    return { deleted: true, id, name: project.name };
  }
}

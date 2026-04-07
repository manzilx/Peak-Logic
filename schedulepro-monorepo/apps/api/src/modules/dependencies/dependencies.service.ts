import {
  BadRequestException,
  Injectable,
  NotFoundException
} from "@nestjs/common";

import {
  type CreateDependency,
  CreateDependencySchema,
  DependencySchema
} from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";

const typeMap: Record<string, string> = {
  fs: "FS",
  ss: "SS",
  ff: "FF",
  sf: "SF"
};

@Injectable()
export class DependenciesService {
  async listDependencies(projectId: string) {
    const deps = await prisma.dependency.findMany({
      where: {
        predecessor: { projectId }
      },
      orderBy: { predecessorId: "asc" }
    });

    return DependencySchema.array().parse(
      deps.map((d) => ({
        id: d.id,
        predecessorId: d.predecessorId,
        successorId: d.successorId,
        type: d.type.toLowerCase(),
        lagDays: d.lagDays
      }))
    );
  }

  async createDependency(body: CreateDependency) {
    const input = CreateDependencySchema.parse(body);

    if (input.predecessorId === input.successorId) {
      throw new BadRequestException("An activity cannot depend on itself");
    }

    const dep = await prisma.dependency.create({
      data: {
        predecessorId: input.predecessorId,
        successorId: input.successorId,
        type: (typeMap[input.type] ?? "FS") as "FS",
        lagDays: input.lagDays
      }
    });

    return DependencySchema.parse({
      id: dep.id,
      predecessorId: dep.predecessorId,
      successorId: dep.successorId,
      type: dep.type.toLowerCase(),
      lagDays: dep.lagDays
    });
  }

  async deleteDependency(id: string) {
    const existing = await prisma.dependency.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Dependency ${id} not found`);
    await prisma.dependency.delete({ where: { id } });
  }
}

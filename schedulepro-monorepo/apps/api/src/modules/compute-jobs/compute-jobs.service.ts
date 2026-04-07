import { Injectable, NotFoundException } from "@nestjs/common";

import {
  ComputeJobSchema,
  CreateComputeJobSchema,
  type CreateComputeJob
} from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";

const jobTypeMap = {
  cpm: "CPM",
  tia: "TIA",
  monte_carlo: "MONTE_CARLO",
  optioneering: "OPTIONEERING",
  resource_leveling: "RESOURCE_LEVELING"
} as const;

import { ComputeQueueService } from "./compute-queue.service";

@Injectable()
export class ComputeJobsService {
  constructor(private readonly computeQueueService: ComputeQueueService) {}

  async listJobs(projectId?: string) {
    const jobs = await prisma.computeJob.findMany({
      where: projectId ? { projectId } : undefined,
      orderBy: { createdAt: "desc" },
      take: 20
    });

    return ComputeJobSchema.array().parse(
      jobs.map((job) => ({
        id: job.id,
        projectId: job.projectId,
        type: job.type.toLowerCase(),
        status: job.status.toLowerCase(),
        errorMessage: job.errorMessage,
        result: job.result
      }))
    );
  }

  async createJob(body: CreateComputeJob) {
    const input = CreateComputeJobSchema.parse(body);
    const project = await prisma.project.findUnique({
      where: { id: input.projectId },
      select: { id: true }
    });

    if (!project) {
      throw new NotFoundException(`Project ${input.projectId} was not found`);
    }

    const { projectId, type, ...rest } = input;
    const params = Object.keys(rest).length > 0 ? rest : undefined;

    const job = await prisma.computeJob.create({
      data: {
        projectId,
        type: jobTypeMap[type],
        status: "QUEUED",
        params: params ?? undefined
      }
    });

    try {
      await this.computeQueueService.enqueue({ computeJobId: job.id });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to enqueue compute job";

      const failedJob = await prisma.computeJob.update({
        where: { id: job.id },
        data: {
          status: "FAILED",
          errorMessage: message,
          finishedAt: new Date()
        }
      });

      return ComputeJobSchema.parse({
        id: failedJob.id,
        projectId: failedJob.projectId,
        type: input.type,
        status: failedJob.status.toLowerCase(),
        errorMessage: failedJob.errorMessage,
        result: failedJob.result
      });
    }

    return ComputeJobSchema.parse({
      id: job.id,
      projectId: job.projectId,
      type: input.type,
      status: job.status.toLowerCase(),
      errorMessage: job.errorMessage,
      result: job.result
    });
  }
}

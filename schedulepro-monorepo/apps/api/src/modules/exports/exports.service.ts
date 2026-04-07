import { Injectable, NotFoundException } from "@nestjs/common";

import {
  CreateExportJobSchema,
  ExportJobSchema,
  type CreateExportJob
} from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";

import { ExportQueueService } from "./export-queue.service";

const formatMap = {
  pdf: "PDF",
  xlsx: "XLSX",
  csv: "CSV",
  json: "JSON"
} as const;

@Injectable()
export class ExportsService {
  constructor(private readonly exportQueueService: ExportQueueService) {}

  async listJobs(projectId: string) {
    const jobs = await prisma.exportJob.findMany({
      where: { projectId },
      orderBy: { createdAt: "desc" },
      take: 50
    });

    return ExportJobSchema.array().parse(
      jobs.map((j) => ({
        id: j.id,
        projectId: j.projectId,
        format: j.format.toLowerCase(),
        status: j.status.toLowerCase(),
        fileName: j.fileName,
        fileUrl: j.fileUrl,
        fileSize: j.fileSize,
        errorLog: j.errorLog,
        createdAt: j.createdAt.toISOString()
      }))
    );
  }

  async getJob(id: string) {
    const job = await prisma.exportJob.findUnique({ where: { id } });
    if (!job) throw new NotFoundException(`Export job ${id} not found`);

    return ExportJobSchema.parse({
      id: job.id,
      projectId: job.projectId,
      format: job.format.toLowerCase(),
      status: job.status.toLowerCase(),
      fileName: job.fileName,
      fileUrl: job.fileUrl,
      fileSize: job.fileSize,
      errorLog: job.errorLog,
      createdAt: job.createdAt.toISOString()
    });
  }

  async createJob(body: CreateExportJob) {
    const input = CreateExportJobSchema.parse(body);

    const project = await prisma.project.findUnique({
      where: { id: input.projectId },
      select: { id: true, name: true }
    });

    if (!project) {
      throw new NotFoundException(`Project ${input.projectId} was not found`);
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const fileName = `${project.name.replace(/\s+/g, "_")}_${timestamp}.${input.format}`;

    const job = await prisma.exportJob.create({
      data: {
        projectId: input.projectId,
        format: formatMap[input.format],
        fileName,
        status: "PENDING"
      }
    });

    try {
      await this.exportQueueService.enqueue({ exportJobId: job.id });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to enqueue export job";

      const failedJob = await prisma.exportJob.update({
        where: { id: job.id },
        data: {
          status: "FAILED",
          errorLog: message,
          finishedAt: new Date()
        }
      });

      return ExportJobSchema.parse({
        id: failedJob.id,
        projectId: failedJob.projectId,
        format: input.format,
        status: failedJob.status.toLowerCase(),
        fileName: failedJob.fileName,
        fileUrl: failedJob.fileUrl,
        fileSize: failedJob.fileSize,
        errorLog: failedJob.errorLog,
        createdAt: failedJob.createdAt.toISOString()
      });
    }

    return ExportJobSchema.parse({
      id: job.id,
      projectId: job.projectId,
      format: input.format,
      status: job.status.toLowerCase(),
      fileName: job.fileName,
      fileUrl: job.fileUrl,
      fileSize: job.fileSize,
      errorLog: job.errorLog,
      createdAt: job.createdAt.toISOString()
    });
  }
}

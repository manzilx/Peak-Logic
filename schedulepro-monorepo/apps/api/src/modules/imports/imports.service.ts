import { Injectable, NotFoundException, BadRequestException } from "@nestjs/common";

import {
  CreateImportJobSchema,
  ImportJobSchema,
  type CreateImportJob
} from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";

import { ImportQueueService } from "./import-queue.service";

const formatMap = {
  xer: "XER",
  xlsx: "XLSX",
  csv: "CSV"
} as const;

@Injectable()
export class ImportsService {
  constructor(private readonly importQueueService: ImportQueueService) {}

  async listJobs(projectId: string) {
    const jobs = await prisma.importJob.findMany({
      where: { projectId },
      orderBy: { createdAt: "desc" },
      take: 50,
      // Deliberately exclude fileUrl — it holds the entire uploaded file
      // as a base64 data URI. No client reads it; only the worker does,
      // directly via Prisma.
      select: {
        id: true,
        projectId: true,
        format: true,
        status: true,
        fileName: true,
        activitiesCreated: true,
        errorLog: true,
        createdAt: true
      }
    });

    return ImportJobSchema.array().parse(
      jobs.map((j) => ({
        id: j.id,
        projectId: j.projectId,
        format: j.format.toLowerCase(),
        status: j.status.toLowerCase(),
        fileName: j.fileName,
        activitiesCreated: j.activitiesCreated,
        errorLog: j.errorLog,
        createdAt: j.createdAt.toISOString()
      }))
    );
  }

  async getJob(id: string) {
    const job = await prisma.importJob.findUnique({
      where: { id },
      select: {
        id: true,
        projectId: true,
        format: true,
        status: true,
        fileName: true,
        activitiesCreated: true,
        errorLog: true,
        createdAt: true
      }
    });
    if (!job) throw new NotFoundException(`Import job ${id} not found`);

    return ImportJobSchema.parse({
      id: job.id,
      projectId: job.projectId,
      format: job.format.toLowerCase(),
      status: job.status.toLowerCase(),
      fileName: job.fileName,
      activitiesCreated: job.activitiesCreated,
      errorLog: job.errorLog,
      createdAt: job.createdAt.toISOString()
    });
  }

  async deleteJob(id: string) {
    const job = await prisma.importJob.findUnique({
      where: { id },
      select: { id: true }
    });
    if (!job) throw new NotFoundException(`Import job ${id} not found`);

    // Pull any still-queued BullMQ job first so the worker can't start
    // an import whose record is about to disappear. Best-effort — see
    // ImportQueueService.remove.
    await this.importQueueService.remove(id);

    await prisma.importJob.delete({ where: { id } });
  }

  async createJob(body: CreateImportJob) {
    const input = CreateImportJobSchema.parse(body);

    if (!input.fileUrl && !input.fileContent) {
      throw new BadRequestException("Either fileUrl or fileContent (base64) is required");
    }

    const project = await prisma.project.findUnique({
      where: { id: input.projectId },
      select: { id: true }
    });

    if (!project) {
      throw new NotFoundException(`Project ${input.projectId} was not found`);
    }

    // Store file content as data URI so the worker can access it
    // (API and Worker run in separate containers with no shared filesystem)
    let fileUrl = input.fileUrl ?? "";
    if (input.fileContent) {
      const ext = input.fileName.split(".").pop()?.toLowerCase() ?? "bin";
      const mimeMap: Record<string, string> = { xer: "application/octet-stream", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", csv: "text/csv" };
      const mime = mimeMap[ext] ?? "application/octet-stream";
      fileUrl = `data:${mime};base64,${input.fileContent}`;
    }

    const job = await prisma.importJob.create({
      data: {
        projectId: input.projectId,
        format: formatMap[input.format],
        fileName: input.fileName,
        fileUrl,
        status: "PENDING"
      }
    });

    try {
      await this.importQueueService.enqueue({ importJobId: job.id });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to enqueue import job";

      const failedJob = await prisma.importJob.update({
        where: { id: job.id },
        data: {
          status: "FAILED",
          errorLog: message,
          finishedAt: new Date()
        }
      });

      return ImportJobSchema.parse({
        id: failedJob.id,
        projectId: failedJob.projectId,
        format: input.format,
        status: failedJob.status.toLowerCase(),
        fileName: failedJob.fileName,
        activitiesCreated: failedJob.activitiesCreated,
        errorLog: failedJob.errorLog,
        createdAt: failedJob.createdAt.toISOString()
      });
    }

    return ImportJobSchema.parse({
      id: job.id,
      projectId: job.projectId,
      format: input.format,
      status: job.status.toLowerCase(),
      fileName: job.fileName,
      activitiesCreated: job.activitiesCreated,
      errorLog: job.errorLog,
      createdAt: job.createdAt.toISOString()
    });
  }
}

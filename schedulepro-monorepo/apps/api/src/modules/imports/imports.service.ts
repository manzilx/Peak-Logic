import { Injectable, NotFoundException, BadRequestException } from "@nestjs/common";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  CreateImportJobSchema,
  ImportJobSchema,
  type CreateImportJob
} from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";

import { ImportQueueService } from "./import-queue.service";

const UPLOAD_DIR = join(process.cwd(), "uploads");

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
      take: 50
    });

    return ImportJobSchema.array().parse(
      jobs.map((j) => ({
        id: j.id,
        projectId: j.projectId,
        format: j.format.toLowerCase(),
        status: j.status.toLowerCase(),
        fileName: j.fileName,
        fileUrl: j.fileUrl,
        activitiesCreated: j.activitiesCreated,
        errorLog: j.errorLog,
        createdAt: j.createdAt.toISOString()
      }))
    );
  }

  async getJob(id: string) {
    const job = await prisma.importJob.findUnique({ where: { id } });
    if (!job) throw new NotFoundException(`Import job ${id} not found`);

    return ImportJobSchema.parse({
      id: job.id,
      projectId: job.projectId,
      format: job.format.toLowerCase(),
      status: job.status.toLowerCase(),
      fileName: job.fileName,
      fileUrl: job.fileUrl,
      activitiesCreated: job.activitiesCreated,
      errorLog: job.errorLog,
      createdAt: job.createdAt.toISOString()
    });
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

    // If base64 content provided, save to disk
    let fileUrl = input.fileUrl ?? "";
    if (input.fileContent) {
      mkdirSync(UPLOAD_DIR, { recursive: true });
      const ext = input.fileName.split(".").pop()?.toLowerCase() ?? "bin";
      const localName = `${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`;
      const localPath = join(UPLOAD_DIR, localName);
      writeFileSync(localPath, Buffer.from(input.fileContent, "base64"));
      fileUrl = `file://${localPath}`;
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
        fileUrl: failedJob.fileUrl,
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
      fileUrl: job.fileUrl,
      activitiesCreated: job.activitiesCreated,
      errorLog: job.errorLog,
      createdAt: job.createdAt.toISOString()
    });
  }
}

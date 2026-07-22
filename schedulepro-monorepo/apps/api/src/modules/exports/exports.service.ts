import { Injectable, Logger, NotFoundException } from "@nestjs/common";

import {
  CreateExportJobSchema,
  ExportJobSchema,
  type CreateExportJob
} from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";
import { getStorage, isStorageUrl } from "@schedulepro/storage";

import { ExportQueueService } from "./export-queue.service";

const formatMap = {
  pdf: "PDF",
  xlsx: "XLSX",
  csv: "CSV",
  json: "JSON"
} as const;

@Injectable()
export class ExportsService {
  private readonly logger = new Logger(ExportsService.name);

  constructor(private readonly exportQueueService: ExportQueueService) {}

  /**
   * Old rows hold data: URIs (returned untouched — backward compat is
   * forever); new rows hold s3:// references that the browser cannot
   * open, so we mint a presigned GET URL per read. Presigning is local
   * crypto (no network), but if it fails we hide the link rather than
   * 500 the whole jobs panel.
   */
  private async resolveFileUrl(
    fileUrl: string | null,
    fileName: string
  ): Promise<string | null> {
    if (!fileUrl || !isStorageUrl(fileUrl)) return fileUrl;
    const storage = getStorage((m) => this.logger.error(m));
    if (!storage) {
      this.logger.error(
        `Export file ${fileUrl} lives in object storage but the API has no S3_* configuration — download link suppressed`
      );
      return null;
    }
    try {
      return await storage.presignGetUrl(fileUrl, {
        expiresInSeconds: 3600,
        downloadFileName: fileName
      });
    } catch (error) {
      this.logger.error(
        `Failed to presign ${fileUrl}: ${error instanceof Error ? error.message : String(error)}`
      );
      return null;
    }
  }

  async listJobs(projectId: string) {
    const jobs = await prisma.exportJob.findMany({
      where: { projectId },
      orderBy: { createdAt: "desc" },
      take: 50
    });

    return ExportJobSchema.array().parse(
      await Promise.all(
        jobs.map(async (j) => ({
          id: j.id,
          projectId: j.projectId,
          format: j.format.toLowerCase(),
          status: j.status.toLowerCase(),
          fileName: j.fileName,
          fileUrl: await this.resolveFileUrl(j.fileUrl, j.fileName),
          fileSize: j.fileSize,
          errorLog: j.errorLog,
          createdAt: j.createdAt.toISOString()
        }))
      )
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
      fileUrl: await this.resolveFileUrl(job.fileUrl, job.fileName),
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
        fileUrl: await this.resolveFileUrl(failedJob.fileUrl, failedJob.fileName),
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
      fileUrl: await this.resolveFileUrl(job.fileUrl, job.fileName),
      fileSize: job.fileSize,
      errorLog: job.errorLog,
      createdAt: job.createdAt.toISOString()
    });
  }
}

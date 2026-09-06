import { Injectable, Logger } from "@nestjs/common";
import type { OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { QueueEvents, Worker } from "bullmq";

import {
  EXPORT_QUEUE_NAME,
  ExportQueuePayloadSchema,
  RUN_EXPORT_JOB
} from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";
import { buildExportObjectKey, getStorage } from "@schedulepro/storage";

import { RedisConnection } from "../../integrations/redis/redis.connection";
import { JobProgressService } from "../../services/job-progress.service";
import { buildActivitiesXlsx, XLSX_CONTENT_TYPE } from "./xlsx";

@Injectable()
export class ExportQueueWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ExportQueueWorker.name);
  private worker: Worker | null = null;
  private queueEvents: QueueEvents | null = null;

  constructor(
    private readonly redisConnection: RedisConnection,
    private readonly jobProgressService: JobProgressService
  ) {}

  async onModuleInit() {
    const connection = this.redisConnection.getClient();

    this.queueEvents = new QueueEvents(EXPORT_QUEUE_NAME, { connection });
    this.worker = new Worker(
      EXPORT_QUEUE_NAME,
      async (job) => {
        if (job.name !== RUN_EXPORT_JOB) {
          this.logger.warn(`Skipping unsupported export job name: ${job.name}`);
          return;
        }

        const payload = ExportQueuePayloadSchema.parse(job.data);
        await this.processExportJob(payload.exportJobId);
      },
      {
        connection,
        concurrency: 2
      }
    );

    this.worker.on("completed", (job) => {
      if (job) {
        this.jobProgressService.report(job.id ?? "unknown", "export-completed");
      }
    });

    this.worker.on("failed", (job, error) => {
      this.jobProgressService.report(
        job?.id ?? "unknown",
        `export-failed:${error.message}`
      );
    });

    this.worker.on("error", (e) =>
      this.logger.error(`Export worker error: ${e.message}`, e.stack)
    );

    this.queueEvents.on("error", (e) =>
      this.logger.error(`Export queue events error: ${e.message}`, e.stack)
    );

    this.logger.log("Export queue worker booted");
  }

  async onModuleDestroy() {
    await this.queueEvents?.close();
    await this.worker?.close();
  }

  private async processExportJob(exportJobId: string) {
    const exportJob = await prisma.exportJob.findUnique({
      where: { id: exportJobId }
    });

    if (!exportJob) {
      throw new Error(`Export job ${exportJobId} not found`);
    }

    await prisma.exportJob.update({
      where: { id: exportJobId },
      data: {
        status: "PROCESSING",
        startedAt: new Date()
      }
    });

    try {
      let result: { content: string | Buffer; contentType: string; size: number };

      switch (exportJob.format) {
        case "CSV":
          result = await this.exportCsv(exportJob.projectId);
          break;
        case "JSON":
          result = await this.exportJson(exportJob.projectId);
          break;
        case "XLSX":
          result = await this.exportXlsx(exportJob.projectId);
          break;
        case "PDF":
          result = await this.exportPdf(exportJob.projectId);
          break;
        default:
          throw new Error(`Unsupported export format: ${exportJob.format}`);
      }

      // With object storage configured, upload and store an s3:// ref
      // (the API presigns a GET URL on read). Otherwise — or if the
      // upload fails — fall back to today's data URI, byte-identical.
      const fileBuffer =
        typeof result.content === "string" ? Buffer.from(result.content) : result.content;
      let fileUrl = `data:${result.contentType};base64,${fileBuffer.toString("base64")}`;

      const storage = getStorage((m) => this.logger.error(m));
      if (storage) {
        try {
          const key = buildExportObjectKey(exportJob.projectId, exportJobId, exportJob.fileName);
          fileUrl = await storage.putObject(key, fileBuffer, result.contentType);
        } catch (error) {
          this.logger.error(
            `Export upload to object storage failed — falling back to data URI: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }

      await prisma.exportJob.update({
        where: { id: exportJobId },
        data: {
          status: "COMPLETED",
          fileUrl,
          fileSize: result.size,
          finishedAt: new Date()
        }
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unexpected export error";

      await prisma.exportJob.update({
        where: { id: exportJobId },
        data: {
          status: "FAILED",
          errorLog: message,
          finishedAt: new Date()
        }
      });

      throw error;
    }
  }

  // ── Format Exporters ────────────────────────────

  private async exportCsv(
    projectId: string
  ): Promise<{ content: string; contentType: string; size: number }> {
    const activities = await prisma.activity.findMany({
      where: { projectId },
      orderBy: { code: "asc" }
    });

    const header =
      "Code,Name,Type,Status,Duration,EarlyStart,EarlyFinish,LateStart,LateFinish,TotalFloat,FreeFloat,IsCritical";
    const rows = activities.map((a) =>
      [
        a.code ?? "",
        `"${(a.name ?? "").replace(/"/g, '""')}"`,
        a.activityType,
        a.status,
        a.duration ?? "",
        a.earlyStart?.toISOString().split("T")[0] ?? "",
        a.earlyFinish?.toISOString().split("T")[0] ?? "",
        a.lateStart?.toISOString().split("T")[0] ?? "",
        a.lateFinish?.toISOString().split("T")[0] ?? "",
        a.totalFloat ?? "",
        a.freeFloat ?? "",
        a.isCritical ? "Yes" : "No"
      ].join(",")
    );

    const content = [header, ...rows].join("\n");
    return { content, contentType: "text/csv", size: content.length };
  }

  private async exportJson(
    projectId: string
  ): Promise<{ content: string; contentType: string; size: number }> {
    const [project, activities, dependencies, resources] = await Promise.all([
      prisma.project.findUnique({ where: { id: projectId } }),
      prisma.activity.findMany({ where: { projectId }, orderBy: { code: "asc" } }),
      prisma.dependency.findMany({
        where: { predecessor: { projectId } },
        include: {
          predecessor: { select: { code: true } },
          successor: { select: { code: true } }
        }
      }),
      prisma.resource.findMany({ where: { projectId } })
    ]);

    const payload = {
      exportedAt: new Date().toISOString(),
      project: project
        ? {
            id: project.id,
            name: project.name,
            status: project.status,
            startDate: project.startDate?.toISOString().split("T")[0] ?? null,
            finishDate: project.finishDate?.toISOString().split("T")[0] ?? null,
            dataDate: project.dataDate?.toISOString().split("T")[0] ?? null
          }
        : null,
      activities: activities.map((a) => ({
        code: a.code,
        name: a.name,
        type: a.activityType,
        status: a.status,
        duration: a.duration,
        earlyStart: a.earlyStart?.toISOString().split("T")[0] ?? null,
        earlyFinish: a.earlyFinish?.toISOString().split("T")[0] ?? null,
        lateStart: a.lateStart?.toISOString().split("T")[0] ?? null,
        lateFinish: a.lateFinish?.toISOString().split("T")[0] ?? null,
        totalFloat: a.totalFloat,
        freeFloat: a.freeFloat,
        isCritical: a.isCritical
      })),
      dependencies: dependencies.map((d) => ({
        predecessorCode: d.predecessor.code,
        successorCode: d.successor.code,
        type: d.type,
        lag: d.lagDays
      })),
      resources: resources.map((r) => ({
        name: r.name,
        type: r.resourceType,
        maxUnits: r.maxUnits,
        costPerHour: r.costPerHour
      }))
    };

    const content = JSON.stringify(payload, null, 2);
    return { content, contentType: "application/json", size: content.length };
  }

  private async exportXlsx(
    projectId: string
  ): Promise<{ content: Buffer; contentType: string; size: number }> {
    const [activities, dependencies] = await Promise.all([
      prisma.activity.findMany({
        where: { projectId },
        orderBy: { code: "asc" },
        include: { wbsNode: { select: { code: true } } }
      }),
      prisma.dependency.findMany({
        where: { successor: { projectId } },
        include: {
          predecessor: { select: { code: true } },
          successor: { select: { code: true } }
        }
      })
    ]);

    const { buffer, omittedLinks } = await buildActivitiesXlsx(
      activities.map((a) => ({
        code: a.code,
        name: a.name,
        duration: a.duration,
        wbs: a.wbsNode?.code ?? ""
      })),
      dependencies.map((d) => ({
        predecessorCode: d.predecessor.code,
        successorCode: d.successor.code,
        type: d.type.toLowerCase() as "fs" | "ss" | "ff" | "sf",
        lagDays: d.lagDays
      }))
    );

    if (omittedLinks > 0) {
      // Say it out loud: the spreadsheet is not a complete picture of the
      // network, and re-importing it would not rebuild these links.
      this.logger.warn(
        `XLSX export for project ${projectId} omitted ${omittedLinks} link(s) whose predecessor code cannot be written as a predecessor token`
      );
    }

    return { content: buffer, contentType: XLSX_CONTENT_TYPE, size: buffer.length };
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  private async exportPdf(projectId: string): Promise<{ content: string; contentType: string; size: number }> {
    throw new Error(
      "PDF export requires a PDF generation library (e.g., pdfkit). Install it and implement exportPdf."
    );
  }
}

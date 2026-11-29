import { randomUUID } from "node:crypto";

import { Injectable, Logger, NotFoundException, BadRequestException } from "@nestjs/common";

import {
  CreateImportJobSchema,
  ImportJobSchema,
  XerImportSummarySchema,
  type CreateImportJob
} from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";
import { buildImportObjectKey, getStorage, isStorageUrl } from "@schedulepro/storage";

import { ImportQueueService } from "./import-queue.service";

const formatMap = {
  xer: "XER",
  xlsx: "XLSX",
  csv: "CSV"
} as const;

@Injectable()
export class ImportsService {
  private readonly logger = new Logger(ImportsService.name);

  constructor(private readonly importQueueService: ImportQueueService) {}

  async listJobs(projectId: string, page = 1, pageSize = 50) {
    const take = Math.min(Math.max(pageSize, 1), 200);
    const skip = (Math.max(page, 1) - 1) * take;
    const jobs = await prisma.importJob.findMany({
      where: { projectId },
      orderBy: { createdAt: "desc" },
      take,
      skip,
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
        summary: true,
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
        summary: XerImportSummarySchema.safeParse(j.summary).data ?? null,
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
        summary: true,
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
      summary: XerImportSummarySchema.safeParse(job.summary).data ?? null,
      createdAt: job.createdAt.toISOString()
    });
  }

  async deleteJob(id: string) {
    const job = await prisma.importJob.findUnique({
      where: { id },
      select: { id: true, fileUrl: true }
    });
    if (!job) throw new NotFoundException(`Import job ${id} not found`);

    // Pull any still-queued BullMQ job first so the worker can't start
    // an import whose record is about to disappear. Best-effort — see
    // ImportQueueService.remove.
    await this.importQueueService.remove(id);

    await prisma.importJob.delete({ where: { id } });

    // Best-effort: release the uploaded object (COMPLETED jobs already
    // have fileUrl "" so this is a no-op for them). Row-first ordering:
    // an orphaned object is recoverable via bucket lifecycle rules; a
    // dangling row pointing at a deleted object is not.
    if (isStorageUrl(job.fileUrl)) {
      const storage = getStorage((m) => this.logger.error(m));
      if (storage) {
        await storage.deleteObject(job.fileUrl).catch((error: unknown) => {
          this.logger.warn(
            `Failed to delete import object ${job.fileUrl}: ${error instanceof Error ? error.message : String(error)}`
          );
        });
      } else {
        // The row referenced an object but this instance can't reach storage,
        // so the object outlives its row. Say so — otherwise it leaks silently.
        this.logger.warn(
          `Import job ${id} referenced ${job.fileUrl} but object storage is not configured — the object was left behind`
        );
      }
    }
  }

  async createJob(body: CreateImportJob) {
    const input = CreateImportJobSchema.parse(body);

    if (!input.fileUrl && !input.fileContent) {
      throw new BadRequestException("Either fileUrl or fileContent (base64) is required");
    }

    // A caller-supplied fileUrl is stored verbatim and later dereferenced by
    // the worker, so its scheme decides what the worker's own credentials
    // and filesystem get pointed at. Only plain remote URLs are acceptable:
    //   s3://   would let a caller read or DELETE another tenant's object,
    //           since the API's credentials cover the whole bucket.
    //   file:// would read arbitrary files off the worker container.
    //   data:   would smuggle content past the size and magic-byte checks
    //           below, which only run on the fileContent path.
    // The web client never sends fileUrl at all — it always uploads
    // fileContent — so nothing legitimate is turned away here.
    if (input.fileUrl) {
      const scheme = input.fileUrl.slice(0, input.fileUrl.indexOf(":") + 1).toLowerCase();
      if (scheme !== "http:" && scheme !== "https:") {
        throw new BadRequestException(
          "fileUrl must be an http(s) URL. Upload the file directly with fileContent instead."
        );
      }
    }

    if (input.fileContent) {
      let prefix = Buffer.from(input.fileContent.slice(0, 16), "base64");
      // Strip a UTF-8 BOM so it doesn't defeat the header checks below
      if (prefix.length >= 3 && prefix[0] === 0xef && prefix[1] === 0xbb && prefix[2] === 0xbf) {
        prefix = prefix.subarray(3);
      }
      if (prefix.length === 0) {
        throw new BadRequestException("Uploaded file is empty");
      }
      if (input.format === "xer" && !prefix.toString("latin1").startsWith("ERMHDR")) {
        throw new BadRequestException("Not a valid XER file (missing ERMHDR header)");
      }
      if (input.format === "xlsx") {
        if (!(prefix[0] === 0x50 && prefix[1] === 0x4b && prefix[2] === 0x03 && prefix[3] === 0x04)) {
          throw new BadRequestException(
            "Not a valid .xlsx file (missing zip signature). If this is a legacy .xls file, save it as .xlsx first."
          );
        }
      }
      if (input.format === "csv") {
        if (prefix[0] === 0x50 && prefix[1] === 0x4b && prefix[2] === 0x03 && prefix[3] === 0x04) {
          throw new BadRequestException(
            "This looks like an Excel/zip archive renamed to .csv — export as CSV first"
          );
        }
        if (prefix.includes(0x00)) {
          throw new BadRequestException("CSV file appears to be binary, not text");
        }
      }
    }

    const project = await prisma.project.findUnique({
      where: { id: input.projectId },
      select: { id: true }
    });

    if (!project) {
      throw new NotFoundException(`Project ${input.projectId} was not found`);
    }

    // With object storage configured, upload the file and store an
    // s3://bucket/key reference; otherwise store the file inline as a
    // data URI (API and worker are separate containers with no shared
    // filesystem — the DB or the bucket is the only shared medium).
    let fileUrl = input.fileUrl ?? "";
    if (input.fileContent) {
      const ext = input.fileName.split(".").pop()?.toLowerCase() ?? "bin";
      const mimeMap: Record<string, string> = { xer: "application/octet-stream", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", csv: "text/csv" };
      const mime = mimeMap[ext] ?? "application/octet-stream";

      const storage = getStorage((m) => this.logger.error(m));
      let uploaded = false;
      if (storage) {
        try {
          const key = buildImportObjectKey(input.projectId, randomUUID(), input.fileName);
          fileUrl = await storage.putObject(key, Buffer.from(input.fileContent, "base64"), mime);
          uploaded = true;
        } catch (error) {
          // Storage outage must not block imports: the worker resolves
          // files by URL prefix, not by config, so a data-URI row is
          // always processable.
          this.logger.error(
            `Object storage upload failed — falling back to data URI: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
      if (!uploaded) {
        fileUrl = `data:${mime};base64,${input.fileContent}`;
      }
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
        summary: null,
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
      summary: null,
      createdAt: job.createdAt.toISOString()
    });
  }
}

import { Injectable, Logger } from "@nestjs/common";
import type { OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { QueueEvents, Worker } from "bullmq";

import { readFile } from "node:fs/promises";

import {
  IMPORT_QUEUE_NAME,
  ImportQueuePayloadSchema,
  RUN_IMPORT_JOB
} from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";
import {
  assessScheduleQuality,
  type ActivityInput,
  type DependencyInput
} from "@schedulepro/domain";
import { getStorage, isStorageUrl } from "@schedulepro/storage";

import {
  fetchWithTimeout,
  resolveTimeoutMs
} from "../../common/http/fetch-with-timeout";
import { RedisConnection } from "../../integrations/redis/redis.connection";
import { JobProgressService } from "../../services/job-progress.service";
import { parseCsvActivities } from "./csv";
import { parseXlsxActivities } from "./xlsx";

// Hard deadline for downloading a remote import file so a hung host can
// never wedge the import worker forever. Overridable via env.
const IMPORT_DOWNLOAD_TIMEOUT_MS = resolveTimeoutMs(
  "IMPORT_DOWNLOAD_TIMEOUT_MS",
  60000
);

@Injectable()
export class ImportQueueWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ImportQueueWorker.name);
  private worker: Worker | null = null;
  private queueEvents: QueueEvents | null = null;

  constructor(
    private readonly redisConnection: RedisConnection,
    private readonly jobProgressService: JobProgressService
  ) {}

  async onModuleInit() {
    const connection = this.redisConnection.getClient();

    this.queueEvents = new QueueEvents(IMPORT_QUEUE_NAME, { connection });
    this.worker = new Worker(
      IMPORT_QUEUE_NAME,
      async (job) => {
        if (job.name !== RUN_IMPORT_JOB) {
          this.logger.warn(`Skipping unsupported import job name: ${job.name}`);
          return;
        }

        const payload = ImportQueuePayloadSchema.parse(job.data);
        await this.processImportJob(payload.importJobId);
      },
      {
        connection,
        concurrency: 1
      }
    );

    this.worker.on("completed", (job) => {
      if (job) {
        this.jobProgressService.report(job.id ?? "unknown", "import-completed");
      }
    });

    this.worker.on("failed", (job, error) => {
      this.jobProgressService.report(
        job?.id ?? "unknown",
        `import-failed:${error.message}`
      );
    });

    this.worker.on("error", (e) =>
      this.logger.error(`Import worker error: ${e.message}`, e.stack)
    );

    this.queueEvents.on("error", (e) =>
      this.logger.error(`Import queue events error: ${e.message}`, e.stack)
    );

    this.logger.log("Import queue worker booted");
  }

  async onModuleDestroy() {
    await this.queueEvents?.close();
    await this.worker?.close();
  }

  private async processImportJob(importJobId: string) {
    const importJob = await prisma.importJob.findUnique({
      where: { id: importJobId }
    });

    if (!importJob) {
      throw new Error(`Import job ${importJobId} not found`);
    }

    // Idempotency guard. A COMPLETED job has already had its activities
    // created and its file blob released (fileUrl set to ""). If BullMQ
    // re-delivers it — e.g. the worker died after the COMPLETED write but
    // before acking — re-running would fall through to the remote-URL
    // branch, fetch("") would throw, and the catch would overwrite a good
    // terminal state with FAILED. Nothing left to do, so return.
    if (importJob.status === "COMPLETED") {
      this.logger.warn(
        `Import job ${importJobId} is already COMPLETED — skipping re-delivery`
      );
      return;
    }

    await prisma.importJob.update({
      where: { id: importJobId },
      data: {
        status: "PROCESSING",
        startedAt: new Date()
      }
    });

    const storedFileUrl = importJob.fileUrl;

    try {
      let fileBuffer: Buffer;

      if (importJob.fileUrl.startsWith("data:")) {
        // Data URI from API (base64-encoded file content)
        const base64 = importJob.fileUrl.split(",")[1];
        fileBuffer = Buffer.from(base64, "base64");
      } else if (isStorageUrl(importJob.fileUrl)) {
        // Object uploaded to S3/R2 by the API
        const storage = getStorage((m) => this.logger.error(m));
        if (!storage) {
          throw new Error(
            "Import file is in object storage (s3://) but this worker has no S3_* configuration — set S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY on the worker service"
          );
        }
        fileBuffer = await storage.getObject(importJob.fileUrl);
      } else if (importJob.fileUrl.startsWith("file://")) {
        // Local file saved by the API
        const localPath = importJob.fileUrl.replace("file://", "");
        fileBuffer = await readFile(localPath);
      } else {
        // Remote URL
        const fileResponse = await fetchWithTimeout(
          importJob.fileUrl,
          {},
          IMPORT_DOWNLOAD_TIMEOUT_MS
        );
        if (!fileResponse.ok) {
          throw new Error(
            `Failed to download file: ${fileResponse.status} ${fileResponse.statusText}`
          );
        }
        fileBuffer = Buffer.from(await fileResponse.arrayBuffer());
      }
      let activitiesCreated = 0;
      let csvSkippedDuplicates = 0;
      let csvSkippedInvalid = 0;
      let skippedDependencyTokens = 0;

      switch (importJob.format) {
        case "CSV": {
          const csvResult = await this.parseCsv(
            importJob.projectId,
            fileBuffer
          );
          activitiesCreated = csvResult.created;
          csvSkippedDuplicates = csvResult.skippedDuplicates;
          csvSkippedInvalid = csvResult.skippedInvalid;
          break;
        }
        case "XLSX": {
          const xlsxResult = await this.parseXlsx(
            importJob.projectId,
            fileBuffer
          );
          activitiesCreated = xlsxResult.created;
          csvSkippedDuplicates = xlsxResult.skippedDuplicates;
          csvSkippedInvalid = xlsxResult.skippedInvalid;
          skippedDependencyTokens = xlsxResult.skippedDependencyTokens;
          break;
        }
        case "XER":
          activitiesCreated = await this.parseXer(
            importJob.projectId,
            fileBuffer,
            importJobId
          );
          break;
        default:
          throw new Error(`Unsupported import format: ${importJob.format}`);
      }

      // Auto-create BL-0, BL-1, BL-2 baselines after successful import
      await this.createDefaultBaselines(importJob.projectId);

      // Run schedule-quality assessment on the freshly-imported network.
      // This is best-effort — we never fail the import if assessment
      // throws (e.g. on a project with zero activities). The web Quality
      // panel and pre-TIA gate read the latest report; if no report
      // exists they show a neutral "not yet assessed" state.
      try {
        await this.runQualityAssessment(importJob.projectId, importJobId);
      } catch (error) {
        this.logger.warn(
          `Schedule quality assessment failed for project ${importJob.projectId}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }

      const totalSkipped = csvSkippedDuplicates + csvSkippedInvalid;
      const totalRows = activitiesCreated + totalSkipped;

      const warnings: string[] = [];
      if (totalSkipped > 0) {
        warnings.push(
          `Warning: ${totalSkipped} of ${totalRows} data rows were not imported (${csvSkippedDuplicates} duplicate activity codes, ${csvSkippedInvalid} missing code/name).`
        );
      }
      if (skippedDependencyTokens > 0) {
        warnings.push(
          `Warning: ${skippedDependencyTokens} predecessor reference(s) were skipped (invalid token, unknown code, or self-reference).`
        );
      }

      await prisma.importJob.update({
        where: { id: importJobId },
        data: {
          status: "COMPLETED",
          activitiesCreated,
          finishedAt: new Date(),
          fileUrl: "",
          // Always write errorLog: a retry that succeeds must clear the
          // previous attempt's failure message, otherwise the job renders
          // as COMPLETED while still showing a stale error in the UI.
          errorLog: warnings.length > 0 ? warnings.join(" ") : null
        }
      });

      // Release the storage object only AFTER the COMPLETED write commits.
      // If we deleted first and the write failed, the BullMQ retry (status
      // still PROCESSING — the idempotency guard only catches COMPLETED)
      // would re-run against a vanished blob and flip a successful import
      // to FAILED. Delete-after-write merely risks an orphaned object.
      if (isStorageUrl(storedFileUrl)) {
        const storage = getStorage((m) => this.logger.error(m));
        if (storage) {
          try {
            await storage.deleteObject(storedFileUrl);
          } catch (error) {
            this.logger.warn(
              `Failed to delete import object ${storedFileUrl}: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        }
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unexpected import error";

      await prisma.importJob.update({
        where: { id: importJobId },
        data: {
          status: "FAILED",
          errorLog: message,
          finishedAt: new Date()
        }
      });

      throw error;
    }
  }

  // ── Parsers ─────────────────────────────────────
  // Each parser downloads, parses, and bulk-creates activities.
  // Full parsing logic will be implemented with format-specific
  // libraries (e.g., csv-parse, exceljs) in a follow-up.

  private async parseCsv(
    projectId: string,
    fileBuffer: Buffer
  ): Promise<{ created: number; skippedDuplicates: number; skippedInvalid: number }> {
    const parsed = parseCsvActivities(fileBuffer.toString("utf-8"));

    const activities = parsed.rows.map((row) => ({
      projectId,
      code: row.code,
      name: row.name,
      duration: row.duration,
      status: "NOT_STARTED" as const
    }));

    const result = await prisma.activity.createMany({
      data: activities,
      skipDuplicates: true
    });

    return {
      created: result.count,
      skippedDuplicates: parsed.rows.length - result.count,
      skippedInvalid: parsed.skippedInvalid
    };
  }

  private async parseXlsx(
    projectId: string,
    fileBuffer: Buffer
  ): Promise<{
    created: number;
    skippedDuplicates: number;
    skippedInvalid: number;
    skippedDependencyTokens: number;
  }> {
    const parsed = await parseXlsxActivities(fileBuffer);

    // ── WBS: upsert distinct non-empty codes. `update: {}` is deliberate —
    // never clobber an existing node's name on re-import.
    const wbsCodeToId = new Map<string, string>();
    let wbsSortOrder = 0;
    for (const row of parsed.rows) {
      if (!row.wbs || wbsCodeToId.has(row.wbs)) continue;
      const wbsNode = await prisma.wBSNode.upsert({
        where: { projectId_code: { projectId, code: row.wbs } },
        create: { projectId, code: row.wbs, name: row.wbs, sortOrder: wbsSortOrder++ },
        update: {}
      });
      wbsCodeToId.set(row.wbs, wbsNode.id);
    }

    // ── Activities ──
    const activities = parsed.rows.map((row) => ({
      projectId,
      code: row.code,
      name: row.name,
      duration: row.duration,
      status: "NOT_STARTED" as const,
      ...(row.wbs && wbsCodeToId.has(row.wbs) ? { wbsId: wbsCodeToId.get(row.wbs) } : {})
    }));

    const result = await prisma.activity.createMany({
      data: activities,
      skipDuplicates: true
    });

    // ── Resolve every project activity's code → id in one query. This is
    // what makes forward references, references to duplicate-skipped rows,
    // and references to pre-existing project activities all resolve.
    const allActivities = await prisma.activity.findMany({
      where: { projectId },
      select: { id: true, code: true }
    });
    const codeToId = new Map(allActivities.map((a) => [a.code, a.id]));

    // ── Dependencies ──
    let skippedDependencyTokens = parsed.rows.reduce(
      (n, r) => n + r.invalidTokens.length,
      0
    );

    // Pairs already written by THIS import. A second token for the same
    // pair collapses onto the first (one link per pair), which is silent
    // data loss unless we count it — an exported project with parallel
    // links between two activities re-imports as one.
    const writtenPairs = new Set<string>();

    for (const row of parsed.rows) {
      for (const dep of row.deps) {
        const predecessorId = codeToId.get(dep.predecessorCode);
        const successorId = codeToId.get(dep.successorCode);
        if (!predecessorId || !successorId || predecessorId === successorId) {
          skippedDependencyTokens++;
          continue;
        }

        const type = dep.type.toUpperCase() as "FS" | "SS" | "FF" | "SF";
        const lagDays = dep.lagDays;
        const pairKey = `${predecessorId}->${successorId}`;
        if (writtenPairs.has(pairKey)) {
          skippedDependencyTokens++;
          continue;
        }
        writtenPairs.add(pairKey);

        // Use find-then-update, not createMany({skipDuplicates}): the unique
        // constraint is (predecessorId, successorId, type, lagDays), not the
        // pair, so createMany could create the same pair twice with
        // different type/lag. This enforces one link per pair, last token
        // wins — mirrors parseXer's TASKPRED handling.
        //
        // The write is guarded because the pair is NOT unique in the schema:
        // the API can already have created two rows for one pair with
        // different type/lag, and updating one onto the other's values
        // violates the 4-column unique. That must cost one token, not the
        // whole import — the activities are already committed by this point.
        try {
          const existing = await prisma.dependency.findFirst({
            where: { predecessorId, successorId }
          });
          if (existing) {
            await prisma.dependency.update({
              where: { id: existing.id },
              data: { type, lagDays }
            });
          } else {
            await prisma.dependency.create({
              data: { predecessorId, successorId, type, lagDays }
            });
          }
        } catch (error) {
          skippedDependencyTokens++;
          this.logger.warn(
            `Skipped predecessor ${dep.predecessorCode} -> ${dep.successorCode}: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
        }
      }
    }

    return {
      created: result.count,
      skippedDuplicates: parsed.rows.length - result.count,
      skippedInvalid: parsed.skippedInvalid,
      skippedDependencyTokens
    };
  }

  private async parseXer(projectId: string, fileBuffer: Buffer, importJobId?: string): Promise<number> {
    const text = fileBuffer.toString("utf-8");
    const lines = text.split("\n");

    // ── Parse XER tables ──
    // XER format: %T <tablename>, %F <fields...>, %R <values...>
    const tables: Record<string, { fields: string[]; rows: Record<string, string>[] }> = {};
    let currentTable = "";
    let currentFields: string[] = [];

    for (const line of lines) {
      const parts = line.replace(/\r$/, "").split("\t");
      if (parts[0] === "%T") {
        currentTable = parts[1];
        tables[currentTable] = { fields: [], rows: [] };
      } else if (parts[0] === "%F" && currentTable) {
        currentFields = parts.slice(1);
        tables[currentTable].fields = currentFields;
      } else if (parts[0] === "%R" && currentTable && currentFields.length > 0) {
        const values = parts.slice(1);
        const row: Record<string, string> = {};
        for (let i = 0; i < currentFields.length; i++) {
          row[currentFields[i]] = values[i] ?? "";
        }
        tables[currentTable].rows.push(row);
      }
    }

    const taskTable = tables["TASK"];
    if (!taskTable || taskTable.rows.length === 0) {
      throw new Error("XER file does not contain a TASK table or has no tasks");
    }

    this.logger.log(`XER parsed: ${taskTable.rows.length} tasks`);

    // ── Create a new project from XER PROJECT table ──
    const projectTable = tables["PROJECT"];
    if (projectTable && projectTable.rows.length > 0) {
      const p6Project = projectTable.rows[0];
      const projectName = p6Project.proj_short_name || "Imported Project";

      // Parse P6 dates
      const parseP6Date = (s: string): Date | null => {
        if (!s || s.trim() === "") return null;
        const match = s.match(/^(\d{4}-\d{2}-\d{2})/);
        return match ? new Date(match[1] + "T00:00:00Z") : null;
      };

      const startDate = parseP6Date(p6Project.plan_start_date) ?? parseP6Date(p6Project.scd_end_date);
      const finishDate = parseP6Date(p6Project.plan_end_date) ?? parseP6Date(p6Project.scd_end_date);

      // Get the org from the original project
      const originalProject = await prisma.project.findUnique({
        where: { id: projectId },
        select: { organizationId: true }
      });

      if (originalProject) {
        const newProject = await prisma.project.create({
          data: {
            organizationId: originalProject.organizationId,
            name: projectName,
            status: "ACTIVE",
            startDate,
            finishDate,
          }
        });

        this.logger.log(`Created new project "${projectName}" (${newProject.id}) from XER`);
        projectId = newProject.id;

        // Update the import job to point to the new project
        if (importJobId) {
          await prisma.importJob.update({
            where: { id: importJobId },
            data: { projectId: newProject.id }
          });
        }
      }
    }

    // ── Helper: parse XER date "2026-04-01 08:00" → Date ──
    const parseXerDate = (s: string): Date | null => {
      if (!s || s.trim() === "") return null;
      const match = s.match(/^(\d{4}-\d{2}-\d{2})/);
      return match ? new Date(match[1] + "T00:00:00Z") : null;
    };

    // ── Map XER status codes to our status enum ──
    const mapStatus = (code: string): "NOT_STARTED" | "IN_PROGRESS" | "COMPLETE" => {
      switch (code) {
        case "TK_Complete": return "COMPLETE";
        case "TK_Active": return "IN_PROGRESS";
        default: return "NOT_STARTED";
      }
    };

    // ── Map XER task types to Prisma ActivityType enum ──
    const mapActivityType = (tt: string): "TASK" | "MILESTONE" | "LOE" | "SUMMARY" => {
      switch (tt) {
        case "TT_Mile": return "MILESTONE";
        case "TT_FinMile": return "MILESTONE";
        case "TT_LOE": return "LOE";
        case "TT_WBS": return "SUMMARY";
        default: return "TASK";
      }
    };

    // ── Map XER dependency types ──
    const mapDepType = (pt: string): "FS" | "SS" | "FF" | "SF" => {
      switch (pt) {
        case "PR_FS": return "FS";
        case "PR_SS": return "SS";
        case "PR_FF": return "FF";
        case "PR_SF": return "SF";
        default: return "FS";
      }
    };

    // ── Create WBS nodes if PROJWBS table exists ──
    const wbsTable = tables["PROJWBS"];
    const xerWbsIdToDbId: Record<string, string> = {};

    if (wbsTable && wbsTable.rows.length > 0) {
      // First pass: upsert all WBS nodes without parent references
      for (const wbs of wbsTable.rows) {
        if (wbs.proj_node_flag === "Y") continue; // Skip project root node
        const code = wbs.wbs_short_name || `WBS-${wbs.wbs_id}`;
        const dbWbs = await prisma.wBSNode.upsert({
          where: { projectId_code: { projectId, code } },
          create: {
            projectId,
            code,
            name: wbs.wbs_name || wbs.wbs_short_name || "",
            sortOrder: parseInt(wbs.seq_num, 10) || 0
          },
          update: {
            name: wbs.wbs_name || wbs.wbs_short_name || ""
          }
        });
        xerWbsIdToDbId[wbs.wbs_id] = dbWbs.id;
      }

      // Second pass: set parent references
      for (const wbs of wbsTable.rows) {
        if (wbs.proj_node_flag === "Y") continue;
        const dbId = xerWbsIdToDbId[wbs.wbs_id];
        const parentDbId = wbs.parent_wbs_id ? xerWbsIdToDbId[wbs.parent_wbs_id] : null;
        if (dbId && parentDbId) {
          await prisma.wBSNode.update({
            where: { id: dbId },
            data: { parentId: parentDbId }
          });
        }
      }
      this.logger.log(`Created ${Object.keys(xerWbsIdToDbId).length} WBS nodes`);
    }

    // ── Create activities ──
    const xerTaskIdToDbId: Record<string, string> = {};
    const hoursPerDay = 8.5; // Standard 6-day calendar

    for (const task of taskTable.rows) {
      const targetDurationHrs = parseFloat(task.target_drtn_hr_cnt) || 0;
      const durationDays = Math.round(targetDurationHrs / hoursPerDay);
      const totalFloatHrs = parseFloat(task.total_float_hr_cnt) || 0;
      const freeFloatHrs = parseFloat(task.free_float_hr_cnt) || 0;
      const totalFloatDays = Math.round(totalFloatHrs / hoursPerDay);
      const freeFloatDays = Math.round(freeFloatHrs / hoursPerDay);

      const earlyStart = parseXerDate(task.early_start_date);
      const earlyFinish = parseXerDate(task.early_end_date);
      const lateStart = parseXerDate(task.late_start_date);
      const lateFinish = parseXerDate(task.late_end_date);
      const plannedStart = parseXerDate(task.target_start_date) ?? earlyStart;
      const plannedFinish = parseXerDate(task.target_end_date) ?? earlyFinish;
      const actualStart = parseXerDate(task.act_start_date);
      const actualFinish = parseXerDate(task.act_end_date);

      const wbsId = task.wbs_id ? xerWbsIdToDbId[task.wbs_id] : undefined;

      const code = task.task_code || `T-${task.task_id}`;
      const actData = {
        projectId,
        code,
        name: task.task_name || "",
        duration: durationDays,
        status: mapStatus(task.status_code),
        activityType: mapActivityType(task.task_type),
        percentComplete: parseInt(task.phys_complete_pct, 10) || 0,
        plannedStart,
        plannedFinish,
        actualStart,
        actualFinish,
        earlyStart,
        earlyFinish,
        lateStart,
        lateFinish,
        totalFloat: totalFloatDays,
        freeFloat: freeFloatDays,
        isCritical: totalFloatDays <= 0,
        ...(wbsId ? { wbsId } : {})
      };

      const activity = await prisma.activity.upsert({
        where: { projectId_code: { projectId, code } },
        create: actData,
        update: { ...actData, projectId: undefined, code: undefined }
      });
      xerTaskIdToDbId[task.task_id] = activity.id;
    }

    this.logger.log(`Created ${Object.keys(xerTaskIdToDbId).length} activities`);

    // ── Create resources from RSRC table ──
    const rsrcTable = tables["RSRC"];
    const xerRsrcIdToDbId: Record<string, string> = {};

    if (rsrcTable && rsrcTable.rows.length > 0) {
      for (const rsrc of rsrcTable.rows) {
        const rsrcName = rsrc.rsrc_name || rsrc.rsrc_short_name || `Resource-${rsrc.rsrc_id}`;
        const rsrcTypeRaw = (rsrc.rsrc_type || "").toUpperCase();
        const resourceType =
          rsrcTypeRaw === "RT_EQUIP" ? "EQUIPMENT" :
          rsrcTypeRaw === "RT_MAT" ? "MATERIAL" :
          "LABOR";
        const maxUnits = parseFloat(rsrc.max_qty_per_hr) || 1.0;

        const resource = await prisma.resource.upsert({
          where: { projectId_name: undefined } as never,
          create: {
            projectId: projectId,
            name: rsrcName,
            resourceType: resourceType as "LABOR" | "MATERIAL" | "EQUIPMENT",
            maxUnits,
          },
          update: {}
        }).catch(async () => {
          // Fallback: check if exists, else create
          const existing = await prisma.resource.findFirst({
            where: { projectId: projectId, name: rsrcName }
          });
          if (existing) return existing;
          return prisma.resource.create({
            data: {
              projectId: projectId,
              name: rsrcName,
              resourceType: resourceType as "LABOR" | "MATERIAL" | "EQUIPMENT",
              maxUnits,
            }
          });
        });
        xerRsrcIdToDbId[rsrc.rsrc_id] = resource.id;
      }
      this.logger.log(`Created ${Object.keys(xerRsrcIdToDbId).length} resources`);
    }

    // ── Create resource assignments from TASKRSRC table ──
    const taskRsrcTable = tables["TASKRSRC"];
    let assignmentsCreated = 0;

    if (taskRsrcTable && taskRsrcTable.rows.length > 0) {
      for (const tr of taskRsrcTable.rows) {
        const activityId = xerTaskIdToDbId[tr.task_id];
        const resourceId = xerRsrcIdToDbId[tr.rsrc_id];
        if (!activityId || !resourceId) continue;

        const units = parseFloat(tr.target_qty_per_hr) || parseFloat(tr.remain_qty_per_hr) || 1.0;
        const cost = parseFloat(tr.target_cost) || parseFloat(tr.act_reg_cost) || 0;

        try {
          await prisma.resourceAssignment.upsert({
            where: { activityId_resourceId: { activityId, resourceId } },
            create: { activityId, resourceId, units, cost },
            update: { units, cost }
          });
          assignmentsCreated++;
        } catch {
          // skip duplicates or invalid refs
        }
      }
      this.logger.log(`Created ${assignmentsCreated} resource assignments`);
    }

    // ── Create dependencies from TASKPRED table ──
    const predTable = tables["TASKPRED"];
    let depsCreated = 0;

    if (predTable && predTable.rows.length > 0) {
      for (const pred of predTable.rows) {
        const successorId = xerTaskIdToDbId[pred.task_id];
        const predecessorId = xerTaskIdToDbId[pred.pred_task_id];
        if (!successorId || !predecessorId) continue;

        const lagHrs = parseFloat(pred.lag_hr_cnt) || 0;
        const lagDays = Math.round(lagHrs / hoursPerDay);

        // Use upsert to avoid unique constraint on (predecessorId, successorId)
        const existing = await prisma.dependency.findFirst({
          where: { predecessorId, successorId }
        });
        if (existing) {
          await prisma.dependency.update({
            where: { id: existing.id },
            data: { type: mapDepType(pred.pred_type), lagDays }
          });
        } else {
          await prisma.dependency.create({
            data: {
              predecessorId,
              successorId,
              type: mapDepType(pred.pred_type),
              lagDays
            }
          });
        }
        depsCreated++;
      }
      this.logger.log(`Created ${depsCreated} dependencies`);
    }

    return Object.keys(xerTaskIdToDbId).length;
  }

  /**
   * Auto-create BL-0 (Original), BL-1 (Forecast), BL-2 (Re-Baselined)
   * after every successful import so every project starts with 3 baselines.
   */
  private async createDefaultBaselines(projectId: string) {
    const activities = await prisma.activity.findMany({
      where: { projectId },
      select: {
        id: true,
        earlyStart: true,
        earlyFinish: true,
        plannedStart: true,
        plannedFinish: true,
        duration: true,
        totalFloat: true,
        isCritical: true,
      },
    });

    if (activities.length === 0) return;

    // Check which baseline types already exist
    const existing = await prisma.baseline.findMany({
      where: { projectId },
      select: { baselineType: true },
    });
    const existingTypes = new Set(existing.map((b) => b.baselineType));

    const snapshotData = activities.map((a) => ({
      activityId: a.id,
      plannedStart: a.earlyStart ?? a.plannedStart ?? new Date(),
      plannedFinish: a.earlyFinish ?? a.plannedFinish ?? new Date(),
      duration: a.duration,
      totalFloat: a.totalFloat,
      isCritical: a.isCritical,
    }));

    const dateStr = new Date().toISOString().split("T")[0];

    const toCreate: Array<{
      name: string;
      description: string;
      baselineType: "ORIGINAL" | "FORECAST" | "REBASELINE";
      isActive: boolean;
      approvedBy?: string;
      approvedAt?: Date;
    }> = [];

    if (!existingTypes.has("ORIGINAL")) {
      toCreate.push({
        name: "BL-0 Original As-Planned",
        description: "Frozen original baseline from import. Contractual as-planned schedule.",
        baselineType: "ORIGINAL",
        isActive: true,
        approvedBy: "Import",
        approvedAt: new Date(),
      });
    }
    if (!existingTypes.has("FORECAST")) {
      toCreate.push({
        name: `BL-1 Forecast Schedule (${dateStr})`,
        description: "Auto-updated after each CPM run.",
        baselineType: "FORECAST",
        isActive: false,
        approvedAt: new Date(),
      });
    }
    if (!existingTypes.has("REBASELINE")) {
      toCreate.push({
        name: "BL-2 Re-Baselined (Approved Revision)",
        description: "Updated when formal schedule revisions are approved.",
        baselineType: "REBASELINE",
        isActive: false,
      });
    }

    for (const bl of toCreate) {
      const baseline = await prisma.baseline.create({
        data: { projectId, ...bl },
      });
      await prisma.baselineActivity.createMany({
        data: snapshotData.map((a) => ({ baselineId: baseline.id, ...a })),
      });
      this.logger.log(
        `Created ${bl.baselineType} baseline for project ${projectId} (${snapshotData.length} activities)`
      );
    }
  }

  /**
   * Run the DCMA-14-inspired schedule quality check on the freshly
   * imported activities and persist a `ScheduleQualityReport` row so the
   * web app can flag pre-linkage / under-linked schedules before users
   * spend time running TIA on them.
   *
   * This deliberately does NOT run CPM — XER files come with computed
   * floats from P6, and other formats either compute floats during
   * parsing or leave them null. A null-float schedule will surface in the
   * report as "low critical path coverage" or "uncomputed floats" anyway.
   */
  private async runQualityAssessment(projectId: string, importJobId: string) {
    const [activities, dependencies] = await Promise.all([
      prisma.activity.findMany({
        where: { projectId },
        select: {
          id: true,
          code: true,
          name: true,
          duration: true,
          totalFloat: true,
          isCritical: true,
          status: true,
          activityType: true,
          constraintType: true,
        },
      }),
      prisma.dependency.findMany({
        where: { predecessor: { projectId } },
        select: { predecessorId: true, successorId: true },
      }),
    ]);

    if (activities.length === 0) return;

    const activityInputs: ActivityInput[] = activities.map((a) => ({
      id: a.id,
      code: a.code,
      name: a.name,
      duration: a.duration,
      totalFloat: a.totalFloat ?? null,
      isCritical: a.isCritical,
      status: a.status.toLowerCase(),
      activityType: a.activityType.toLowerCase() as ActivityInput["activityType"],
      constraintType: a.constraintType
        ? (a.constraintType.toLowerCase() as ActivityInput["constraintType"])
        : null,
    }));

    const dependencyInputs: DependencyInput[] = dependencies;
    const result = assessScheduleQuality(activityInputs, dependencyInputs);

    await prisma.scheduleQualityReport.create({
      data: {
        projectId,
        score: result.score,
        grade: result.grade,
        hasCriticalIssues: result.hasCriticalIssues,
        tiaReliable: result.tiaReliable,
        triggeredBy: "IMPORT",
        importJobId,
        issuesJson: result.issues as object,
        metricsJson: result.metrics as object,
      },
    });

    this.logger.log(
      `Schedule quality for project ${projectId}: score=${result.score} grade=${result.grade} criticalIssues=${result.hasCriticalIssues}`
    );
  }
}

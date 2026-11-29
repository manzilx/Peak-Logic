import { Injectable, Logger } from "@nestjs/common";
import type { OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { QueueEvents, Worker } from "bullmq";

import { readFile } from "node:fs/promises";

import {
  IMPORT_QUEUE_NAME,
  ImportQueuePayloadSchema,
  RUN_IMPORT_JOB,
  type XerImportSummary
} from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";
import {
  assessScheduleQuality,
  type ActivityInput,
  type DependencyInput
} from "@schedulepro/domain";
import { getStorage, isStorageUrl } from "@schedulepro/storage";

import {
  FetchTimeoutError,
  fetchWithTimeout,
  resolveTimeoutMs
} from "../../common/http/fetch-with-timeout";
import { RedisConnection } from "../../integrations/redis/redis.connection";
import {
  SchedulerEngineClient,
  type RunCpmResponse
} from "../../integrations/scheduler-engine/scheduler-engine.client";
import { JobProgressService } from "../../services/job-progress.service";
import { parseCsvActivities } from "./csv";
import { parseXlsxActivities } from "./xlsx";
import {
  buildXerImportPlan,
  buildXerImportSummary,
  parseXerTables
} from "./xer-mapping";
import { buildXerActivityRows, buildXerDependencyRows } from "./xer-write-rows";

// Hard deadline for downloading a remote import file so a hung host can
// never wedge the import worker forever. Overridable via env.
const IMPORT_DOWNLOAD_TIMEOUT_MS = resolveTimeoutMs(
  "IMPORT_DOWNLOAD_TIMEOUT_MS",
  60000
);

// Engine attempts after an XER import: the waits between attempts.
const XER_ENGINE_RETRY_DELAYS_MS = [2000, 5000];

const XER_BL0_DESCRIPTION =
  "Schedule as first calculated by the engine on the imported calendars. P6's own dates are kept on each activity as planned start/finish.";

/** "YYYY-MM-DD" (as produced by xer-mapping) -> UTC-midnight Date. */
const isoToDate = (iso: string | null): Date | null =>
  iso === null ? null : new Date(iso + "T00:00:00Z");

@Injectable()
export class ImportQueueWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ImportQueueWorker.name);
  private worker: Worker | null = null;
  private queueEvents: QueueEvents | null = null;

  constructor(
    private readonly redisConnection: RedisConnection,
    private readonly schedulerEngineClient: SchedulerEngineClient,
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

    let xer: Awaited<ReturnType<ImportQueueWorker["importXer"]>> | null = null;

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
          xer = await this.importXer(
            importJob.projectId,
            fileBuffer,
            importJobId
          );
          activitiesCreated = xer.created;
          break;
        default:
          throw new Error(`Unsupported import format: ${importJob.format}`);
      }

      // XER imports into the project it created; CSV/XLSX into the host.
      const targetProjectId = xer?.projectId ?? importJob.projectId;

      // Auto-create BL-0, BL-1, BL-2 baselines after successful import.
      // XER creates its own inside importXer, after the engine run.
      if (importJob.format === "CSV" || importJob.format === "XLSX") {
        await this.createDefaultBaselines(targetProjectId);
      }

      // Run schedule-quality assessment on the freshly-imported network.
      // This is best-effort — we never fail the import if assessment
      // throws (e.g. on a project with zero activities). The web Quality
      // panel and pre-TIA gate read the latest report; if no report
      // exists they show a neutral "not yet assessed" state.
      try {
        await this.runQualityAssessment(targetProjectId, importJobId);
      } catch (error) {
        this.logger.warn(
          `Schedule quality assessment failed for project ${targetProjectId}: ${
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
          // XER warnings live in the summary, not the error log.
          errorLog: xer
            ? null
            : warnings.length > 0
              ? warnings.join(" ")
              : null,
          summary: xer?.summary ?? undefined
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

      // The XER import returned, but the job is not completing (a later
      // step failed): remove the project it created so the retry starts
      // clean. Only that project — never the host — and a failed delete
      // must not mask the original failure.
      if (xer) {
        try {
          await prisma.project.deleteMany({ where: { id: xer.projectId } });
        } catch (deleteError) {
          this.logger.error(
            `Failed to delete imported project ${xer.projectId} after import failure: ${
              deleteError instanceof Error ? deleteError.message : String(deleteError)
            }`
          );
        }
      }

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
        // wins, as in the XER importer.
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

  /**
   * Import a Primavera P6 XER file into a NEW project in the host
   * project's organisation. The import job stays on the host project.
   *
   * Once the project row exists, any failure deletes it (the schema
   * cascades to calendars, WBS, activities, dependencies, resources and
   * baselines) so a BullMQ retry never leaves a duplicate behind. Only the
   * project this attempt created is deleted — never the host.
   */
  private async importXer(
    hostProjectId: string,
    fileBuffer: Buffer,
    importJobId: string
  ): Promise<{ projectId: string; created: number; summary: XerImportSummary }> {
    // ── Parse and plan. A throw here writes nothing. ──
    const tables = parseXerTables(fileBuffer.toString("utf-8"));
    const plan = buildXerImportPlan(tables);

    this.logger.log(
      `XER parsed for import job ${importJobId}: ${plan.activities.length} tasks, ${plan.calendars.length} calendars`
    );

    // ── Create the project in the host project's organisation ──
    const hostProject = await prisma.project.findUnique({
      where: { id: hostProjectId },
      select: { organizationId: true }
    });
    if (!hostProject) {
      throw new Error(`Host project ${hostProjectId} not found`);
    }

    // Deterministic per job, so a retry of the same job removes exactly the
    // leftover of its previous attempt (the schema cascades to all children).
    const projectId = "xer-" + importJobId;
    if (projectId === hostProjectId) {
      throw new Error(`Import project id ${projectId} collides with the host project`);
    }
    await prisma.project.deleteMany({ where: { id: projectId } });

    const created = await prisma.project.create({
      data: {
        id: projectId,
        organizationId: hostProject.organizationId,
        name: plan.project.name,
        status: "DRAFT",
        startDate: isoToDate(plan.project.startDate),
        finishDate: isoToDate(plan.project.finishDate),
        dataDate: isoToDate(plan.project.dataDate)
      }
    });

    this.logger.log(`Created new project "${plan.project.name}" (${projectId}) from XER`);

    try {
      // ── Calendars ──
      const xerCalendarIdToDbId = new Map<string, string>();
      for (const cal of plan.calendars) {
        const calendar = await prisma.calendar.create({
          data: {
            projectId,
            name: cal.name,
            workDays: cal.workDays,
            hoursPerDay: cal.hoursPerDay,
            isDefault: cal.isDefault
          }
        });
        if (cal.exceptions.length > 0) {
          await prisma.calendarException.createMany({
            data: cal.exceptions.map((e) => ({
              calendarId: calendar.id,
              date: new Date(e.date + "T00:00:00Z"),
              isWorking: e.isWorking,
              description: "Imported from P6"
            }))
          });
        }
        xerCalendarIdToDbId.set(cal.xerId, calendar.id);
      }
      this.logger.log(`Created ${xerCalendarIdToDbId.size} calendars`);

      // ── Create WBS nodes if PROJWBS table exists. When the table carries
      // proj_id, only this plan's project is imported. ──
      const wbsTable = tables["PROJWBS"];
      const xerWbsIdToDbId = new Map<string, string>();

      if (wbsTable && wbsTable.rows.length > 0) {
        const wbsRows = wbsTable.fields.includes("proj_id")
          ? wbsTable.rows.filter((r) => r.proj_id === plan.project.xerProjId)
          : wbsTable.rows;

        // First pass: upsert all WBS nodes without parent references
        for (const wbs of wbsRows) {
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
          xerWbsIdToDbId.set(wbs.wbs_id, dbWbs.id);
        }

        // Second pass: set parent references
        for (const wbs of wbsRows) {
          if (wbs.proj_node_flag === "Y") continue;
          const dbId = xerWbsIdToDbId.get(wbs.wbs_id);
          const parentDbId = wbs.parent_wbs_id ? xerWbsIdToDbId.get(wbs.parent_wbs_id) : null;
          if (dbId && parentDbId) {
            await prisma.wBSNode.update({
              where: { id: dbId },
              data: { parentId: parentDbId }
            });
          }
        }
        this.logger.log(`Created ${xerWbsIdToDbId.size} WBS nodes`);
      }

      // ── Activities. Early/late dates, float and criticality are left
      // for the engine to write — no P6-computed value is imported. ──
      await prisma.activity.createMany({
        data: buildXerActivityRows(plan, projectId, xerCalendarIdToDbId, xerWbsIdToDbId)
      });

      // ── Resolve code → DB id, then XER task_id → DB id ──
      const allActivities = await prisma.activity.findMany({
        where: { projectId },
        select: { id: true, code: true }
      });
      const codeToId = new Map(allActivities.map((a) => [a.code, a.id]));
      const xerTaskIdToDbId = new Map<string, string>();
      for (const a of plan.activities) {
        const id = codeToId.get(a.code);
        if (!id) {
          throw new Error(`Imported activity ${a.code} could not be resolved after insert`);
        }
        xerTaskIdToDbId.set(a.xerTaskId, id);
      }

      this.logger.log(`Created ${xerTaskIdToDbId.size} activities`);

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
          const activityId = xerTaskIdToDbId.get(tr.task_id);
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

      // ── Dependencies: every planned link, including parallel links
      // between one pair with different types. ──
      if (plan.dependencies.length > 0) {
        await prisma.dependency.createMany({
          data: buildXerDependencyRows(plan, xerTaskIdToDbId)
        });
      }
      this.logger.log(`Created ${plan.dependencies.length} dependencies`);

      // ── Engine: the schedule must calculate or nothing is imported ──
      const cpm = await this.runXerCpm(projectId);

      // BL-0 falls back to P6 planned dates for an activity with no engine
      // dates, so an unscheduled activity must stop the import here.
      const unscheduled = await prisma.activity.count({
        where: {
          projectId,
          OR: [{ earlyStart: null }, { earlyFinish: null }]
        }
      });
      if (unscheduled > 0) {
        throw new Error(
          `The engine left ${unscheduled} activities unscheduled; nothing was imported.`
        );
      }

      // BL-0 snapshots the engine's first run, so baselines come only now.
      await this.createDefaultBaselines(projectId, XER_BL0_DESCRIPTION);

      const engineCritical = await prisma.activity.count({
        where: { projectId, isCritical: true }
      });
      const summary = buildXerImportSummary(plan, {
        projectId,
        projectName: created.name,
        projectFinish: cpm.projectFinish ? cpm.projectFinish.slice(0, 10) : null,
        criticalCount: engineCritical
      });

      await prisma.project.update({
        where: { id: projectId },
        data: { status: "ACTIVE" }
      });

      return {
        projectId,
        created: xerTaskIdToDbId.size,
        summary
      };
    } catch (error) {
      try {
        await prisma.project.delete({ where: { id: projectId } });
      } catch (deleteError) {
        this.logger.error(
          `Failed to delete partially imported project ${projectId}: ${
            deleteError instanceof Error ? deleteError.message : String(deleteError)
          }`
        );
      }
      throw error;
    }
  }

  /**
   * Run CPM on a freshly imported XER project. A thrown error (engine
   * unreachable, 5xx) is retried up to 3 attempts, a timeout is not; a run that completes
   * with a non-"completed" status is a schedule problem and is not.
   */
  private async runXerCpm(projectId: string): Promise<RunCpmResponse> {
    let result: RunCpmResponse | null = null;
    let lastError: unknown = null;

    for (let attempt = 0; attempt <= XER_ENGINE_RETRY_DELAYS_MS.length; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, XER_ENGINE_RETRY_DELAYS_MS[attempt - 1])
        );
      }
      try {
        result = await this.schedulerEngineClient.runCpm(projectId);
        break;
      } catch (error) {
        lastError = error;
        this.logger.warn(
          `CPM attempt ${attempt + 1} failed for imported project ${projectId}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        // A timed-out run may still be computing; retrying would stack
        // another run on it. Only connection-type failures are retried.
        if (error instanceof FetchTimeoutError) break;
      }
    }

    if (!result) {
      const cause = lastError instanceof Error ? lastError.message : String(lastError);
      throw new Error(
        `Scheduler engine unavailable — the schedule could not be calculated, so nothing was imported. (${cause})`
      );
    }

    if (result.status !== "completed") {
      throw new Error(
        `The schedule could not be calculated: ${result.errors.length > 0 ? result.errors.join("; ") : "no reason given"}. Nothing was imported.`
      );
    }

    return result;
  }

  /**
   * Auto-create BL-0 (Original), BL-1 (Forecast), BL-2 (Re-Baselined)
   * after every successful import so every project starts with 3 baselines.
   */
  private async createDefaultBaselines(projectId: string, originalDescription?: string) {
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
        description:
          originalDescription ??
          "Frozen original baseline from import. Contractual as-planned schedule.",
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
   * This does NOT run CPM itself. For XER it runs after importXer's
   * engine run, so floats and criticality are the engine's; CSV and XLSX
   * imports leave them null, which surfaces in the report as "low
   * critical path coverage" or "uncomputed floats".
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

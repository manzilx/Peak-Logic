import { Injectable, Logger } from "@nestjs/common";
import type { OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { QueueEvents, Worker } from "bullmq";

import {
  COMPUTE_QUEUE_NAME,
  ComputeQueuePayloadSchema,
  RUN_COMPUTE_JOB
} from "@schedulepro/contracts";
import type { Prisma } from "@prisma/client";
import { prisma } from "@schedulepro/db";

import { RedisConnection } from "../../integrations/redis/redis.connection";
import { SchedulerEngineClient } from "../../integrations/scheduler-engine/scheduler-engine.client";
import { JobProgressService } from "../../services/job-progress.service";

interface JobParams {
  baselineId?: string;
  delayEventIds?: string[];
  iterations?: number;
  uncertainty?: number;
  maxScenarios?: number;
  maxShiftDays?: number;
  applyShifts?: boolean;
}

@Injectable()
export class ComputeQueueWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ComputeQueueWorker.name);
  private worker: Worker | null = null;
  private queueEvents: QueueEvents | null = null;

  constructor(
    private readonly redisConnection: RedisConnection,
    private readonly schedulerEngineClient: SchedulerEngineClient,
    private readonly jobProgressService: JobProgressService
  ) {}

  async onModuleInit() {
    const connection = this.redisConnection.getClient();

    this.queueEvents = new QueueEvents(COMPUTE_QUEUE_NAME, { connection });
    this.worker = new Worker(
      COMPUTE_QUEUE_NAME,
      async (job) => {
        if (job.name !== RUN_COMPUTE_JOB) {
          this.logger.warn(`Skipping unsupported job name: ${job.name}`);
          return;
        }

        const payload = ComputeQueuePayloadSchema.parse(job.data);
        await this.processComputeJob(payload.computeJobId);
      },
      {
        connection,
        concurrency: 2
      }
    );

    this.worker.on("completed", (job) => {
      if (job) {
        this.jobProgressService.report(job.id ?? "unknown", "completed");
      }
    });

    this.worker.on("failed", (job, error) => {
      this.jobProgressService.report(
        job?.id ?? "unknown",
        `failed:${error.message}`
      );
    });

    this.worker.on("error", (e) =>
      this.logger.error(`Compute worker error: ${e.message}`, e.stack)
    );

    this.queueEvents.on("error", (e) =>
      this.logger.error(`Compute queue events error: ${e.message}`, e.stack)
    );

    // Remote-dependency probe — a down engine must not take the worker
    // process down, so this is best-effort: warn and boot anyway. Jobs
    // that need the engine will fail with a readable error until it's up.
    try {
      const health = await this.schedulerEngineClient.getHealth();
      this.jobProgressService.report("worker-boot", `engine=${health.status}`);
    } catch (err) {
      this.logger.warn(
        `Scheduler engine unreachable at boot (${err instanceof Error ? err.message : err}) — compute jobs will fail until it is up`
      );
    }

    this.logger.log("Compute queue worker booted");
  }

  async onModuleDestroy() {
    await this.queueEvents?.close();
    await this.worker?.close();
  }

  private async processComputeJob(computeJobId: string) {
    const computeJob = await prisma.computeJob.findUnique({
      where: { id: computeJobId },
      include: {
        project: {
          select: {
            id: true
          }
        }
      }
    });

    if (!computeJob) {
      throw new Error(`Compute job ${computeJobId} not found`);
    }

    await prisma.computeJob.update({
      where: { id: computeJobId },
      data: {
        status: "RUNNING",
        startedAt: new Date(),
        errorMessage: null
      }
    });

    // Always use the Prisma CUID — this routes to the Postgres CPM engine.
    // (legacyProjectId is only kept for reference; the SQLite engine is unused.)
    const engineProjectId = computeJob.project.id;
    const params = (computeJob.params as JobParams) ?? {};

    try {
      let result: Prisma.InputJsonObject;

      switch (computeJob.type) {
        case "CPM":
          result = await this.runCpm(engineProjectId);
          break;
        case "TIA":
          result = await this.runTia(engineProjectId, params);
          break;
        case "MONTE_CARLO":
          result = await this.runMonteCarlo(engineProjectId, params);
          break;
        case "OPTIONEERING":
          result = await this.runOptioneering(engineProjectId, params);
          break;
        case "RESOURCE_LEVELING":
          result = await this.runResourceLeveling(engineProjectId, params);
          break;
        default:
          await prisma.computeJob.update({
            where: { id: computeJobId },
            data: {
              status: "FAILED",
              errorMessage: `Unsupported compute job type: ${computeJob.type}`,
              finishedAt: new Date()
            }
          });
          return;
      }

      const engineStatus = (result.engineStatus as string) ?? (result.status as string) ?? "unknown";
      const status =
        engineStatus === "completed" ? "COMPLETED" : "FAILED";

      await prisma.computeJob.update({
        where: { id: computeJobId },
        data: {
          status,
          finishedAt: new Date(),
          errorMessage:
            status === "FAILED"
              ? "Scheduler engine reported a failed run"
              : null,
          result
        }
      });

      // After successful CPM, auto-update the FORECAST baseline (BL-1)
      if (computeJob.type === "CPM" && status === "COMPLETED") {
        await this.refreshForecastBaseline(engineProjectId);
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unexpected compute worker error";

      await prisma.computeJob.update({
        where: { id: computeJobId },
        data: {
          status: "FAILED",
          errorMessage: message,
          finishedAt: new Date()
        }
      });

      throw error;
    }
  }

  /**
   * After CPM completes, refresh the FORECAST baseline with the latest
   * computed activity dates. This keeps BL-1 in sync with the current schedule.
   */
  private async refreshForecastBaseline(projectId: string) {
    try {
      const forecast = await prisma.baseline.findFirst({
        where: { projectId, baselineType: "FORECAST" },
        orderBy: { createdAt: "asc" },
      });

      if (!forecast) {
        this.logger.log("No FORECAST baseline found — skipping auto-update");
        return;
      }

      if (forecast.scheduleSnapshot) {
        this.logger.log("FORECAST has a frozen schedule snapshot — skipping auto-update");
        return;
      }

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

      // Delete old baseline activities and insert fresh snapshot
      await prisma.$transaction([
        prisma.baselineActivity.deleteMany({
          where: { baselineId: forecast.id },
        }),
        prisma.baselineActivity.createMany({
          data: activities.map((a) => ({
            baselineId: forecast.id,
            activityId: a.id,
            plannedStart: a.earlyStart ?? a.plannedStart ?? new Date(),
            plannedFinish: a.earlyFinish ?? a.plannedFinish ?? new Date(),
            duration: a.duration,
            totalFloat: a.totalFloat,
            isCritical: a.isCritical,
          })),
        }),
      ]);

      // Stamp BL-1 with the update date so it's clear when this forecast was taken
      const now = new Date();
      const dateStr = now.toISOString().split("T")[0];
      await prisma.baseline.update({
        where: { id: forecast.id },
        data: {
          name: `BL-1 Forecast Schedule (${dateStr})`,
          description: `Schedule forecast as of ${dateStr}. Auto-updated after CPM run.`,
          approvedAt: now,
        },
      });

      // Also update the project's dataDate to reflect the schedule update date
      await prisma.project.update({
        where: { id: projectId },
        data: { dataDate: now },
      });

      this.logger.log(
        `FORECAST baseline "${forecast.name}" updated with ${activities.length} activities`
      );
    } catch (err) {
      this.logger.warn(
        `Failed to refresh FORECAST baseline: ${err instanceof Error ? err.message : err}`
      );
    }
  }

  private async runCpm(legacyId: string): Promise<Prisma.InputJsonObject> {
    const r = await this.schedulerEngineClient.runCpm(legacyId);
    return {
      projectFinish: r.projectFinish,
      engineStatus: r.status
    };
  }

  private async runTia(
    legacyId: string,
    params: JobParams
  ): Promise<Prisma.InputJsonObject> {
    const r = await this.schedulerEngineClient.runTia(
      legacyId,
      params.baselineId ?? "",
      params.delayEventIds
    );
    return {
      engineStatus: r.status,
      baselineFinish: r.baselineFinish,
      impactedFinish: r.impactedFinish,
      totalEmployerDelay: r.totalEmployerDelay,
      totalContractorDelay: r.totalContractorDelay,
      totalNeutralDelay: r.totalNeutralDelay,
      netEot: r.netEot,
      delayImpacts: r.delayImpacts as Prisma.InputJsonValue[],
      waterfallSteps: r.waterfallSteps as Prisma.InputJsonValue[]
    };
  }

  private async runMonteCarlo(
    legacyId: string,
    params: JobParams
  ): Promise<Prisma.InputJsonObject> {
    const r = await this.schedulerEngineClient.runMonteCarlo(
      legacyId,
      params.iterations,
      params.uncertainty
    );
    return {
      engineStatus: r.status,
      iterations: r.iterations,
      deterministicFinish: r.deterministicFinish,
      p50Finish: r.p50Finish,
      p80Finish: r.p80Finish,
      p95Finish: r.p95Finish,
      meanFinish: r.meanFinish,
      stdDevDays: r.stdDevDays,
      criticality: r.criticality as Prisma.InputJsonValue[]
    };
  }

  private async runOptioneering(
    legacyId: string,
    params: JobParams
  ): Promise<Prisma.InputJsonObject> {
    const r = await this.schedulerEngineClient.runOptioneering(
      legacyId,
      params.baselineId,
      params.maxScenarios
    );
    return {
      engineStatus: r.status,
      baselineFinish: r.baselineFinish,
      totalGenerated: r.totalGenerated,
      totalEvaluated: r.totalEvaluated,
      elapsedSeconds: r.elapsedSeconds,
      scenarios: r.scenarios as Prisma.InputJsonValue[]
    };
  }

  private async runResourceLeveling(
    legacyId: string,
    params: JobParams
  ): Promise<Prisma.InputJsonObject> {
    const r = await this.schedulerEngineClient.runResourceLeveling(
      legacyId,
      params.maxShiftDays,
      params.applyShifts
    );
    return {
      engineStatus: r.status,
      beforeOverallocations: r.beforeOverallocations,
      afterOverallocations: r.afterOverallocations,
      activitiesShifted: r.activitiesShifted,
      totalShiftDays: r.totalShiftDays,
      shifts: r.shifts as Prisma.InputJsonValue[]
    };
  }
}

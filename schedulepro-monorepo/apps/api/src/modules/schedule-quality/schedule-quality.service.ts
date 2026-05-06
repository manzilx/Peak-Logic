import { Injectable, NotFoundException, BadRequestException } from "@nestjs/common";

import {
  ScheduleQualityReportSchema,
  ScheduleQualityHistoryEntrySchema,
  AutoFixResultSchema,
  type AutoFixScheduleQuality,
  type AutoFixResult,
  type ScheduleQualityReport,
  type QualityTrigger,
} from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";
import {
  assessScheduleQuality,
  type ActivityInput,
  type DependencyInput,
} from "@schedulepro/domain";

/**
 * Service that wraps the pure-domain quality assessor with Prisma I/O:
 *  - load activities + dependencies for a project
 *  - run `assessScheduleQuality(...)` from @schedulepro/domain
 *  - persist a `ScheduleQualityReport` row
 *  - read back the latest / history
 *  - apply auto-fixes (open-ends → link to project finish milestone)
 */

const DB_TRIGGER_TO_DOMAIN: Record<string, QualityTrigger> = {
  IMPORT: "import",
  MANUAL: "manual",
  PRE_TIA: "pre_tia",
  AUTO_FIX: "auto_fix",
};

const DOMAIN_TRIGGER_TO_DB: Record<QualityTrigger, "IMPORT" | "MANUAL" | "PRE_TIA" | "AUTO_FIX"> = {
  import: "IMPORT",
  manual: "MANUAL",
  pre_tia: "PRE_TIA",
  auto_fix: "AUTO_FIX",
};

const DB_CONSTRAINT_TO_DOMAIN: Record<string, string> = {
  ASAP: "asap",
  ALAP: "alap",
  SNET: "snet",
  SNLT: "snlt",
  FNET: "fnet",
  FNLT: "fnlt",
  MSO: "mso",
  MFO: "mfo",
};

const DB_STATUS_TO_DOMAIN: Record<string, string> = {
  NOT_STARTED: "not_started",
  IN_PROGRESS: "in_progress",
  COMPLETE: "complete",
};

const DB_TYPE_TO_DOMAIN: Record<string, string> = {
  TASK: "task",
  MILESTONE: "milestone",
  LOE: "loe",
  SUMMARY: "summary",
};

/**
 * Load the activities and dependencies for a project in the shape the
 * domain assessor expects. Pure read — no side effects.
 */
async function loadProjectGraph(projectId: string): Promise<{
  activities: ActivityInput[];
  dependencies: DependencyInput[];
}> {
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
      where: {
        // Dependency rows aren't tagged with projectId directly; scope
        // through the predecessor's project to keep this in one query
        // rather than two-step.
        predecessor: { projectId },
      },
      select: { predecessorId: true, successorId: true },
    }),
  ]);

  const mapped: ActivityInput[] = activities.map((a) => ({
    id: a.id,
    code: a.code,
    name: a.name,
    duration: a.duration,
    totalFloat: a.totalFloat ?? null,
    isCritical: a.isCritical,
    status: DB_STATUS_TO_DOMAIN[a.status] ?? a.status.toLowerCase(),
    activityType: (DB_TYPE_TO_DOMAIN[a.activityType] ?? a.activityType.toLowerCase()) as ActivityInput["activityType"],
    constraintType: a.constraintType
      ? (DB_CONSTRAINT_TO_DOMAIN[a.constraintType] as ActivityInput["constraintType"])
      : null,
  }));

  return { activities: mapped, dependencies };
}

/**
 * Convert a Prisma `ScheduleQualityReport` row into the wire schema.
 */
function rowToReport(row: {
  id: string;
  projectId: string;
  score: number;
  grade: string;
  hasCriticalIssues: boolean;
  tiaReliable: boolean;
  triggeredBy: string;
  computedAt: Date;
  issuesJson: unknown;
  metricsJson: unknown;
}): ScheduleQualityReport {
  return ScheduleQualityReportSchema.parse({
    id: row.id,
    projectId: row.projectId,
    score: row.score,
    grade: row.grade,
    hasCriticalIssues: row.hasCriticalIssues,
    tiaReliable: row.tiaReliable,
    triggeredBy: DB_TRIGGER_TO_DOMAIN[row.triggeredBy] ?? "manual",
    computedAt: row.computedAt.toISOString(),
    issues: row.issuesJson as ScheduleQualityReport["issues"],
    metrics: row.metricsJson as ScheduleQualityReport["metrics"],
  });
}

@Injectable()
export class ScheduleQualityService {
  /**
   * Run the assessment and persist a new report row.
   * Used by all three triggers — import worker, manual run, pre-TIA gate.
   */
  async runAssessment(
    projectId: string,
    triggeredBy: QualityTrigger = "manual",
    importJobId?: string
  ): Promise<ScheduleQualityReport> {
    const project = await prisma.project.findUnique({ where: { id: projectId } });
    if (!project) throw new NotFoundException(`Project ${projectId} not found`);

    const { activities, dependencies } = await loadProjectGraph(projectId);
    const result = assessScheduleQuality(activities, dependencies);

    const row = await prisma.scheduleQualityReport.create({
      data: {
        projectId,
        score: result.score,
        grade: result.grade,
        hasCriticalIssues: result.hasCriticalIssues,
        tiaReliable: result.tiaReliable,
        triggeredBy: DOMAIN_TRIGGER_TO_DB[triggeredBy],
        importJobId: importJobId ?? null,
        // Persist the full domain shapes so the web UI can render the report
        // without having to re-derive metrics from raw activities.
        issuesJson: result.issues as object,
        metricsJson: result.metrics as object,
      },
    });

    return rowToReport(row);
  }

  /**
   * Latest report for a project, or null if none exists yet.
   */
  async getLatest(projectId: string): Promise<ScheduleQualityReport | null> {
    const row = await prisma.scheduleQualityReport.findFirst({
      where: { projectId },
      orderBy: { computedAt: "desc" },
    });
    return row ? rowToReport(row) : null;
  }

  /**
   * Trend view — last N runs, score+grade only.
   */
  async getHistory(projectId: string, limit = 20) {
    const rows = await prisma.scheduleQualityReport.findMany({
      where: { projectId },
      orderBy: { computedAt: "desc" },
      take: limit,
      select: {
        id: true,
        score: true,
        grade: true,
        hasCriticalIssues: true,
        tiaReliable: true,
        triggeredBy: true,
        computedAt: true,
      },
    });

    return ScheduleQualityHistoryEntrySchema.array().parse(
      rows.map((r) => ({
        id: r.id,
        score: r.score,
        grade: r.grade,
        hasCriticalIssues: r.hasCriticalIssues,
        tiaReliable: r.tiaReliable,
        triggeredBy: DB_TRIGGER_TO_DOMAIN[r.triggeredBy] ?? "manual",
        computedAt: r.computedAt.toISOString(),
      }))
    );
  }

  /**
   * Apply a one-shot fix to the schedule for a known issue code.
   *
   * Currently supported:
   *   - `open_ends`: link every activity with no successor to the
   *     project-finish milestone with a finish-to-start dependency.
   *
   * Returns the new quality report after the fix is applied. The caller
   * should also re-run CPM in the engine to refresh floats — auto-fix
   * does NOT trigger CPM (engine choice).
   */
  async autoFix(
    projectId: string,
    body: AutoFixScheduleQuality
  ): Promise<AutoFixResult> {
    const project = await prisma.project.findUnique({
      where: { id: projectId },
    });
    if (!project) throw new NotFoundException(`Project ${projectId} not found`);

    let fixedCount = 0;
    let message = "";

    if (body.issueCode === "open_ends") {
      const result = await this.fixOpenEnds(projectId, body.projectFinishActivityId);
      fixedCount = result.fixedCount;
      message = result.message;
    } else {
      throw new BadRequestException(
        `Auto-fix is not yet supported for issue code "${body.issueCode}". Currently supported: open_ends.`
      );
    }

    // Re-run the assessment so the caller gets the post-fix score.
    const report = await this.runAssessment(projectId, "auto_fix");

    return AutoFixResultSchema.parse({
      issueCode: body.issueCode,
      fixedCount,
      message,
      report,
    });
  }

  /**
   * Find every activity that has no outgoing dependency and is not the
   * project-finish milestone, then create FS links from each to the finish
   * milestone. If no project-finish milestone is provided or inferable,
   * we 400 — the caller has to pick one.
   */
  private async fixOpenEnds(
    projectId: string,
    explicitFinishId?: string
  ): Promise<{ fixedCount: number; message: string }> {
    const activities = await prisma.activity.findMany({
      where: { projectId },
      select: {
        id: true,
        code: true,
        name: true,
        activityType: true,
        duration: true,
        earlyFinish: true,
        plannedFinish: true,
        successors: { select: { id: true } },
      },
    });

    if (activities.length === 0) {
      return { fixedCount: 0, message: "No activities to link." };
    }

    // Pick the project-finish milestone:
    //   1. Caller-supplied id wins.
    //   2. Otherwise pick the milestone (duration=0 OR type=MILESTONE) with the
    //      latest early_finish/planned_finish whose name matches a finish
    //      pattern.
    //   3. Else fall back to the activity with the latest finish.
    // Match EPC project-end vocabulary (handover, taking-over, COD, etc).
    // Keep aligned with the corresponding regex in the domain metrics
    // module — see packages/domain/src/schedule-quality/metrics.ts.
    const FINISH_NAME =
      /(\bfinish|\bcompletion|\bproject\s*end|\bend\s*of\b|\bhandover\b|\btaking[\s-]*over\b|\bprovisional\s+acceptance\b|\bfinal\s+acceptance\b|\bsubstantial\s+completion\b|\bcommercial\s+operation\b|\bcod\b|\bpoh\b)/i;

    let finish: { id: string; code: string; name: string } | null = null;

    if (explicitFinishId) {
      const explicit = activities.find((a) => a.id === explicitFinishId);
      if (!explicit) {
        throw new BadRequestException(
          `Activity ${explicitFinishId} is not in project ${projectId}`
        );
      }
      finish = explicit;
    } else {
      const milestoneCandidates = activities
        .filter(
          (a) =>
            (a.activityType === "MILESTONE" || a.duration === 0) &&
            FINISH_NAME.test(a.name)
        )
        .sort((a, b) => {
          const af = (a.earlyFinish ?? a.plannedFinish)?.getTime() ?? 0;
          const bf = (b.earlyFinish ?? b.plannedFinish)?.getTime() ?? 0;
          return bf - af;
        });
      if (milestoneCandidates.length > 0) {
        finish = milestoneCandidates[0];
      } else {
        const sorted = [...activities].sort((a, b) => {
          const af = (a.earlyFinish ?? a.plannedFinish)?.getTime() ?? 0;
          const bf = (b.earlyFinish ?? b.plannedFinish)?.getTime() ?? 0;
          return bf - af;
        });
        finish = sorted[0] ?? null;
      }
    }

    if (!finish) {
      throw new BadRequestException(
        "Could not determine a project-finish milestone to link open-end activities to. Pass projectFinishActivityId explicitly."
      );
    }

    const finishId = finish.id;
    // Exclude *other* project-end milestones (mechanical completion,
    // taking-over, etc) from the open-end list — they're typically
    // intermediate handover gates that already feed into the chosen
    // project finish. Linking "Mechanical Completion" → "Project
    // Handover" is fine; linking "Project Handover" → "Mechanical
    // Completion" inverts the timeline.
    const openEnds = activities.filter(
      (a) =>
        a.id !== finishId &&
        a.successors.length === 0 &&
        !FINISH_NAME.test(a.name)
    );

    if (openEnds.length === 0) {
      return {
        fixedCount: 0,
        message: `No open-end activities found. Project finish milestone is "${finish.code} ${finish.name}".`,
      };
    }
    // The actual count of new links written is computed below after we
    // exclude already-linked predecessors.

    // Bulk create FS links. createMany skips conflicts via skipDuplicates;
    // we rely on the per-row uniqueness on (predecessorId, successorId)
    // declared by the schema. If you don't have that uniqueness yet, two
    // rapid auto-fix calls could create duplicates — we'd need to add a
    // dedicated `@@unique([predecessorId, successorId])` block on
    // Dependency to be fully safe.
    const data = openEnds.map((a) => ({
      predecessorId: a.id,
      successorId: finishId,
      type: "FS" as const,
      lagDays: 0,
    }));

    // Note: Dependency has no @@unique([predecessorId, successorId]) in the
    // schema, so skipDuplicates won't dedupe at the DB level. Pre-filter
    // any (pred, succ) pairs that already exist to avoid unique-violation
    // surprises on a second auto-fix call.
    const existing = await prisma.dependency.findMany({
      where: {
        successorId: finishId,
        predecessorId: { in: openEnds.map((a) => a.id) },
      },
      select: { predecessorId: true },
    });
    const alreadyLinked = new Set(existing.map((e) => e.predecessorId));
    const filtered = data.filter((d) => !alreadyLinked.has(d.predecessorId));

    if (filtered.length > 0) {
      await prisma.dependency.createMany({ data: filtered });
    }

    return {
      fixedCount: filtered.length,
      message: `Linked ${filtered.length} open-end activities to project finish milestone "${finish.code} ${finish.name}". Re-run CPM to refresh float values.`,
    };
  }
}

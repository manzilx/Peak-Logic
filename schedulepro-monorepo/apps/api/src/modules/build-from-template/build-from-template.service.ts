import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";

import {
  BuildFromTemplateRequestSchema,
  BuildFromTemplateResultSchema,
  ScheduleTemplateSummarySchema,
  type BuildActivityOverride,
  type BuildDependencyOverride,
  type BuildFromTemplateRequest,
  type BuildFromTemplateResult,
  type ScheduleTemplateSummary,
} from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";
import {
  SCHEDULE_TEMPLATES,
  getTemplate,
  instantiateTemplate,
  type InstantiatedActivity,
  type InstantiatedDependency,
  type InstantiatedSchedule,
  type ScheduleTemplate,
} from "@schedulepro/domain";

import { BuildEngineClient } from "./scheduler-engine.client";
import { ScheduleQualityService } from "../schedule-quality/schedule-quality.service";

/**
 * "Build from Scratch" service.
 *
 * Pipeline:
 *   1. Verify the project exists, has no activities, and pin its
 *      startDate to the request date.
 *   2. Instantiate the named template (pure-domain).
 *   3. Bulk-insert WBSNodes → Activities → Dependencies inside a
 *      transaction. We keep the transaction tight (no engine calls
 *      inside it) so a slow Python engine can't lock connections.
 *   4. Run CPM via the engine to populate floats / isCritical.
 *   5. Run Schedule Quality. If grade < A and there are open ends,
 *      auto-fix and re-run quality up to 3 iterations. Never fail
 *      the build — return whatever final grade we land on.
 *
 * Constraints baked in for "contractor-favouring" templates:
 *   - All intra-package links are FS+0 (no compressed FS, no SS/FF
 *     unless the template explicitly overrides).
 *   - Hard constraints only on contract milestones (NTP, contractual
 *     finish, etc), not on contractor activities.
 *   - "By Others" packages are baked into the WBS as separate
 *     packages so the boundary is visible — TIA can later attribute
 *     delays cleanly.
 */
const ACTIVITY_TYPE_MAP = {
  task: "TASK",
  milestone: "MILESTONE",
  loe: "LOE",
  summary: "SUMMARY",
} as const;

const CONSTRAINT_TYPE_MAP = {
  asap: "ASAP",
  alap: "ALAP",
  snet: "SNET",
  snlt: "SNLT",
  fnet: "FNET",
  fnlt: "FNLT",
  mso: "MSO",
  mfo: "MFO",
} as const;

const DEPENDENCY_TYPE_MAP = {
  fs: "FS",
  ss: "SS",
  ff: "FF",
  sf: "SF",
} as const;

@Injectable()
export class BuildFromTemplateService {
  private readonly logger = new Logger(BuildFromTemplateService.name);

  constructor(
    private readonly engine: BuildEngineClient,
    private readonly quality: ScheduleQualityService
  ) {}

  /**
   * Public template catalogue for the picker UI.
   */
  listTemplates(): ScheduleTemplateSummary[] {
    return SCHEDULE_TEMPLATES.map((t) =>
      ScheduleTemplateSummarySchema.parse({
        id: t.id,
        name: t.name,
        tagline: t.tagline,
        description: t.description,
        typicalDurationDays: t.typicalDurationDays,
        packageCount: t.packages.length,
        activityCount: t.packages.reduce(
          (sum, p) => sum + p.activities.length,
          0
        ),
      })
    );
  }

  async build(body: BuildFromTemplateRequest): Promise<BuildFromTemplateResult> {
    const input = BuildFromTemplateRequestSchema.parse(body);

    const project = await prisma.project.findUnique({
      where: { id: input.projectId },
      include: { _count: { select: { activities: true } } },
    });
    if (!project) {
      throw new NotFoundException(`Project ${input.projectId} not found`);
    }
    if (project._count.activities > 0) {
      throw new BadRequestException(
        "Project already has activities. Build-from-template requires an empty project."
      );
    }

    const template = getTemplate(input.templateId);
    if (!template) {
      throw new BadRequestException(
        `Unknown template id "${input.templateId}".`
      );
    }

    // The "blank" template is a pseudo-template — it has no
    // built-in activities, so the caller MUST send a non-empty
    // customActivities payload, otherwise we'd persist nothing.
    if (
      input.templateId === "blank" &&
      (!input.customActivities || input.customActivities.length === 0)
    ) {
      throw new BadRequestException(
        "Blank schedule requires at least one activity. Add activities in the editor (step 5) and click 'Apply edits to preview' before committing."
      );
    }

    // If the wizard sent inline edits, materialise the schedule
    // from those instead of re-instantiating the template fresh.
    // The template still seeds package metadata for the WBS rows.
    let schedule: InstantiatedSchedule;
    if (input.customActivities && input.customActivities.length > 0) {
      schedule = this.scheduleFromOverrides(
        input.customActivities,
        input.customDependencies ?? [],
        template
      );
    } else {
      schedule = instantiateTemplate(template, {
        startDate: input.startDate,
      });
    }

    // 1. Pin the project's startDate so CPM has an anchor.
    await prisma.project.update({
      where: { id: input.projectId },
      data: { startDate: new Date(`${input.startDate}T00:00:00Z`) },
    });

    // 2. Bulk-insert WBS + activities + dependencies in a transaction.
    await this.persistSchedule(input.projectId, schedule);
    this.logger.log(
      `Persisted ${schedule.activities.length} activities + ` +
        `${schedule.dependencies.length} dependencies for project ` +
        `${input.projectId}`
    );

    // 3. Run CPM so floats / isCritical / earlyFinish get populated.
    let projectFinish: string | null = null;
    try {
      const cpm = await this.engine.runCpm(input.projectId);
      projectFinish = cpm.projectFinish;
    } catch (error) {
      // Engine outage is bad but recoverable — the user has activities
      // and dependencies already. Log and let Schedule Quality try
      // anyway; the report will flag missing floats as a metric issue.
      this.logger.error(
        `CPM run failed for project ${input.projectId} after build: ` +
          (error instanceof Error ? error.message : String(error))
      );
    }

    // 4. Quality gate + auto-fix loop. Cap at 3 iterations so a buggy
    //    fix can't loop forever; in practice 1 iteration is enough
    //    for the Hydro template (6 open ends → 0).
    let report = await this.quality.runAssessment(input.projectId, "manual");
    let autoFixesApplied = 0;
    const MAX_AUTO_FIXES = 3;
    while (
      autoFixesApplied < MAX_AUTO_FIXES &&
      report.grade !== "A" &&
      report.metrics.openFinishCount > 0
    ) {
      const finishActivity = await this.findFinishActivity(
        input.projectId,
        schedule.projectFinishCode
      );
      const fix = await this.quality.autoFix(input.projectId, {
        issueCode: "open_ends",
        projectFinishActivityId: finishActivity?.id,
      });
      autoFixesApplied += 1;
      this.logger.log(
        `Auto-fix #${autoFixesApplied} for project ${input.projectId}: ` +
          fix.message
      );
      // Re-run CPM after fix so floats are correct, then re-assess.
      try {
        const cpm = await this.engine.runCpm(input.projectId);
        projectFinish = cpm.projectFinish;
      } catch (error) {
        this.logger.error(
          `CPM run failed after auto-fix #${autoFixesApplied}: ` +
            (error instanceof Error ? error.message : String(error))
        );
      }
      report = await this.quality.runAssessment(input.projectId, "auto_fix");
      // If the fixer didn't actually close any open ends, stop —
      // otherwise we loop forever on a structurally-impossible case.
      if (fix.fixedCount === 0) break;
    }

    const passedQualityGate =
      report.grade === "A" ||
      (report.grade === "B" && !report.hasCriticalIssues);

    const message = this.composeMessage(
      schedule,
      report,
      autoFixesApplied,
      passedQualityGate
    );

    return BuildFromTemplateResultSchema.parse({
      projectId: input.projectId,
      templateId: input.templateId,
      activitiesCreated: schedule.activities.length,
      dependenciesCreated: schedule.dependencies.length,
      autoFixesApplied,
      finalGrade: report.grade,
      finalScore: report.score,
      passedQualityGate,
      projectFinish,
      message,
    });
  }

  // ── Internals ─────────────────────────────────────────────

  /**
   * Build an InstantiatedSchedule from explicit activities +
   * dependencies (the wizard's edit step). The template is still
   * used to provide package metadata (display names) for any WBS
   * codes that match — codes the user introduced themselves get
   * a default name of the code.
   */
  private scheduleFromOverrides(
    activities: BuildActivityOverride[],
    dependencies: BuildDependencyOverride[],
    template: ScheduleTemplate
  ): InstantiatedSchedule {
    const wbsByPackage: Record<string, string[]> = {};
    const packageNameByCode = new Map<string, string>();
    for (const p of template.packages) packageNameByCode.set(p.code, p.name);

    const instActivities: InstantiatedActivity[] = activities.map((a) => ({
      code: a.code,
      wbsCode: a.wbsCode,
      name: a.name,
      duration: a.duration,
      activityType: a.activityType,
      responsibility: a.responsibility,
      constraintType: a.constraintType,
      constraintDate: a.constraintDate,
      description: a.description,
    }));

    for (const a of instActivities) {
      if (!wbsByPackage[a.wbsCode]) wbsByPackage[a.wbsCode] = [];
      wbsByPackage[a.wbsCode].push(a.code);
    }

    // Preserve template package order; append any user-introduced
    // package codes at the end so we don't drop activities that
    // reference unknown WBS codes.
    const seenCodes = new Set<string>();
    const packageMeta: { code: string; name: string }[] = [];
    for (const p of template.packages) {
      if (wbsByPackage[p.code]) {
        packageMeta.push({ code: p.code, name: p.name });
        seenCodes.add(p.code);
      }
    }
    for (const code of Object.keys(wbsByPackage)) {
      if (seenCodes.has(code)) continue;
      packageMeta.push({
        code,
        name: packageNameByCode.get(code) ?? code,
      });
    }

    const instDependencies: InstantiatedDependency[] = dependencies.map((d) => ({
      predecessorCode: d.predecessorCode,
      successorCode: d.successorCode,
      type: d.type,
      lagDays: d.lagDays,
      description: d.description,
    }));

    // Project finish: prefer the template's named anchor if it
    // still exists in the activity set; else the activity with no
    // outgoing dependency that ends latest by name (project-end
    // milestones live at the end of every sane EPC schedule).
    let projectFinishCode = template.projectFinishCode;
    if (!instActivities.some((a) => a.code === projectFinishCode)) {
      const successors = new Set(
        instDependencies.map((d) => d.predecessorCode)
      );
      const openEnds = instActivities.filter((a) => !successors.has(a.code));
      projectFinishCode =
        openEnds[openEnds.length - 1]?.code ??
        instActivities[instActivities.length - 1]?.code ??
        template.projectFinishCode;
    }

    return {
      activities: instActivities,
      dependencies: instDependencies,
      wbsByPackage,
      packageMeta,
      projectFinishCode,
    };
  }

  private async persistSchedule(
    projectId: string,
    schedule: InstantiatedSchedule
  ): Promise<void> {
    // Activities live in a flat list, but every activity is tagged
    // with `wbsCode` — we hydrate the WBSNode rows first and keep a
    // code → id map to stamp on each activity insert.
    await prisma.$transaction(
      async (tx) => {
        const wbsCodeToId = new Map<string, string>();
        for (const pkg of schedule.packageMeta) {
          const node = await tx.wBSNode.create({
            data: {
              projectId,
              code: pkg.code,
              name: pkg.name,
              sortOrder: 0,
            },
          });
          wbsCodeToId.set(pkg.code, node.id);
        }

        // Activities — createMany is faster, but we need ids for the
        // dependency step. Two options:
        //   (a) createMany then refetch by code,
        //   (b) loop-and-create capturing each id.
        // We pick (a): one bulk insert + one indexed read is faster
        // than N round trips.
        await tx.activity.createMany({
          data: schedule.activities.map((a) =>
            this.activityCreateData(projectId, a, wbsCodeToId)
          ),
        });

        const inserted = await tx.activity.findMany({
          where: { projectId },
          select: { id: true, code: true },
        });
        const codeToId = new Map<string, string>();
        for (const row of inserted) codeToId.set(row.code, row.id);

        const depRows = schedule.dependencies
          .map((d) => this.dependencyCreateData(d, codeToId))
          .filter((row): row is NonNullable<typeof row> => row !== null);

        if (depRows.length > 0) {
          await tx.dependency.createMany({
            data: depRows,
            skipDuplicates: true,
          });
        }
      },
      { timeout: 30_000 }
    );
  }

  private activityCreateData(
    projectId: string,
    a: InstantiatedActivity,
    wbsCodeToId: Map<string, string>
  ) {
    const wbsId = wbsCodeToId.get(a.wbsCode) ?? null;
    if (!wbsId) {
      throw new Error(
        `Activity ${a.code} references unknown WBS code "${a.wbsCode}"`
      );
    }
    return {
      projectId,
      wbsId,
      code: a.code,
      name: a.name,
      description: a.description ?? "",
      activityType: ACTIVITY_TYPE_MAP[a.activityType],
      duration: a.duration,
      constraintType: a.constraintType
        ? CONSTRAINT_TYPE_MAP[a.constraintType]
        : null,
      constraintDate: a.constraintDate
        ? new Date(`${a.constraintDate}T00:00:00Z`)
        : null,
    };
  }

  private dependencyCreateData(
    d: InstantiatedDependency,
    codeToId: Map<string, string>
  ) {
    const predecessorId = codeToId.get(d.predecessorCode);
    const successorId = codeToId.get(d.successorCode);
    if (!predecessorId || !successorId) {
      // Skip silently rather than throw — template-time test catches
      // the missing-code case; in production a typo'd template should
      // not nuke the whole build.
      this.logger.warn(
        `Dependency ${d.predecessorCode} → ${d.successorCode} skipped: ` +
          `code not found`
      );
      return null;
    }
    return {
      predecessorId,
      successorId,
      type: DEPENDENCY_TYPE_MAP[d.type],
      lagDays: d.lagDays,
    };
  }

  /**
   * Resolve the template's named project-finish anchor to a real
   * activity row. Falls back to null — the quality service has its
   * own milestone-detection heuristic when this is missing.
   */
  private async findFinishActivity(
    projectId: string,
    projectFinishCode: string
  ) {
    return prisma.activity.findFirst({
      where: { projectId, code: projectFinishCode },
      select: { id: true },
    });
  }

  private composeMessage(
    schedule: InstantiatedSchedule,
    report: { grade: string; score: number; metrics: { openFinishCount: number } },
    autoFixesApplied: number,
    passed: boolean
  ): string {
    const parts: string[] = [];
    parts.push(
      `Built ${schedule.activities.length} activities across ` +
        `${schedule.packageMeta.length} packages.`
    );
    if (autoFixesApplied > 0) {
      parts.push(
        `Auto-fix applied ${autoFixesApplied} time(s) to close open ends.`
      );
    }
    parts.push(
      `Final Schedule Quality grade: ${report.grade} (${report.score}/100).`
    );
    if (passed) {
      parts.push("Project is ready for TIA — quality gate passed.");
    } else {
      parts.push(
        report.metrics.openFinishCount > 0
          ? "Open-end activities remain — review manually."
          : "Quality gate not met — review the report for details."
      );
    }
    return parts.join(" ");
  }
}

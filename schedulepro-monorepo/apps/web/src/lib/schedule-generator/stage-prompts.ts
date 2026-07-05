import type {
  ActivitiesStageRequest,
  DependenciesStageRequest,
  RefineRequest,
  WbsStageRequest,
} from "./stage-schemas";

/**
 * Prompt builders for the staged schedule generator. Each stage gets
 * a small, focused prompt — the model never has to emit more than a
 * few thousand tokens in one response, which is what makes the
 * pipeline reliable.
 *
 * Shared conventions (kept consistent across stages so the pieces
 * assemble cleanly):
 *   - Activity codes: "<WBSCODE>-NNN" (e.g. "ABS-010"), increments
 *     of 10 so refinement can insert between.
 *   - Milestones have duration 0.
 *   - Lags in working days, FS+0 preferred (contractor-favouring,
 *     clean TIA story).
 */

const SCHEDULER_PERSONA =
  "You are an expert CPM scheduler for large EPC construction/infrastructure projects. " +
  "You produce realistic, contractor-favouring schedules: FS+0 dependencies preferred, " +
  "float kept on contractor-controlled work, hard logic only (no preferential constraints).";

export function buildWbsStagePrompt(input: WbsStageRequest): string {
  const included = input.scopePackages.filter(
    (sp) => sp.included && !sp.customerScope
  );
  const customer = input.scopePackages.filter((sp) => sp.customerScope);
  const excluded = input.scopePackages.filter(
    (sp) => !sp.included && !sp.customerScope
  );

  const scopeLines = [
    included.length > 0
      ? `INCLUDED scope (plan activity packages for these):\n${included.map((sp) => `  - ${sp.name}`).join("\n")}`
      : "",
    customer.length > 0
      ? `CUSTOMER SCOPE (no activities — only interface milestones):\n${customer.map((sp) => `  - ${sp.name}`).join("\n")}`
      : "",
    excluded.length > 0
      ? `EXCLUDED (ignore completely):\n${excluded.map((sp) => `  - ${sp.name}`).join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  return `${SCHEDULER_PERSONA}

Plan the structure of a CPM schedule. Do NOT generate the detailed activities yet — only the WBS skeleton, a per-package generation plan, and the project-level milestones.

PROJECT TYPE: ${input.projectType}
PROJECT NAME: ${input.projectName}
TARGET DURATION: ${input.durationMonths} months
${scopeLines}
${input.notes ? `\nAdditional context:\n${input.notes}\n` : ""}
OUTPUT REQUIREMENTS:
1. "wbs": 2-level WBS. Level 1 = phases/areas, level 2 = packages. Codes short + uppercase (e.g. "ENG", "ENG-CIV"). parentCode null for level 1.
2. "packagePlans": one entry per LEAF wbs node that should contain activities. activityCount 4-25 depending on package complexity (total across all packages should land between 60 and 150 for a typical project). guidance = one sentence telling the activity generator what to cover.
3. "milestones": project-level milestones as activities with duration 0 and activityType "milestone" — NTP/Project Start, key interface handovers for customer-scope items, Engineering Complete, Material on Site, Mechanical Completion, First Sync/First Output (as applicable), COD/Handover. Place them under a dedicated "MS" wbs code (include "MS" in the wbs array).
4. Milestone codes: "MS-010", "MS-020", ... Activity codes are NOT generated at this stage.`;
}

export function buildActivitiesStagePrompt(
  input: ActivitiesStageRequest
): string {
  return `${SCHEDULER_PERSONA}

Generate the detailed activities for ONE package of a larger schedule. Other packages are generated separately — do NOT create activities outside this package.

PROJECT TYPE: ${input.projectType}
PROJECT NAME: ${input.projectName}
TARGET DURATION: ${input.durationMonths} months (whole project)

THIS PACKAGE:
  WBS code: ${input.plan.wbsCode}
  Name: ${input.plan.packageName}
  Activity count: exactly ${input.plan.activityCount} (±2 acceptable)
  Guidance: ${input.plan.guidance || "cover the package scope end-to-end"}

OTHER PACKAGES (for boundary awareness only — do NOT generate for these):
${input.otherPackages.map((p) => `  - ${p.wbsCode}: ${p.name}`).join("\n")}
${input.notes ? `\nAdditional context:\n${input.notes}\n` : ""}
OUTPUT REQUIREMENTS:
1. "activities": every activity has wbsCode "${input.plan.wbsCode}", code format "${input.plan.wbsCode}-NNN" (NNN = 010, 020, 030 … increments of 10), realistic working-day durations, activityType "task" (use "milestone" with duration 0 only for genuine package-completion gates).
2. "internalDependencies": chain THIS package's activities into a buildable sequence. FS lag 0 preferred; SS/FF with lag only where genuinely concurrent. Reference only codes generated here. Every activity except the first must have at least one predecessor within the package.`;
}

export function buildDependenciesStagePrompt(
  input: DependenciesStageRequest
): string {
  const byPackage = new Map<string, { code: string; name: string; activityType: string }[]>();
  for (const a of input.activities) {
    const list = byPackage.get(a.wbsCode) ?? [];
    list.push(a);
    byPackage.set(a.wbsCode, list);
  }
  const catalogue = [...byPackage.entries()]
    .map(
      ([wbs, acts]) =>
        `${wbs}:\n${acts.map((a) => `  ${a.code} ${a.activityType === "milestone" ? "◆" : "·"} ${a.name}`).join("\n")}`
    )
    .join("\n");

  return `${SCHEDULER_PERSONA}

The schedule's packages each have internally-linked activities already. Your job: add the CROSS-PACKAGE dependencies that tie the network together, and wire the project milestones in.

PROJECT TYPE: ${input.projectType}
TARGET DURATION: ${input.durationMonths} months
${input.notes ? `\nAdditional context:\n${input.notes}\n` : ""}
ACTIVITY CATALOGUE (code ◆=milestone ·=task name, grouped by package):
${catalogue}

OUTPUT REQUIREMENTS — "dependencies" array where each entry references two codes from the catalogue:
1. Engineering → Procurement → Construction → Commissioning flow between packages (e.g. last design activity FS→ first procurement activity of the same system).
2. Milestones: NTP/start milestone precedes the first real activity; completion milestones (Mechanical Completion, COD…) succeed the activities that achieve them; interface milestones link customer handovers into the chain that needs them.
3. Every package's chain must connect to the wider network (no isolated package islands).
4. The final project milestone (COD/Handover) must be reachable from every package (directly or transitively).
5. FS lag 0 preferred. 30-80 dependencies typical. Do NOT duplicate intra-package links that obviously already exist (you were not shown them — only add links BETWEEN packages or to/from MS-* milestones).`;
}

export function buildRefinePrompt(input: RefineRequest): string {
  const acts = input.schedule.activities
    .map((a) => {
      const base = `${a.code}|${a.wbsCode}|${a.duration}d|${a.activityType === "milestone" ? "M" : "T"}|${a.name}`;
      // Optional suffix columns only when set — keeps the base line
      // format (and token cost) unchanged for plain schedules.
      // Description is deliberately NOT in the table (token bloat).
      const resp =
        a.responsibility && a.responsibility !== "contractor"
          ? `|R=${a.responsibility}`
          : "";
      const cons = a.constraintType
        ? `|C=${a.constraintType}${a.constraintDate ? `:${a.constraintDate}` : ""}`
        : "";
      return `${base}${resp}${cons}`;
    })
    .join("\n");
  const deps = input.schedule.dependencies
    .map(
      (d) =>
        `${d.predecessorCode}->${d.successorCode}${d.depType !== "FS" || d.lag !== 0 ? `(${d.depType}${d.lag >= 0 ? "+" : ""}${d.lag})` : ""}`
    )
    .join(", ");
  const wbs = input.schedule.wbs
    .map((w) => `${w.code}${w.parentCode ? `<${w.parentCode}` : ""}:${w.name}`)
    .join(", ");

  const ctx = input.context;
  const ctxLines = ctx
    ? [
        ctx.projectName ? `Project: ${ctx.projectName}` : null,
        ctx.durationMonths
          ? `Target duration: ${ctx.durationMonths} months`
          : null,
        ctx.startDate ? `Start date: ${ctx.startDate}` : null,
        ctx.notes?.trim() ? `Notes: ${ctx.notes.trim()}` : null,
      ].filter((l): l is string => l !== null)
    : [];
  const contextBlock =
    ctxLines.length > 0 ? `\nPROJECT CONTEXT:\n${ctxLines.join("\n")}\n` : "";

  return `${SCHEDULER_PERSONA}

You are EDITING an existing schedule via patch operations. Apply the user's instruction with the SMALLEST set of changes — do not regenerate or restructure anything they didn't ask about.
${contextBlock}
CURRENT WBS: ${wbs}

CURRENT ACTIVITIES (code|wbs|duration|M/T|name):
${acts}

CURRENT DEPENDENCIES: ${deps}

AVAILABLE OPERATIONS:
- add_activity {activity} / update_activity {code, patch:{name?, duration?, wbsCode?, activityType?}} / delete_activity {code}
- add_dependency {dependency} / delete_dependency {predecessorCode, successorCode}
- update_dependency {predecessorCode, successorCode, patch:{depType?, lag?}} — change a link's type or lag in place (never delete+re-add for this)
- add_wbs {wbs} / update_wbs {code, patch:{name}} (rename) / delete_wbs {code, reassignTo?} — reassignTo is REQUIRED when the package still has activities
- set_constraint {code, constraintType, constraintDate?} — types: asap, alap, snet, snlt, fnet, fnlt, mso, mfo (lowercase). Date-anchored types REQUIRE constraintDate (YYYY-MM-DD). constraintType null removes the constraint.
- set_responsibility {code, responsibility} — contractor | employer | neutral | by_others
- set_description {code, description}
- scale_durations {codes? | wbsCode?, factor? | delta?} — ONE selector and ONE of factor/delta. Use this for uniform changes across many activities (never dozens of update_activity ops). Milestones are never affected; tasks never drop below 1 day.

USER INSTRUCTION:
${input.instruction}

OUTPUT REQUIREMENTS:
1. "ops": the patch operations. New activity codes follow the package's existing "<WBS>-NNN" pattern (pick unused NNN, increments of 10 — between existing numbers is fine). New activities MUST be wired in with add_dependency ops (no orphans). If the instruction implies a new package, emit add_wbs first.
2. "summary": one sentence describing the change, suitable for a chat reply.
3. If the instruction is impossible or unclear, return zero ops and explain why in "summary".
4. Prefer the SMALLEST ops that do the job: update_dependency over delete+re-add; one scale_durations over many duration updates.
5. NEVER emit set_constraint unless the user explicitly asks to pin or constrain a date — constraints are preferential logic; good CPM schedules use dependency logic instead. If asked to "finish X by <date>", prefer adjusting logic/durations and say so in "summary"; only constrain on an explicit request.`;
}

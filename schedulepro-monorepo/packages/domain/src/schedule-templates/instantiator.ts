/**
 * Template instantiator — turns a `ScheduleTemplate` into a flat
 * activity + dependency list ready to be persisted.
 *
 * Pure logic, no Postgres / Prisma. The API layer takes the output
 * and inserts rows; the web layer takes the same output to render
 * Mermaid previews before commit.
 *
 * Two-pass structure:
 *   1. Materialize every activity with its absolute code
 *      (`<package>-<localCode>`). Produces stable IDs the dependency
 *      step can reference.
 *   2. Walk the package list — chain activities FS+0 within each
 *      package — then layer the explicit cross-package + override
 *      dependencies on top.
 */

import type {
  ConstraintType,
  DependencyType,
  PackageTemplate,
  Responsibility,
  ScheduleTemplate,
  TemplateDependency,
} from "./types";

export interface InstantiatedActivity {
  /** Final activity code, e.g. "EM-ENG-01" or "MS-001". */
  code: string;
  /** WBS package code, e.g. "EM-ENG". */
  wbsCode: string;
  /** Human name. */
  name: string;
  /** Working-day duration. */
  duration: number;
  activityType: "task" | "milestone" | "loe" | "summary";
  responsibility: Responsibility;
  constraintType?: ConstraintType;
  /** ISO date — present only when constraintType is set. */
  constraintDate?: string;
  description?: string;
}

export interface InstantiatedDependency {
  predecessorCode: string;
  successorCode: string;
  type: DependencyType;
  lagDays: number;
  description?: string;
}

export interface InstantiatedSchedule {
  activities: InstantiatedActivity[];
  dependencies: InstantiatedDependency[];
  /** Map: package code -> [activity codes] for the WBS Mermaid view. */
  wbsByPackage: Record<string, string[]>;
  /** Package-level metadata (display order preserved). */
  packageMeta: { code: string; name: string }[];
  /** Final code of the project-finish anchor (e.g. "INT-03"). */
  projectFinishCode: string;
}

export interface InstantiateOptions {
  /** Project start date as ISO yyyy-mm-dd; constraints resolve against this. */
  startDate: string;
}

function activityCodeOf(packageCode: string, localCode: string): string {
  // The MS package always emits "MS-<local>" — keep that shape.
  // Other packages emit "<package>-<localCode>".
  return `${packageCode}-${localCode}`;
}

function addCalendarDays(isoDate: string, days: number): string {
  // Constraints resolve against calendar days from project start.
  // The CPM engine itself uses working days for activity math, so
  // calendar-day resolution here is good enough for the constraint
  // anchor — and it keeps the instantiator pure (no calendar lookup).
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function intraPackageChain(
  pkg: PackageTemplate
): InstantiatedDependency[] {
  // If the template overrides intra-package dependencies, use those.
  // Otherwise chain activities FS+0 in declaration order.
  if (pkg.internalDependencies && pkg.internalDependencies.length > 0) {
    return pkg.internalDependencies.map((d) =>
      resolveTemplateDependency(d, pkg.code)
    );
  }
  const chain: InstantiatedDependency[] = [];
  for (let i = 1; i < pkg.activities.length; i += 1) {
    const pred = pkg.activities[i - 1];
    const succ = pkg.activities[i];
    chain.push({
      predecessorCode: activityCodeOf(pkg.code, pred.localCode),
      successorCode: activityCodeOf(pkg.code, succ.localCode),
      type: "fs",
      lagDays: 0,
    });
  }
  return chain;
}

function resolveTemplateDependency(
  d: TemplateDependency,
  defaultPackage: string
): InstantiatedDependency {
  // Predecessor / successor strings come in two forms:
  //   - "PKG-LOCALCODE" (already absolute) — pass through.
  //   - "LOCALCODE" (intra-package shorthand) — prefix with the
  //     defaultPackage.
  const absolutize = (s: string) => (s.includes("-") ? s : `${defaultPackage}-${s}`);
  return {
    predecessorCode: absolutize(d.predecessor),
    successorCode: absolutize(d.successor),
    type: d.type ?? "fs",
    lagDays: d.lagDays ?? 0,
    description: d.description,
  };
}

export function instantiateTemplate(
  template: ScheduleTemplate,
  opts: InstantiateOptions
): InstantiatedSchedule {
  const activities: InstantiatedActivity[] = [];
  const wbsByPackage: Record<string, string[]> = {};

  // ── Pass 1: materialize activities ──
  for (const pkg of template.packages) {
    wbsByPackage[pkg.code] = [];
    for (const a of pkg.activities) {
      const code = activityCodeOf(pkg.code, a.localCode);
      const constraintDate =
        a.constraintType !== undefined && a.constraintOffsetDays !== undefined
          ? addCalendarDays(opts.startDate, a.constraintOffsetDays)
          : undefined;
      activities.push({
        code,
        wbsCode: pkg.code,
        name: a.name,
        duration: a.duration,
        activityType: a.activityType ?? "task",
        responsibility: a.responsibility ?? "contractor",
        constraintType: a.constraintType,
        constraintDate,
        description: a.description,
      });
      wbsByPackage[pkg.code].push(code);
    }
  }

  // ── Pass 2: dependencies ──
  // Explicit `crossPackageDependencies` sometimes restate a pair the
  // auto-generated intra-package FS+0 chain already produces (e.g. a
  // milestone-to-milestone handover that's both "next in the package"
  // and explicitly documented with a tooltip description). When that
  // happens the explicit declaration wins — it may carry a non-default
  // type/lag or a description the auto-chain can't express — so:
  //   1. Resolve + dedup the explicit list first (keep first occurrence
  //      on a duplicate explicit declaration), keyed on the FINAL
  //      (absolutized) code pair.
  //   2. Generate each package's intra-chain and drop any pair already
  //      claimed by the explicit list.
  const explicitDeps: InstantiatedDependency[] = [];
  const explicitPairKeys = new Set<string>();
  for (const d of template.crossPackageDependencies) {
    const resolved = resolveTemplateDependency(d, "");
    const key = `${resolved.predecessorCode}->${resolved.successorCode}`;
    if (explicitPairKeys.has(key)) continue; // duplicate explicit declaration — keep first
    explicitPairKeys.add(key);
    explicitDeps.push(resolved);
  }

  const dependencies: InstantiatedDependency[] = [];
  for (const pkg of template.packages) {
    for (const d of intraPackageChain(pkg)) {
      const key = `${d.predecessorCode}->${d.successorCode}`;
      if (explicitPairKeys.has(key)) continue; // explicit declaration wins
      dependencies.push(d);
    }
  }
  dependencies.push(...explicitDeps);

  return {
    activities,
    dependencies,
    wbsByPackage,
    packageMeta: template.packages.map((p) => ({ code: p.code, name: p.name })),
    projectFinishCode: template.projectFinishCode,
  };
}

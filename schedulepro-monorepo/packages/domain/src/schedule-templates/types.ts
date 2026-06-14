/**
 * Schedule templates — reusable, contractor-favouring blueprints that
 * instantiate into a DCMA-grade-A, TIA-pass schedule.
 *
 * Design intent:
 *   - Every output activity defaults to a working-day duration the
 *     contractor can defend (front-loaded by ~10% on procurement /
 *     manufacturing where the variability is real).
 *   - Dependencies use FS+0 unless explicitly noted. SS+lag and SF
 *     are avoided because they cause TIA propagation to argue about
 *     "what was concurrent". Plain FS+0 is the cleanest claim story.
 *   - Hard date constraints (MSO/MFO/SNET/SNLT) appear ONLY on
 *     contractually-binding milestones (NTP, contract effective,
 *     handover, taking-over). Float belongs to the contractor.
 *   - Templates always include a "Customer Civil Interfaces (By
 *     Others)" package with explicit handover milestones — pre-bakes
 *     the interface boundary into the schedule so EOT entitlement is
 *     evidenced from day one.
 *
 * The instantiator (in apps/api) walks a template, creates Postgres
 * rows, runs CPM, runs Schedule Quality, applies auto-fix loops
 * until grade ≥ A, then returns the final report. Templates that
 * don't naturally land at grade A are template bugs — not
 * user-fixable — and we test them in __tests__.
 */

export type ConstraintType =
  | "asap"
  | "alap"
  | "snet"
  | "snlt"
  | "fnet"
  | "fnlt"
  | "mso"
  | "mfo";

export type DependencyType = "fs" | "ss" | "ff" | "sf";

export type Responsibility = "contractor" | "employer" | "neutral" | "by_others";

/**
 * One activity in a template. The instantiator turns each into a
 * Postgres `Activity` row with code = `<wbsCode>-<localCode>`.
 *
 * `localCode` is the package-relative sequence (e.g. "01" or "001");
 * combined with package code "ENG" it yields the final activity code
 * "ENG-01". Keep localCode HYPHEN-FREE: dependency absolutization treats
 * any code containing "-" as already package-qualified, so a hyphenated
 * localCode referenced via shorthand in an internalDependency would NOT
 * receive its package prefix and would dangle.
 */
export interface ActivityTemplate {
  /** Package-relative sequence code, e.g. "01" or "001" (no hyphen). */
  localCode: string;
  /** Display name. */
  name: string;
  /** Working-day duration. Use 0 for milestones. */
  duration: number;
  /** Activity type; defaults to "task". */
  activityType?: "task" | "milestone" | "loe" | "summary";
  /** Owner of this activity for EOT-claim attribution. */
  responsibility?: Responsibility;
  /** Hard-date constraint (rare — only on contract milestones). */
  constraintType?: ConstraintType;
  /**
   * Days from project start when this constraint applies (resolved
   * by the instantiator against the user-supplied start date).
   * Required when `constraintType` is set.
   */
  constraintOffsetDays?: number;
  /** Optional explanation surfaced in the UI. */
  description?: string;
}

/**
 * One package (WBS leaf) inside a template.
 */
export interface PackageTemplate {
  /** WBS-level code. e.g. "EM" for Electro-Mechanical. */
  code: string;
  /** Human-readable WBS name. */
  name: string;
  /** Activities inside the package (FS+0 chained in order unless overridden). */
  activities: ActivityTemplate[];
  /**
   * Inter-activity dependencies WITHIN the package. If omitted, the
   * instantiator chains all activities in order with FS+0. Use this
   * to override the default chain (e.g. parallel work, SS, FF).
   */
  internalDependencies?: TemplateDependency[];
}

/**
 * Cross-package dependency in a template. Identifies activities by
 * `<package_code>-<local_code>` pairs, e.g. `EM-ENG-05` -> `EM-PRO-01`.
 */
export interface TemplateDependency {
  predecessor: string; // "<package>-<localCode>" or just localCode if intra-package
  successor: string;
  type?: DependencyType; // defaults to "fs"
  lagDays?: number; // defaults to 0
  description?: string; // appears in tooltip
}

/**
 * The full template a user picks at the "Build from Scratch" entry
 * point. Top-level metadata + the list of packages + cross-package
 * dependencies + the project finish milestone.
 */
export interface ScheduleTemplate {
  /** Stable id, e.g. "generic-epc" / "hydro-epc". */
  id: string;
  /** Display name shown in the picker. */
  name: string;
  /** One-line tagline. */
  tagline: string;
  /** Full description (1-2 paragraphs). */
  description: string;
  /** Heuristic project duration (working days) — used for the picker UI. */
  typicalDurationDays: number;
  /** Packages (WBS leaves) in display order. */
  packages: PackageTemplate[];
  /** Inter-package dependencies (handovers between packages). */
  crossPackageDependencies: TemplateDependency[];
  /**
   * Code of the activity (in `<package>-<local>` form) the
   * instantiator should treat as the project-finish milestone for
   * the open-ends auto-fix.
   */
  projectFinishCode: string;
}

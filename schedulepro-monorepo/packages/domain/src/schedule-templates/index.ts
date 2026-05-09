/**
 * Schedule template registry — exports every template + helpers.
 */

import type { ScheduleTemplate } from "./types";
import { BLANK } from "./blank";
import { GENERIC_EPC } from "./generic-epc";
import { HYDRO_EPC } from "./hydro-epc";

export type {
  ActivityTemplate,
  ConstraintType,
  PackageTemplate,
  Responsibility,
  ScheduleTemplate,
  TemplateDependency,
} from "./types";
// Re-export under a namespaced alias to avoid a clash with the
// existing `DependencyType` exported by ./scheduling/dependency.
export type { DependencyType as TemplateDependencyKind } from "./types";

export {
  instantiateTemplate,
  type InstantiateOptions,
  type InstantiatedActivity,
  type InstantiatedDependency,
  type InstantiatedSchedule,
} from "./instantiator";

export {
  computeCpm,
  computeCpmFromInstantiated,
  type CpmActivityInput,
  type CpmActivityResult,
  type CpmDependencyInput,
  type CpmResult,
} from "./cpm";

export { renderWbsTree, renderDependencyGraph } from "./mermaid";

/**
 * Order matters for the picker UI: BLANK first so users who want
 * full manual control don't have to scroll past the EPC templates.
 */
export const SCHEDULE_TEMPLATES: ScheduleTemplate[] = [
  BLANK,
  GENERIC_EPC,
  HYDRO_EPC,
];

export function getTemplate(id: string): ScheduleTemplate | null {
  return SCHEDULE_TEMPLATES.find((t) => t.id === id) ?? null;
}

export { BLANK, GENERIC_EPC, HYDRO_EPC };

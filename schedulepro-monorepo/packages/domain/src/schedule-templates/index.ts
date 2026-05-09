/**
 * Schedule template registry — exports every template + helpers.
 */

import type { ScheduleTemplate } from "./types";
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

export const SCHEDULE_TEMPLATES: ScheduleTemplate[] = [GENERIC_EPC, HYDRO_EPC];

export function getTemplate(id: string): ScheduleTemplate | null {
  return SCHEDULE_TEMPLATES.find((t) => t.id === id) ?? null;
}

export { GENERIC_EPC, HYDRO_EPC };

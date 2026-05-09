/**
 * The "Blank" pseudo-template — zero packages, zero activities.
 *
 * Used by the Build-from-Scratch wizard when the user wants to
 * start from a clean slate and add every activity by hand. The
 * instantiator returns an empty `InstantiatedSchedule`; the wizard
 * skips the WBS / network preview steps and drops the user
 * straight into the editor.
 *
 * On commit, the API service uses this template's
 * `projectFinishCode` only as a fallback if the user-edited
 * activities don't already include one — see
 * `BuildFromTemplateService.scheduleFromOverrides`.
 */

import type { ScheduleTemplate } from "./types";

export const BLANK: ScheduleTemplate = {
  id: "blank",
  name: "Start Blank",
  tagline: "Empty schedule · build every activity yourself",
  description:
    "No pre-defined packages or activities. Use this when you want full manual control — add activities one by one, set predecessors, and watch ES/EF/LS/LF/TF/FF compute live from the same engine that runs at commit. Best for unique projects that don't fit the EPC pattern.",
  typicalDurationDays: 1,
  packages: [],
  crossPackageDependencies: [],
  // Stub — the editor's first activity becomes the de-facto
  // project finish if the user doesn't designate one.
  projectFinishCode: "FINISH",
};

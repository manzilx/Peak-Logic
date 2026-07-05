import type { ScheduleQualityIssue } from "@schedulepro/domain";

/**
 * Preset copilot instructions. Chips PREFILL the input (the user
 * reviews/edits and presses Enter) — one stray click never burns a
 * model call. Issue-card Fix buttons DO auto-send: the intent is
 * explicit, and the pending-proposal card still gates application.
 */

export interface QuickAction {
  id: string;
  label: string;
  instruction: string;
}

export const DEFAULT_QUICK_ACTIONS: QuickAction[] = [
  {
    id: "milestones",
    label: "Add milestones",
    instruction:
      "Add the key interface and completion milestones this schedule is missing (NTP, major handovers, mechanical completion, COD as applicable) and wire them into the network with FS links.",
  },
  {
    id: "open-ends",
    label: "Fix open ends",
    instruction:
      "Find activities missing predecessors or successors and wire them into the network with FS+0 links that respect the package sequence. Do not touch activities that are legitimately first or last.",
  },
  {
    id: "compress",
    label: "Compress critical path",
    instruction:
      "Shorten the project by compressing the critical path: reduce durations where realistic or overlap sequential work with SS/FF links. Keep the changes minimal and say what you compressed.",
  },
  {
    id: "renumber",
    label: "Renumber codes",
    instruction:
      "Renumber activity codes to the <WBSCODE>-NNN convention in increments of 10, keeping every dependency pointed at the right activity.",
  },
];

/** Format a quality issue as a copilot instruction (Fix button). */
export function buildFixInstruction(issue: ScheduleQualityIssue): string {
  return `Fix this schedule quality issue with the smallest change set. Issue: ${issue.title}. ${issue.message} Suggested fix: ${issue.fixSuggestion}`;
}

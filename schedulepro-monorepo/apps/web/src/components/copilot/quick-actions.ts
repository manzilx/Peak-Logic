import type { ScheduleQualityIssue } from "@schedulepro/domain";

import type { GeneratedSchedule } from "../../lib/schedule-generator/pipeline";
import { computeOpenEnds } from "../../lib/schedule-editor/graph-mutations";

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
  /**
   * When set, the chip prefills with this instead of `instruction`,
   * computed against the live schedule. Lets an action name concrete
   * activity codes — deriving "which activities are open-ended" from
   * a 100+ row dependency table is exactly the kind of set arithmetic
   * LLMs get wrong, so we compute it here and hand over the answer.
   */
  buildInstruction?: (schedule: GeneratedSchedule) => string;
}

/** Cap code lists in prompts — enough to act on, never a token flood. */
const MAX_LISTED_CODES = 15;

function listCodes(codes: string[]): string {
  const shown = codes.slice(0, MAX_LISTED_CODES).join(", ");
  return codes.length > MAX_LISTED_CODES
    ? `${shown} (+${codes.length - MAX_LISTED_CODES} more)`
    : shown;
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
    buildInstruction: (schedule) => {
      const { noPredecessor, noSuccessor } = computeOpenEnds(
        schedule.dependencies,
        schedule.activities.map((a: { code: string }) => a.code)
      );
      if (noPredecessor.length + noSuccessor.length === 0) {
        return "Every activity already has both a predecessor and a successor — no open ends to fix.";
      }
      const lines = [
        "Wire these open-ended activities into the network with FS+0 links that respect the package sequence (the app computed these lists — trust them, do not re-derive):",
      ];
      if (noPredecessor.length > 0) {
        lines.push(`- No predecessor: ${listCodes(noPredecessor)}`);
      }
      if (noSuccessor.length > 0) {
        lines.push(`- No successor: ${listCodes(noSuccessor)}`);
      }
      lines.push(
        "Leave the project's legitimate start and finish milestones alone."
      );
      return lines.join("\n");
    },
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

/**
 * Concrete, app-computed targets for an issue fix. Optional — when a
 * studio can cheaply name the offending activities (open ends from the
 * dependency array, worst floats from the last CPM), passing them here
 * turns a vague "fix high float" prompt into an actionable one.
 */
export interface FixContext {
  openEnds?: { noPredecessor: string[]; noSuccessor: string[] };
  /** Worst offenders first, pre-filtered by the caller. */
  topFloat?: Array<{ code: string; totalFloat: number }>;
}

const OPEN_END_ISSUES: ReadonlySet<string> = new Set([
  "open_ends",
  "open_starts",
  "dangling_activities",
  "low_logic_density",
]);
const FLOAT_ISSUES: ReadonlySet<string> = new Set([
  "extreme_max_float",
  "excessive_high_float",
]);

/** Format a quality issue as a copilot instruction (Fix button). */
export function buildFixInstruction(
  issue: ScheduleQualityIssue,
  context?: FixContext
): string {
  const base = `Fix this schedule quality issue with the smallest change set. Issue: ${issue.title}. ${issue.message} Suggested fix: ${issue.fixSuggestion}`;

  const targets: string[] = [];
  if (context?.openEnds && OPEN_END_ISSUES.has(issue.code)) {
    const { noPredecessor, noSuccessor } = context.openEnds;
    if (noPredecessor.length > 0) {
      targets.push(`activities with no predecessor: ${listCodes(noPredecessor)}`);
    }
    if (noSuccessor.length > 0) {
      targets.push(`activities with no successor: ${listCodes(noSuccessor)}`);
    }
  }
  if (context?.topFloat && context.topFloat.length > 0 && FLOAT_ISSUES.has(issue.code)) {
    targets.push(
      `highest-float activities: ${context.topFloat
        .slice(0, MAX_LISTED_CODES)
        .map((t) => `${t.code} (${t.totalFloat}d)`)
        .join(", ")}`
    );
  }
  if (targets.length === 0) return base;
  return `${base}\nConcrete targets (computed by the app — trust these, do not re-derive): ${targets.join("; ")}.`;
}

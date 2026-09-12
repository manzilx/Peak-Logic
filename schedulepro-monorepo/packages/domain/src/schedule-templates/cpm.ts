/**
 * Pure-JS CPM forward + backward pass for the Build-from-Scratch
 * editor. Used to compute ES/EF/LS/LF/TF/FF/isCritical live in the
 * browser as the user edits activities and dependencies — no API
 * round-trip required. The authoritative CPM still runs in the
 * Python engine after commit; this is a "what-you-see-is-what-the-
 * engine-will-see" preview.
 *
 * Caveats / scope:
 *   - Working-day arithmetic (no calendar — every day counts).
 *     The Python engine respects the project calendar; durations
 *     here are in working days, so ES/EF are working-day offsets
 *     from project start.
 *   - Supports FS/SS/FF/SF dependency types with integer lag.
 *   - Detects cycles and bails out cleanly with a `cyclic: true`
 *     flag rather than infinite-looping.
 *   - Constraints (MSO/MFO/SNET/etc.) are applied as anchors:
 *     MSO pins ES on its date, MFO pins EF, SNET/FNET use as min,
 *     SNLT/FNLT use as max. constraintDate must be a working-day
 *     offset from project start (passed in as `constraintDay`).
 */

import type {
  InstantiatedActivity,
  InstantiatedDependency,
} from "./instantiator";

export interface CpmActivityResult {
  code: string;
  earlyStart: number; // working-day offset from project start (day 0)
  earlyFinish: number;
  lateStart: number;
  lateFinish: number;
  totalFloat: number;
  freeFloat: number;
  isCritical: boolean;
}

export interface CpmResult {
  activities: Map<string, CpmActivityResult>;
  projectFinish: number;
  cyclic: boolean;
  unreachable: string[];
}

/**
 * Editable activity input — the editor passes a superset of
 * InstantiatedActivity but we only need the CPM-relevant fields.
 */
export interface CpmActivityInput {
  code: string;
  duration: number;
  /** Optional working-day offset for constraint anchoring. */
  constraintDay?: number;
  constraintType?:
    | "asap"
    | "alap"
    | "snet"
    | "snlt"
    | "fnet"
    | "fnlt"
    | "mso"
    | "mfo";
}

export type CpmDependencyInput = Pick<
  InstantiatedDependency,
  "predecessorCode" | "successorCode" | "type" | "lagDays"
>;

export function computeCpm(
  activities: CpmActivityInput[],
  dependencies: CpmDependencyInput[]
): CpmResult {
  const codes = new Set(activities.map((a) => a.code));
  const byCode = new Map<string, CpmActivityInput>();
  for (const a of activities) byCode.set(a.code, a);

  // Build adjacency lists (ignoring deps that reference unknown codes).
  const succs = new Map<string, CpmDependencyInput[]>();
  const preds = new Map<string, CpmDependencyInput[]>();
  for (const c of codes) {
    succs.set(c, []);
    preds.set(c, []);
  }
  for (const d of dependencies) {
    if (!codes.has(d.predecessorCode) || !codes.has(d.successorCode)) continue;
    succs.get(d.predecessorCode)!.push(d);
    preds.get(d.successorCode)!.push(d);
  }

  // Topological sort via Kahn's algorithm. If we can't drain every
  // node, the graph is cyclic and CPM is undefined.
  const inDeg = new Map<string, number>();
  for (const c of codes) inDeg.set(c, preds.get(c)!.length);
  const queue: string[] = [];
  for (const [c, n] of inDeg) if (n === 0) queue.push(c);
  const topo: string[] = [];
  while (queue.length > 0) {
    const c = queue.shift()!;
    topo.push(c);
    for (const d of succs.get(c)!) {
      const next = inDeg.get(d.successorCode)! - 1;
      inDeg.set(d.successorCode, next);
      if (next === 0) queue.push(d.successorCode);
    }
  }
  if (topo.length !== codes.size) {
    return {
      activities: new Map(),
      projectFinish: 0,
      cyclic: true,
      unreachable: [...codes].filter((c) => !topo.includes(c)),
    };
  }

  // ── Forward pass ──
  const ES = new Map<string, number>();
  const EF = new Map<string, number>();
  for (const c of topo) {
    const a = byCode.get(c)!;
    let es = 0;
    for (const d of preds.get(c)!) {
      const pES = ES.get(d.predecessorCode) ?? 0;
      const pEF = EF.get(d.predecessorCode) ?? 0;
      let candidate = es;
      switch (d.type) {
        case "fs":
          candidate = pEF + d.lagDays;
          break;
        case "ss":
          candidate = pES + d.lagDays;
          break;
        case "ff":
          // succ EF >= pred EF + lag, so succ ES >= pred EF + lag - dur
          candidate = pEF + d.lagDays - a.duration;
          break;
        case "sf":
          // succ EF >= pred ES + lag, so succ ES >= pred ES + lag - dur
          candidate = pES + d.lagDays - a.duration;
          break;
      }
      if (candidate > es) es = candidate;
    }
    // Apply hard constraints.
    if (a.constraintType && a.constraintDay !== undefined) {
      switch (a.constraintType) {
        case "mso":
          es = a.constraintDay;
          break;
        case "snet":
          if (a.constraintDay > es) es = a.constraintDay;
          break;
        case "snlt":
          // SNLT is enforced in backward pass via LS bound; forward
          // just clamps if user provided a "Start On" semantic.
          break;
        case "fnet":
          if (a.constraintDay - a.duration > es) es = a.constraintDay - a.duration;
          break;
        case "mfo":
          es = a.constraintDay - a.duration;
          break;
      }
    }
    ES.set(c, es);
    EF.set(c, es + a.duration);
  }

  const projectFinish = Math.max(...EF.values(), 0);

  // ── Backward pass ──
  const LS = new Map<string, number>();
  const LF = new Map<string, number>();
  for (const c of [...topo].reverse()) {
    const a = byCode.get(c)!;
    // LF = min(projectFinish, all successor-derived candidates). Seeding
    // at projectFinish (rather than +Infinity) ensures an activity whose
    // only successors are looser than the project end (e.g. an SS link
    // that lets the successor start well before this activity finishes)
    // can't have its late finish pushed past the project finish.
    let lf = projectFinish;
    const succsHere = succs.get(c)!;
    for (const d of succsHere) {
      const sLS = LS.get(d.successorCode) ?? projectFinish;
      const sLF = LF.get(d.successorCode) ?? projectFinish;
      let candidate = lf;
      switch (d.type) {
        case "fs":
          candidate = sLS - d.lagDays;
          break;
        case "ss":
          // pred LS = succ LS - lag, so pred LF = pred LS + dur
          candidate = sLS - d.lagDays + a.duration;
          break;
        case "ff":
          candidate = sLF - d.lagDays;
          break;
        case "sf":
          // pred LS = succ LF - lag, so pred LF = pred LS + dur
          candidate = sLF - d.lagDays + a.duration;
          break;
      }
      if (candidate < lf) lf = candidate;
    }
    // Apply finish-side constraints.
    if (a.constraintType && a.constraintDay !== undefined) {
      switch (a.constraintType) {
        case "mfo":
          lf = a.constraintDay;
          break;
        case "fnlt":
          if (a.constraintDay < lf) lf = a.constraintDay;
          break;
        case "snlt":
          if (a.constraintDay + a.duration < lf) lf = a.constraintDay + a.duration;
          break;
        case "mso":
          lf = a.constraintDay + a.duration;
          break;
      }
    }
    LF.set(c, lf);
    LS.set(c, lf - a.duration);
  }

  // ── Floats + criticality ──
  const out = new Map<string, CpmActivityResult>();
  for (const c of topo) {
    const es = ES.get(c)!;
    const ef = EF.get(c)!;
    const ls = LS.get(c)!;
    const lf = LF.get(c)!;
    const tf = ls - es;
    // Free float = how long this activity can slip before it pushes the
    // early start/finish of ANY successor. Account for dependency type
    // AND lag (not just FS), so SS/FF/SF and lagged links report the
    // right FF — matching the Python engine's per-successor slack.
    // Day offsets use the exclusive-end convention (EF = ES + duration),
    // so there is no off-by-one term as in the calendar-aware engine.
    let ff = tf; // no successors → free float equals total float
    const succsHere = succs.get(c)!;
    if (succsHere.length > 0) {
      ff = Number.POSITIVE_INFINITY;
      for (const d of succsHere) {
        const sES = ES.get(d.successorCode) ?? projectFinish;
        const sEF = EF.get(d.successorCode) ?? projectFinish;
        let slack: number;
        switch (d.type) {
          case "ss":
            // succ.ES >= pred.ES + lag
            slack = sES - es - d.lagDays;
            break;
          case "ff":
            // succ.EF >= pred.EF + lag
            slack = sEF - ef - d.lagDays;
            break;
          case "sf":
            // succ.EF >= pred.ES + lag
            slack = sEF - es - d.lagDays;
            break;
          case "fs":
          default:
            // succ.ES >= pred.EF + lag
            slack = sES - ef - d.lagDays;
            break;
        }
        if (slack < ff) ff = slack;
      }
      if (!Number.isFinite(ff)) ff = 0;
    }
    out.set(c, {
      code: c,
      earlyStart: es,
      earlyFinish: ef,
      lateStart: ls,
      lateFinish: lf,
      totalFloat: tf,
      freeFloat: Math.max(0, ff),
      isCritical: tf <= 0,
    });
  }

  return {
    activities: out,
    projectFinish,
    cyclic: false,
    unreachable: [],
  };
}

/**
 * Convenience: run CPM directly on an InstantiatedSchedule shape
 * (passes through to `computeCpm`). The wizard uses this when it
 * wants to overlay computed values on the template's instantiated
 * activities without converting types.
 */
export function computeCpmFromInstantiated(
  activities: InstantiatedActivity[],
  dependencies: InstantiatedDependency[],
  startDayOffsetByCode?: Map<string, number>
): CpmResult {
  return computeCpm(
    activities.map((a) => ({
      code: a.code,
      duration: a.duration,
      constraintType: a.constraintType,
      constraintDay: startDayOffsetByCode?.get(a.code),
    })),
    dependencies
  );
}

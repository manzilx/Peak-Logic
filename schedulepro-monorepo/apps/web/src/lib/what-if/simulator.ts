/**
 * Frontend CPM what-if simulator.
 *
 * Takes a set of activities + dependencies and a single change (delay or
 * duration override) and propagates the impact through the network using a
 * forward + backward pass. Returns a new activity set with updated dates
 * and a freshly computed critical path.
 *
 * Unit system
 * -----------
 * All durations, lags and date arithmetic are in **working days**. When a
 * WorkCalendar is supplied, weekends and holidays are skipped exactly like
 * the authoritative backend CPM (postgres_cpm_service.py). When no calendar
 * is supplied the simulator falls back to the legacy 7-day approximation so
 * existing call sites keep working, but callers should always pass the
 * project's calendar when available.
 *
 * Critical-path detection
 * -----------------------
 * The engine runs a true backward pass and marks activities as critical
 * when their total float is <= 0. This correctly handles parallel paths of
 * equal length and activities that feed into the finish through multiple
 * routes — the single-chain walk used by the previous implementation was
 * insufficient.
 */

import {
  DEFAULT_CALENDAR,
  addWorkingDays,
  compileCalendar,
  snapToWorkingDay,
  workingDaysBetween,
  type CompiledCalendar,
  type WorkCalendar,
} from "./calendar";

export interface SimActivity {
  id: string;
  code: string;
  name: string;
  duration: number;
  plannedStart: string | null;
  earlyStart: string | null;
  earlyFinish: string | null;
  totalFloat: number | null;
  isCritical: boolean;
  status: string;
  percentComplete?: number;
}

export interface SimDependency {
  id: string;
  predecessorId: string;
  successorId: string;
  type: string; // "fs" | "ss" | "ff" | "sf"
  lagDays: number;
}

export interface SimChange {
  activityId: string;
  kind: "delay" | "duration" | "duration_delta";
  /**
   * For "delay": days to push the activity's start.
   * For "duration": new total duration in days (absolute).
   * For "duration_delta": days to ADD to the existing duration.
   */
  value: number;
}

export interface SimOptions {
  /** Calendar used for working-day arithmetic. Defaults to Mon–Fri. */
  calendar?: WorkCalendar;
}

export interface SimResult {
  /** New activity list with updated plannedStart/duration/isCritical/totalFloat */
  activities: SimActivity[];
  /** ISO date of new project finish (latest early finish) */
  projectFinish: string;
  /** Working days added vs. original project finish */
  deltaDays: number;
  /** Activity ids on the new critical path */
  criticalIds: Set<string>;
  /** Original critical ids (for diff) */
  originalCriticalIds: Set<string>;
  /** Number of activities whose dates moved */
  impactedCount: number;
}

// ── Helpers ────────────────────────────────────────────────────────

function parseDate(s: string | null): Date | null {
  if (!s) return null;
  // Handle "2025-07-01" or full ISO strings
  const d = new Date(s.length === 10 ? s + "T00:00:00" : s);
  return isNaN(d.getTime()) ? null : d;
}

function toISODate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// ── Topological sort ──────────────────────────────────────────────

function topoSort(
  activities: SimActivity[],
  dependencies: SimDependency[]
): string[] {
  const adj = new Map<string, string[]>();
  const indeg = new Map<string, number>();
  activities.forEach((a) => {
    adj.set(a.id, []);
    indeg.set(a.id, 0);
  });
  dependencies.forEach((d) => {
    if (!adj.has(d.predecessorId) || !adj.has(d.successorId)) return;
    adj.get(d.predecessorId)!.push(d.successorId);
    indeg.set(d.successorId, (indeg.get(d.successorId) ?? 0) + 1);
  });

  const queue: string[] = [];
  indeg.forEach((deg, id) => {
    if (deg === 0) queue.push(id);
  });

  const order: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    order.push(id);
    for (const succ of adj.get(id) ?? []) {
      const d = (indeg.get(succ) ?? 0) - 1;
      indeg.set(succ, d);
      if (d === 0) queue.push(succ);
    }
  }

  // Append any remaining nodes (cycle safety)
  if (order.length < activities.length) {
    activities.forEach((a) => {
      if (!order.includes(a.id)) order.push(a.id);
    });
  }
  return order;
}

// ── Forward / backward pass state ─────────────────────────────────

interface ActState {
  /** Early start (working-day adjusted) */
  start: Date;
  /** Early finish (working-day adjusted). For non-zero duration this is
   *  working-day `duration - 1` steps after `start` (inclusive days). */
  finish: Date;
  duration: number;
  /** Late start (from backward pass) */
  lateStart: Date;
  /** Late finish (from backward pass) */
  lateFinish: Date;
  /** totalFloat = lateStart - earlyStart, in working days */
  totalFloat: number;
}

/**
 * For a non-zero-duration activity, early finish = start + (duration-1)
 * working days (inclusive-day convention matching the backend engine).
 * For a zero-duration milestone, finish = start.
 */
function computeFinish(
  start: Date,
  duration: number,
  cc: CompiledCalendar
): Date {
  if (duration <= 0) return start;
  return addWorkingDays(start, duration - 1, cc);
}

/**
 * For a non-zero-duration activity, given late finish, derive late start as
 * lateFinish - (duration-1) working days. Mirrors the backend backward pass.
 */
function computeLateStart(
  lateFinish: Date,
  duration: number,
  cc: CompiledCalendar
): Date {
  if (duration <= 0) return lateFinish;
  return addWorkingDays(lateFinish, -(duration - 1), cc);
}

/**
 * Run a forward pass with a given set of changes. Returns the populated
 * state map and the project finish (latest early finish). Used twice inside
 * `simulateWhatIf` — once with no changes to establish the true baseline
 * finish (needed for an accurate delta), then once with the actual changes.
 *
 * When `baselineState` is provided, "delay" changes are applied relative to
 * the baseline's early start (i.e. where the activity would actually start
 * with deps propagated) rather than the raw plannedStart. This matches the
 * intuitive meaning of "delay this activity by N days".
 */
function runForwardPass(
  activities: SimActivity[],
  order: string[],
  actMap: Map<string, SimActivity>,
  depsBySucc: Map<string, SimDependency[]>,
  projectOrigin: Date,
  changesByActivity: Map<string, SimChange[]>,
  cc: CompiledCalendar,
  baselineState?: Map<string, ActState>
): { state: Map<string, ActState>; latestFinish: Date } {
  const delayMinStart = new Map<string, Date>();
  const state = new Map<string, ActState>();

  for (const id of order) {
    const a = actMap.get(id);
    if (!a) continue;
    const rawStart = parseDate(a.plannedStart) ?? projectOrigin;
    let start = snapToWorkingDay(rawStart, cc);
    let duration = a.duration;

    const applicable = changesByActivity.get(id);
    if (applicable) {
      // Delay reference point: the baseline early start if we have one,
      // otherwise the activity's own snapped plannedStart. This ensures
      // "delay by 5 days" means 5 days later than the activity would have
      // started naturally, not 5 days from a stale plannedStart.
      const delayBase = baselineState?.get(id)?.start ?? start;
      for (const c of applicable) {
        if (c.kind === "delay") {
          const delayed = addWorkingDays(delayBase, c.value, cc);
          if (delayed > start) start = delayed;
          const existing = delayMinStart.get(id);
          if (!existing || delayed > existing) delayMinStart.set(id, delayed);
        } else if (c.kind === "duration") {
          duration = Math.max(0, c.value);
        } else if (c.kind === "duration_delta") {
          duration = Math.max(0, duration + c.value);
        }
      }
    }

    state.set(id, {
      start,
      finish: computeFinish(start, duration, cc),
      duration,
      lateStart: start,
      lateFinish: computeFinish(start, duration, cc),
      totalFloat: 0,
    });
  }

  // Forward pass — push each activity's early start based on predecessors.
  for (const id of order) {
    const cur = state.get(id);
    const a = actMap.get(id);
    if (!cur || !a) continue;

    const preds = depsBySucc.get(id) ?? [];
    let bestStart = cur.start;

    for (const dep of preds) {
      const p = state.get(dep.predecessorId);
      if (!p) continue;
      const lag = dep.lagDays || 0;
      let requiredStart: Date;
      switch ((dep.type || "fs").toLowerCase()) {
        case "ss":
          requiredStart = addWorkingDays(p.start, lag, cc);
          break;
        case "ff": {
          // succ.finish >= pred.finish + lag
          // For a non-zero successor we convert finish → start by stepping
          // back (duration - 1) working days.
          const reqFinish = addWorkingDays(p.finish, lag, cc);
          requiredStart =
            cur.duration > 0
              ? addWorkingDays(reqFinish, -(cur.duration - 1), cc)
              : reqFinish;
          break;
        }
        case "sf": {
          // succ.finish >= pred.start + lag
          const reqFinish = addWorkingDays(p.start, lag, cc);
          requiredStart =
            cur.duration > 0
              ? addWorkingDays(reqFinish, -(cur.duration - 1), cc)
              : reqFinish;
          break;
        }
        case "fs":
        default: {
          // Next working day after pred.finish, then add lag.
          const base = addWorkingDays(p.finish, 1, cc);
          requiredStart = lag ? addWorkingDays(base, lag, cc) : base;
          break;
        }
      }
      if (requiredStart > bestStart) {
        bestStart = requiredStart;
      }
    }

    // Respect an explicit late-start floor from a user-applied delay.
    const floor = delayMinStart.get(id);
    if (floor && bestStart < floor) bestStart = floor;

    cur.start = bestStart;
    cur.finish = computeFinish(bestStart, cur.duration, cc);
  }

  let latestFinish = new Date(0);
  for (const [, s] of state) {
    if (s.finish > latestFinish) latestFinish = s.finish;
  }
  // Activities with no deps and an epoch finish shouldn't dominate; ensure
  // we return a sensible date even for an empty project.
  if (latestFinish.getTime() === 0 && state.size > 0) {
    for (const [, s] of state) {
      latestFinish = s.finish;
      break;
    }
  }
  return { state, latestFinish };
}

export function simulateWhatIf(
  activities: SimActivity[],
  dependencies: SimDependency[],
  changeInput: SimChange | SimChange[],
  options: SimOptions = {}
): SimResult {
  const cc = compileCalendar(options.calendar ?? DEFAULT_CALENDAR);

  // Normalize changes to an array and build a lookup by activity id.
  // Multiple changes can target different activities (a delay event with
  // many affected activities) OR the same activity (stacked delays).
  const changes: SimChange[] = Array.isArray(changeInput)
    ? changeInput
    : [changeInput];
  const changesByActivity = new Map<string, SimChange[]>();
  for (const c of changes) {
    if (!changesByActivity.has(c.activityId))
      changesByActivity.set(c.activityId, []);
    changesByActivity.get(c.activityId)!.push(c);
  }

  // Build lookup maps
  const actMap = new Map(activities.map((a) => [a.id, a]));
  const depsBySucc = new Map<string, SimDependency[]>();
  const depsByPred = new Map<string, SimDependency[]>();
  dependencies.forEach((d) => {
    if (!depsBySucc.has(d.successorId)) depsBySucc.set(d.successorId, []);
    depsBySucc.get(d.successorId)!.push(d);
    if (!depsByPred.has(d.predecessorId)) depsByPred.set(d.predecessorId, []);
    depsByPred.get(d.predecessorId)!.push(d);
  });

  // Determine project origin: earliest plannedStart (snapped to working day)
  const dates = activities
    .map((a) => parseDate(a.plannedStart))
    .filter((d): d is Date => d !== null);
  if (dates.length === 0) {
    return {
      activities,
      projectFinish: "",
      deltaDays: 0,
      criticalIds: new Set(
        activities.filter((a) => a.isCritical).map((a) => a.id)
      ),
      originalCriticalIds: new Set(
        activities.filter((a) => a.isCritical).map((a) => a.id)
      ),
      impactedCount: 0,
    };
  }
  const projectOrigin = snapToWorkingDay(
    new Date(Math.min(...dates.map((d) => d.getTime()))),
    cc
  );

  const order = topoSort(activities, dependencies);

  // ── Baseline forward pass (no changes) ─────────────────────────
  //
  // Always run a baseline pass with an empty change set. We need this for:
  //   1. An accurate `deltaDays` (compared against the dep-propagated finish,
  //      not raw plannedStart values).
  //   2. Anchoring "delay" changes to where each activity actually starts,
  //      so "delay by N working days" behaves intuitively.
  const baseline = runForwardPass(
    activities,
    order,
    actMap,
    depsBySucc,
    projectOrigin,
    new Map(),
    cc
  );

  // ── Scenario forward pass ──────────────────────────────────────
  const { state, latestFinish } =
    changesByActivity.size === 0
      ? baseline
      : runForwardPass(
          activities,
          order,
          actMap,
          depsBySucc,
          projectOrigin,
          changesByActivity,
          cc,
          baseline.state
        );

  const baselineFinish = baseline.latestFinish;

  // ── Backward pass ──────────────────────────────────────────────
  //
  // Seeds every activity's late finish with the project finish, then walks
  // the order in reverse and pulls each late finish back to the earliest
  // late-start of its successors (accounting for dependency type and lag).
  for (const [, s] of state) {
    s.lateFinish = latestFinish;
    s.lateStart = computeLateStart(latestFinish, s.duration, cc);
  }

  for (let i = order.length - 1; i >= 0; i--) {
    const id = order[i];
    const cur = state.get(id);
    if (!cur) continue;

    const succs = depsByPred.get(id) ?? [];
    // Constrain late finish based on the successors this activity feeds.
    let lateFinish = cur.lateFinish;
    for (const dep of succs) {
      const s = state.get(dep.successorId);
      if (!s) continue;
      const lag = dep.lagDays || 0;
      let candidate: Date;
      switch ((dep.type || "fs").toLowerCase()) {
        case "ss": {
          // succ.start >= pred.start + lag
          // => pred.lateStart <= succ.lateStart - lag
          // => pred.lateFinish <= lateStart_from_pred + (dur-1)
          const lsFromSucc = addWorkingDays(s.lateStart, -lag, cc);
          candidate =
            cur.duration > 0
              ? addWorkingDays(lsFromSucc, cur.duration - 1, cc)
              : lsFromSucc;
          break;
        }
        case "ff": {
          // succ.finish >= pred.finish + lag
          // => pred.lateFinish <= succ.lateFinish - lag
          candidate = addWorkingDays(s.lateFinish, -lag, cc);
          break;
        }
        case "sf": {
          // succ.finish >= pred.start + lag
          // => pred.lateStart <= succ.lateFinish - lag
          const lsFromSucc = addWorkingDays(s.lateFinish, -lag, cc);
          candidate =
            cur.duration > 0
              ? addWorkingDays(lsFromSucc, cur.duration - 1, cc)
              : lsFromSucc;
          break;
        }
        case "fs":
        default: {
          // succ.start >= pred.finish + 1 + lag
          // => pred.lateFinish <= succ.lateStart - 1 - lag
          const lsFromSucc = addWorkingDays(
            s.lateStart,
            -(1 + lag),
            cc
          );
          candidate = lsFromSucc;
          break;
        }
      }
      if (candidate < lateFinish) lateFinish = candidate;
    }
    cur.lateFinish = lateFinish;
    cur.lateStart = computeLateStart(lateFinish, cur.duration, cc);
    cur.totalFloat = workingDaysBetween(cur.start, cur.lateStart, cc);
  }

  // Critical = total float <= 0 (working days). Using a small tolerance of 0
  // because all math is already integer-valued working days.
  const criticalIds = new Set<string>();
  state.forEach((s, id) => {
    if (s.totalFloat <= 0) criticalIds.add(id);
  });

  // Build new activity list
  const originalCriticalIds = new Set(
    activities.filter((a) => a.isCritical).map((a) => a.id)
  );

  let impactedCount = 0;
  const newActivities: SimActivity[] = activities.map((a) => {
    const s = state.get(a.id);
    if (!s) return a;
    const newStart = toISODate(s.start);
    const newDur = s.duration;
    const origStart = a.plannedStart;
    if (newStart !== origStart || newDur !== a.duration) {
      impactedCount += 1;
    }
    return {
      ...a,
      plannedStart: newStart,
      earlyStart: newStart,
      // For display we show the "calendar finish" (start + duration working
      // days) so Gantt bars in the UI still span the right number of days.
      earlyFinish: toISODate(
        addWorkingDays(s.start, Math.max(newDur, 0), cc)
      ),
      duration: newDur,
      isCritical: criticalIds.has(a.id),
      totalFloat: s.totalFloat,
    };
  });

  const deltaDays = Math.max(
    0,
    workingDaysBetween(baselineFinish, latestFinish, cc)
  );

  return {
    activities: newActivities,
    projectFinish: toISODate(latestFinish),
    deltaDays,
    criticalIds,
    originalCriticalIds,
    impactedCount,
  };
}

// ── Delay event → SimChange[] adapter ─────────────────────────────

/**
 * A delay event as it comes back from the API / Prisma model.
 * `durationDays` is in WORKING days per schema.prisma.
 */
export interface DelayEventLike {
  id: string;
  name: string;
  delayType: string; // "duration_extension" | "late_start" | "suspension" | "added_activity"
  durationDays: number;
  affectedActivityIds?: string[];
}

/**
 * Convert a delay event into simulator changes, one per affected activity.
 *
 * - DURATION_EXTENSION:
 *     • 1 affected activity → that activity's duration grows by durationDays
 *       (a genuine duration extension).
 *     • >1 affected activities → the event represents a single physical delay
 *       blocking multiple activities, so it maps to a late-start floor on each
 *       (the same behaviour as LATE_START/SUSPENSION). This keeps the impact
 *       at durationDays instead of multiplying by the number of serial
 *       activities on the critical path.
 * - LATE_START: each activity's start is pushed by durationDays working days
 * - SUSPENSION: same effect as LATE_START at this approximation level
 * - ADDED_ACTIVITY: same as suspension
 */
export function delayEventToChanges(event: DelayEventLike): SimChange[] {
  const ids = event.affectedActivityIds ?? [];
  if (ids.length === 0 || event.durationDays <= 0) return [];

  const type = (event.delayType || "duration_extension").toLowerCase();
  const kind: SimChange["kind"] =
    type === "duration_extension" && ids.length === 1
      ? "duration_delta"
      : "delay";

  return ids.map((activityId) => ({
    activityId,
    kind,
    value: event.durationDays,
  }));
}

/**
 * Merge multiple delay events into a single set of changes.
 * When two events target the same activity, the effects stack.
 */
export function delayEventsToChanges(
  events: DelayEventLike[]
): SimChange[] {
  const result: SimChange[] = [];
  for (const ev of events) {
    result.push(...delayEventToChanges(ev));
  }
  return result;
}

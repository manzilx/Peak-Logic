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
  actualStart?: string | null;
  actualFinish?: string | null;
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
  kind: "delay" | "duration" | "duration_delta" | "not_before";
  /**
   * For "delay": working days to add to the activity's cascaded early
   * start (i.e. after predecessor propagation). Stacks additively with
   * other `delay` changes on the same activity, matching the SCL
   * Protocol LATE_START semantic used by the backend TIA engine.
   * For "duration": new total duration in working days (absolute).
   * For "duration_delta": working days to ADD to the existing duration.
   * For "not_before": ignored (see `date` instead).
   */
  value: number;
  /**
   * Hard start-no-earlier-than date (ISO YYYY-MM-DD). Only used for the
   * "not_before" kind. Models a blocker / suspension window whose end is
   * an absolute calendar date, e.g. "no work on this activity until the
   * utility relocation is complete on 2026-08-15". Matches the backend
   * TIA's behaviour of inserting a synthetic predecessor activity with
   * `plannedStart = event.startDate` and `duration = event.durationDays`.
   */
  date?: string;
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

  // Append any remaining nodes (cycle safety). CPM requires a DAG; a
  // cycle means the schedule data is malformed. We still return a usable
  // order so the UI doesn't crash, but log a warning for diagnostics.
  if (order.length < activities.length) {
    const sorted = new Set(order);
    const cycleNodes: string[] = [];
    for (const a of activities) {
      if (!sorted.has(a.id)) {
        cycleNodes.push(a.id);
        order.push(a.id);
      }
    }
    console.warn(
      `[CPM] Circular dependency detected — ${cycleNodes.length} activities in cycle:`,
      cycleNodes.slice(0, 10)
    );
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
 * `delay`-kind changes are applied AFTER the predecessor cascade, so N
 * working days of late-start stack on top of whatever start the dependency
 * chain produces. This matches the backend TIA engine's LATE_START branch
 * where each event is measured against the current (post-previous-event)
 * early start, not the original plannedStart.
 */
/**
 * Inner forward pass — handles `not_before`, `duration`, and `duration_delta`
 * changes only. The `delay` kind (LATE_START) is intentionally NOT processed
 * here; it must be converted to a `not_before` floor by the outer wrapper
 * (`runForwardPass`) BEFORE this function is called.
 *
 * Why the split: a naive "add delay after the predecessor cascade" approach
 * over-counts dramatically when one event affects N serial activities on the
 * critical path — each successor inherits its predecessor's pushed cascade
 * AND adds its own delay on top, multiplying the impact by N. The backend TIA
 * doesn't have this problem because it anchors each LATE_START on the
 * pre-event CPM cascade (`pre_cpm.early_start[aid]`), then re-runs CPM. The
 * outer `runForwardPass` mimics this by computing anchors via a delay-free
 * pre-pass and converting each delay into an absolute floor.
 */
function runForwardPassInner(
  activities: SimActivity[],
  order: string[],
  actMap: Map<string, SimActivity>,
  depsBySucc: Map<string, SimDependency[]>,
  projectOrigin: Date,
  changesByActivity: Map<string, SimChange[]>,
  cc: CompiledCalendar
): { state: Map<string, ActState>; latestFinish: Date } {
  // Absolute "not-before" floors (from `not_before` kind and suspensions).
  const notBeforeMap = new Map<string, Date>();
  const state = new Map<string, ActState>();

  // Activities that are pinned to their actual dates (completed or in-progress
  // without a data_date override). The backend CPM short-circuits these and
  // ignores all predecessor / constraint logic — we do the same here so the
  // Critical Path Impact preview agrees with the forensic TIA engine. Without
  // this, completed activities get rescheduled from scratch and every
  // downstream row shows a bogus full-cascade delta.
  const pinnedIds = new Set<string>();

  for (const id of order) {
    const a = actMap.get(id);
    if (!a) continue;

    // ── Pin fully-completed activities to (actualStart → actualFinish). ──
    const actStart = parseDate(a.actualStart ?? null);
    const actFinish = parseDate(a.actualFinish ?? null);
    if (actStart && actFinish) {
      const es = snapToWorkingDay(actStart, cc);
      const ef = snapToWorkingDay(actFinish, cc);
      state.set(id, {
        start: es,
        finish: ef,
        duration: a.duration,
        lateStart: es,
        lateFinish: ef,
        totalFloat: 0,
      });
      pinnedIds.add(id);
      continue;
    }

    // ── Pin in-progress activities (actualStart only) to preserve the ES.
    //    Matches the backend's legacy pin-it behavior when Project.dataDate
    //    is not set. If dataDate is set, the backend does smarter
    //    progress-aware rescheduling — we don't replicate that here for the
    //    client preview, but we at least stop treating the activity like it
    //    hasn't started yet. ──
    if (actStart && !actFinish) {
      const es = snapToWorkingDay(actStart, cc);
      const ef = computeFinish(es, a.duration, cc);
      state.set(id, {
        start: es,
        finish: ef,
        duration: a.duration,
        lateStart: es,
        lateFinish: ef,
        totalFloat: 0,
      });
      pinnedIds.add(id);
      continue;
    }

    const rawStart = parseDate(a.plannedStart) ?? projectOrigin;
    const start = snapToWorkingDay(rawStart, cc);
    let duration = a.duration;

    const applicable = changesByActivity.get(id);
    if (applicable) {
      for (const c of applicable) {
        if (c.kind === "not_before") {
          // Absolute-date floor: the activity cannot start before `c.date`.
          // Used to model suspension windows / blocker activities where
          // the end of the window is a fixed calendar date, not an offset
          // from the activity's own baseline start. Also used by the outer
          // wrapper to encode LATE_START as `anchor + delay_days`.
          const raw = c.date ? parseDate(c.date) : null;
          if (raw) {
            const floor = snapToWorkingDay(raw, cc);
            const existing = notBeforeMap.get(id);
            if (!existing || floor > existing) notBeforeMap.set(id, floor);
          }
        } else if (c.kind === "duration") {
          duration = Math.max(0, c.value);
        } else if (c.kind === "duration_delta") {
          duration = Math.max(0, duration + c.value);
        }
        // `delay` kind is NOT processed here — see runForwardPass wrapper.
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

    // Pinned activities (completed or in-progress) ignore all predecessor
    // constraints — they already happened or are happening, and their
    // dates are facts, not planning candidates.
    if (pinnedIds.has(id)) continue;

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

    // Apply absolute not-before floor (suspensions / blocker dates / encoded
    // LATE_START anchor).
    const floor = notBeforeMap.get(id);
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

/**
 * Forward pass with correct LATE_START handling.
 *
 * If any `delay` (LATE_START) changes are present, runs a delay-free pre-pass
 * to compute each affected activity's CPM cascade anchor (mirroring the
 * backend's `pre_cpm.early_start[aid]` lookup), converts each delay into an
 * absolute `not_before` floor = `anchor + delay_days`, then runs the real
 * forward pass with the floors merged in.
 *
 * This is what makes `simulateWhatIfIterative` agree with the backend
 * forensic Net EOT down to the working day. The naive "delay stacks on top
 * of cascade" approach over-counted by ~N× when one event hit N serial
 * critical-path activities (a single 30d LATE_START on [A→B→C] would push
 * the project finish by 90d instead of 30d, because each successor added
 * 30d on top of its predecessor's already-pushed cascade).
 */
function runForwardPass(
  activities: SimActivity[],
  order: string[],
  actMap: Map<string, SimActivity>,
  depsBySucc: Map<string, SimDependency[]>,
  projectOrigin: Date,
  changesByActivity: Map<string, SimChange[]>,
  cc: CompiledCalendar
): { state: Map<string, ActState>; latestFinish: Date } {
  // Detect any `delay`-kind changes — only then do we need the pre-pass.
  let hasDelays = false;
  for (const arr of changesByActivity.values()) {
    for (const c of arr) {
      if (c.kind === "delay") {
        hasDelays = true;
        break;
      }
    }
    if (hasDelays) break;
  }

  if (!hasDelays) {
    return runForwardPassInner(
      activities,
      order,
      actMap,
      depsBySucc,
      projectOrigin,
      changesByActivity,
      cc
    );
  }

  // ── Pre-pass: compute anchors with delays excluded ──
  // Mirrors the backend TIA's `pre_cpm.early_start[aid]` — the CPM cascade
  // BEFORE the current event is applied. Non-delay changes (not_before /
  // duration_delta / duration) ARE included so a mixed event still anchors
  // its delays on the right cascade.
  const noDelayChanges = new Map<string, SimChange[]>();
  for (const [id, arr] of changesByActivity) {
    const filtered = arr.filter((c) => c.kind !== "delay");
    if (filtered.length > 0) noDelayChanges.set(id, filtered);
  }
  const anchor = runForwardPassInner(
    activities,
    order,
    actMap,
    depsBySucc,
    projectOrigin,
    noDelayChanges,
    cc
  );

  // Convert each delay into an absolute not_before floor and merge it with
  // the existing changesByActivity (preserving any non-delay changes).
  const augmented = new Map<string, SimChange[]>();
  for (const [id, arr] of changesByActivity) {
    const filtered = arr.filter((c) => c.kind !== "delay");
    if (filtered.length > 0) augmented.set(id, [...filtered]);
  }
  for (const [id, arr] of changesByActivity) {
    let totalDelay = 0;
    for (const c of arr) {
      if (c.kind === "delay") totalDelay += c.value;
    }
    if (totalDelay <= 0) continue;
    const anchorState = anchor.state.get(id);
    if (!anchorState) continue;
    const floor = addWorkingDays(anchorState.start, totalDelay, cc);
    const existing = augmented.get(id) ?? [];
    existing.push({
      activityId: id,
      kind: "not_before",
      value: 0,
      date: toISODate(floor),
    });
    augmented.set(id, existing);
  }

  return runForwardPassInner(
    activities,
    order,
    actMap,
    depsBySucc,
    projectOrigin,
    augmented,
    cc
  );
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
  // Run a baseline pass with an empty change set so we can measure
  // `deltaDays` against the dependency-propagated baseline finish rather
  // than raw plannedStart values. Any event-free project naturally has
  // a delta of zero.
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
          cc
        );

  const baselineFinish = baseline.latestFinish;

  // ── Backward pass (shared helper) ─────────────────────────────
  //
  // Seeds every activity's late finish with the given project finish, then
  // walks the order in reverse and pulls each late finish back to the
  // earliest late-start of its successors (accounting for dep type & lag).
  // Returns the set of critical activity ids (totalFloat <= 0).
  function runBackwardPass(
    target: Map<string, ActState>,
    projFinish: Date
  ): Set<string> {
    for (const [, s] of target) {
      s.lateFinish = projFinish;
      s.lateStart = computeLateStart(projFinish, s.duration, cc);
    }

    for (let i = order.length - 1; i >= 0; i--) {
      const id = order[i];
      const cur = target.get(id);
      if (!cur) continue;

      const succs = depsByPred.get(id) ?? [];
      let lateFinish = cur.lateFinish;
      for (const dep of succs) {
        const s = target.get(dep.successorId);
        if (!s) continue;
        const lag = dep.lagDays || 0;
        let candidate: Date;
        switch ((dep.type || "fs").toLowerCase()) {
          case "ss": {
            const lsFromSucc = addWorkingDays(s.lateStart, -lag, cc);
            candidate =
              cur.duration > 0
                ? addWorkingDays(lsFromSucc, cur.duration - 1, cc)
                : lsFromSucc;
            break;
          }
          case "ff": {
            candidate = addWorkingDays(s.lateFinish, -lag, cc);
            break;
          }
          case "sf": {
            const lsFromSucc = addWorkingDays(s.lateFinish, -lag, cc);
            candidate =
              cur.duration > 0
                ? addWorkingDays(lsFromSucc, cur.duration - 1, cc)
                : lsFromSucc;
            break;
          }
          case "fs":
          default: {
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

    const ids = new Set<string>();
    target.forEach((s, id) => {
      if (s.totalFloat <= 0) ids.add(id);
    });
    return ids;
  }

  // ── Compute critical paths for both baseline and scenario ──────
  //
  // Both use the simulator's own backward pass so the comparison is
  // apples-to-apples. Previously originalCriticalIds came from the
  // database's isCritical flag (set by the backend engine) which could
  // differ due to calendar/rounding/tie-breaking differences, producing
  // false "Critical Path Changed" indicators.
  const originalCriticalIds = runBackwardPass(baseline.state, baselineFinish);
  const criticalIds = runBackwardPass(state, latestFinish);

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
      // DISPLAY CONVENTION: earlyFinish = start + duration (exclusive end).
      // Internal CPM uses start + (duration - 1) (inclusive, see computeFinish).
      // The +1 offset is intentional so Gantt bars and date-range checks
      // (e.g. resource histograms, optioneering overlap) work correctly.
      // The backend API returns earlyFinish using the same exclusive convention.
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
  /**
   * ISO date (YYYY-MM-DD) when the delay actually occurred. Required for
   * multi-activity SUSPENSION / ADDED_ACTIVITY / DURATION_EXTENSION events
   * so we can compute the absolute "not before" floor that matches the
   * backend's synthetic blocker activity. Without it we fall back to a
   * delta-from-baseline push.
   */
  startDate?: string;
  affectedActivityIds?: string[];
}

/**
 * Convert a delay event into simulator changes, one per affected activity.
 *
 * The mapping mirrors the backend `_apply_delay_event` in
 * postgres_tia_service.py so the client-side preview matches the engine's
 * full TIA numbers:
 *
 * - DURATION_EXTENSION (1 affected activity)
 *     → `duration_delta`: the activity genuinely takes durationDays longer.
 * - DURATION_EXTENSION (>1 affected), SUSPENSION, ADDED_ACTIVITY
 *     → `not_before`: a single blocker event preventing work on all affected
 *       activities until `startDate + durationDays` (working days). This is
 *       the same effect as the backend inserting a synthetic predecessor
 *       activity with `plannedStart = startDate`, `duration = durationDays`
 *       and an FS link into each affected activity. Crucially, this is an
 *       ABSOLUTE date floor — not a delta from baseline — so mid-project
 *       delays that fall after the affected activity's baseline start still
 *       push its start correctly. Using a delta here was causing the
 *       "Critical Path Impact" preview to under-report by a large margin
 *       vs. the full TIA run.
 * - LATE_START
 *     → `delay`: push each activity's start by durationDays working days
 *       from its CPM cascade anchor — the start position the activity would
 *       have had with no LATE_START events applied. The simulator's
 *       `runForwardPass` runs a delay-free pre-pass to compute these anchors
 *       and converts each delay into an absolute `not_before` floor before
 *       running the real forward pass. This mirrors the backend TIA's
 *       LATE_START branch (`cal_cache.add_days(pre_cpm.early_start[aid],
 *       delay_days, cid)`) and crucially does NOT compound when one event
 *       affects N serial activities — each activity moves by exactly
 *       `durationDays`, not `N × durationDays`.
 *
 * Falls back to the old delta-from-baseline behaviour when `startDate` is
 * missing so older call sites keep working.
 */
export function delayEventToChanges(
  event: DelayEventLike,
  options: { calendar?: WorkCalendar } = {}
): SimChange[] {
  const ids = event.affectedActivityIds ?? [];
  if (ids.length === 0 || event.durationDays <= 0) return [];

  const type = (event.delayType || "duration_extension").toLowerCase();

  // Single-activity DURATION_EXTENSION: the activity genuinely takes longer.
  if (type === "duration_extension" && ids.length === 1) {
    return ids.map((activityId) => ({
      activityId,
      kind: "duration_delta" as const,
      value: event.durationDays,
    }));
  }

  // LATE_START: push by durationDays from the activity's current early start.
  if (type === "late_start") {
    return ids.map((activityId) => ({
      activityId,
      kind: "delay" as const,
      value: event.durationDays,
    }));
  }

  // Multi-activity DURATION_EXTENSION, SUSPENSION, ADDED_ACTIVITY:
  // Compute the absolute floor date = startDate + durationDays (working
  // days) and emit a `not_before` for each affected activity.
  if (event.startDate) {
    const cc = compileCalendar(options.calendar ?? DEFAULT_CALENDAR);
    const rawStart = parseDate(event.startDate);
    if (rawStart) {
      const snapped = snapToWorkingDay(rawStart, cc);
      const floor = addWorkingDays(snapped, event.durationDays, cc);
      const floorIso = toISODate(floor);
      return ids.map((activityId) => ({
        activityId,
        kind: "not_before" as const,
        value: 0,
        date: floorIso,
      }));
    }
  }

  // Fallback: no startDate → delta-from-baseline push (legacy behaviour).
  return ids.map((activityId) => ({
    activityId,
    kind: "delay" as const,
    value: event.durationDays,
  }));
}

/**
 * Merge multiple delay events into a single set of changes.
 * When two events target the same activity, the effects stack.
 */
export function delayEventsToChanges(
  events: DelayEventLike[],
  options: { calendar?: WorkCalendar } = {}
): SimChange[] {
  const result: SimChange[] = [];
  for (const ev of events) {
    result.push(...delayEventToChanges(ev, options));
  }
  return result;
}

// ── Iterative multi-event simulation ──────────────────────────────

export interface IterativeEventImpact {
  eventId: string;
  eventName: string;
  delayType: string;
  /** Working days this event added to the project finish. */
  impactDays: number;
  /** Project finish before this event was applied. */
  finishBefore: string;
  /** Project finish after this event was applied. */
  finishAfter: string;
}

export interface IterativeSimResult extends SimResult {
  /** Per-event chronological impact, mirroring the backend TIA waterfall. */
  perEventImpacts: IterativeEventImpact[];
}

/**
 * Run a chronological, iterative TIA-style simulation.
 *
 * Each delay event is applied against the schedule produced by the PREVIOUS
 * event (SCL Protocol iterative methodology). This mirrors the backend
 * `run_tia_postgres` algorithm so the client-side preview agrees with the
 * forensic Net EOT number — stacking every event into a single CPM pass
 * (as the legacy preview did) could over- or under-count the slip when
 * multiple events touch parallel paths or carry absolute `not_before`
 * floors, which is why the previous preview diverged from the backend.
 */
export function simulateWhatIfIterative(
  activities: SimActivity[],
  dependencies: SimDependency[],
  events: DelayEventLike[],
  options: SimOptions = {}
): IterativeSimResult {
  const cc = compileCalendar(options.calendar ?? DEFAULT_CALENDAR);

  // Establish the true baseline finish via a no-op CPM pass. All per-event
  // impact measurements are relative to consecutive CPM runs, so we need a
  // clean starting point that already has the dependency cascade applied.
  const baseline = simulateWhatIf(activities, dependencies, [], options);
  const baselineFinish = baseline.projectFinish;
  const originalCriticalIds = baseline.criticalIds;

  if (events.length === 0) {
    return {
      ...baseline,
      perEventImpacts: [],
      originalCriticalIds,
    };
  }

  // Feed the post-baseline activities into the first iteration so that
  // predecessor cascades are already resolved before any event is applied.
  let currentActivities = baseline.activities;
  let currentFinish = baselineFinish;
  let lastResult: SimResult = baseline;
  const perEventImpacts: IterativeEventImpact[] = [];

  // Sort events chronologically (matches backend TIA ordering).
  const ordered = [...events].sort((a, b) => {
    const aKey = a.startDate ?? "";
    const bKey = b.startDate ?? "";
    return aKey.localeCompare(bKey);
  });

  for (const ev of ordered) {
    const changes = delayEventToChanges(ev, options);
    if (changes.length === 0) {
      perEventImpacts.push({
        eventId: ev.id,
        eventName: ev.name,
        delayType: ev.delayType,
        impactDays: 0,
        finishBefore: currentFinish,
        finishAfter: currentFinish,
      });
      continue;
    }

    const scenario = simulateWhatIf(
      currentActivities,
      dependencies,
      changes,
      options
    );

    const finishBefore = currentFinish;
    const finishAfter = scenario.projectFinish;

    // Measure the per-event impact in working days (matches backend TIA).
    let impactDays = 0;
    if (finishBefore && finishAfter) {
      const a = parseDate(finishBefore);
      const b = parseDate(finishAfter);
      if (a && b) {
        if (b > a) impactDays = workingDaysBetween(a, b, cc);
        else if (b < a) impactDays = -workingDaysBetween(b, a, cc);
      }
    }

    perEventImpacts.push({
      eventId: ev.id,
      eventName: ev.name,
      delayType: ev.delayType,
      impactDays,
      finishBefore,
      finishAfter,
    });

    // The scenario becomes the input for the next event — this is what
    // makes the simulation iterative. `plannedStart` on the output already
    // reflects the shifted dates, so the next event sees the current
    // (post-previous-event) schedule.
    currentActivities = scenario.activities;
    currentFinish = finishAfter;
    lastResult = scenario;
  }

  // Total delta in working days from baseline → final scenario finish.
  const bf = parseDate(baselineFinish);
  const lf = parseDate(currentFinish);
  let totalDelta = 0;
  if (bf && lf) {
    totalDelta = Math.max(0, workingDaysBetween(bf, lf, cc));
  }

  return {
    activities: lastResult.activities,
    projectFinish: currentFinish,
    deltaDays: totalDelta,
    criticalIds: lastResult.criticalIds,
    originalCriticalIds,
    impactedCount: lastResult.impactedCount,
    perEventImpacts,
  };
}

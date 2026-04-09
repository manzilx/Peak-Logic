/**
 * Frontend CPM what-if simulator.
 *
 * Takes a set of activities + dependencies and a single change (delay or
 * duration override) and propagates the impact through the network using a
 * forward pass. Returns a new activity set with updated dates and a freshly
 * computed critical path.
 *
 * This is a pragmatic in-browser approximation — it assumes a 7-day calendar
 * (no weekends/holidays) so results are indicative, not calendar-exact. For
 * forensic analysis use the backend TIA engine.
 */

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
  kind: "delay" | "duration";
  /** For "delay": days to push the activity's start. For "duration": new total duration in days. */
  value: number;
}

export interface SimResult {
  /** New activity list with updated plannedStart/duration/isCritical */
  activities: SimActivity[];
  /** ISO date of new project finish (latest early finish) */
  projectFinish: string;
  /** Days added vs. original project finish */
  deltaDays: number;
  /** Activity ids on the new critical path */
  criticalIds: Set<string>;
  /** Original critical ids (for diff) */
  originalCriticalIds: Set<string>;
  /** Number of activities whose dates moved */
  impactedCount: number;
}

// ── Helpers ────────────────────────────────────────────────────────

const MS_PER_DAY = 86400000;

function parseDate(s: string | null): Date | null {
  if (!s) return null;
  // Handle "2025-07-01" or full ISO strings
  const d = new Date(s.length === 10 ? s + "T00:00:00" : s);
  return isNaN(d.getTime()) ? null : d;
}

function toISODate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function addDays(d: Date, n: number): Date {
  const r = new Date(d);
  r.setDate(r.getDate() + n);
  return r;
}

function diffDays(a: Date, b: Date): number {
  return Math.round((b.getTime() - a.getTime()) / MS_PER_DAY);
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

// ── Forward pass ──────────────────────────────────────────────────

interface ActState {
  start: Date;
  finish: Date;
  duration: number;
  /** longest predecessor path in days, used to find critical chain */
  longest: number;
  /** predecessor on longest path */
  critPred: string | null;
}

export function simulateWhatIf(
  activities: SimActivity[],
  dependencies: SimDependency[],
  change: SimChange
): SimResult {
  // Build lookup maps
  const actMap = new Map(activities.map((a) => [a.id, a]));
  const depsBySucc = new Map<string, SimDependency[]>();
  dependencies.forEach((d) => {
    if (!depsBySucc.has(d.successorId)) depsBySucc.set(d.successorId, []);
    depsBySucc.get(d.successorId)!.push(d);
  });

  // Determine project origin: earliest plannedStart
  const dates = activities
    .map((a) => parseDate(a.plannedStart))
    .filter((d): d is Date => d !== null);
  if (dates.length === 0) {
    return {
      activities,
      projectFinish: "",
      deltaDays: 0,
      criticalIds: new Set(activities.filter((a) => a.isCritical).map((a) => a.id)),
      originalCriticalIds: new Set(activities.filter((a) => a.isCritical).map((a) => a.id)),
      impactedCount: 0,
    };
  }
  const projectOrigin = new Date(
    Math.min(...dates.map((d) => d.getTime()))
  );

  // Original project finish (for delta calc)
  const origProjectFinish = new Date(
    Math.max(
      ...activities.map((a) => {
        const s = parseDate(a.plannedStart);
        if (!s) return 0;
        return addDays(s, Math.max(a.duration, 0)).getTime();
      })
    )
  );

  const order = topoSort(activities, dependencies);

  // Initialize state from original plannedStart, then apply the user change
  const state = new Map<string, ActState>();
  for (const id of order) {
    const a = actMap.get(id);
    if (!a) continue;
    const origStart = parseDate(a.plannedStart) ?? projectOrigin;
    let duration = a.duration;
    let start = origStart;

    // Apply user-requested change to the target activity only
    if (id === change.activityId) {
      if (change.kind === "delay") {
        start = addDays(origStart, change.value);
      } else {
        duration = Math.max(0, change.value);
      }
    }

    state.set(id, {
      start,
      finish: addDays(start, Math.max(duration, 0)),
      duration,
      longest: 0,
      critPred: null,
    });
  }

  // Forward pass: for each activity, push start forward based on predecessors
  for (const id of order) {
    const cur = state.get(id);
    const a = actMap.get(id);
    if (!cur || !a) continue;

    const preds = depsBySucc.get(id) ?? [];
    let bestStart = cur.start;
    let bestPath = 0;
    let critPred: string | null = null;

    for (const dep of preds) {
      const p = state.get(dep.predecessorId);
      if (!p) continue;
      let requiredStart: Date;
      const lag = dep.lagDays || 0;
      switch ((dep.type || "fs").toLowerCase()) {
        case "ss":
          requiredStart = addDays(p.start, lag);
          break;
        case "ff":
          // finish-to-finish: our finish >= pred.finish + lag
          // => start >= pred.finish + lag - our duration
          requiredStart = addDays(p.finish, lag - cur.duration);
          break;
        case "sf":
          // start-to-finish: our finish >= pred.start + lag
          requiredStart = addDays(p.start, lag - cur.duration);
          break;
        case "fs":
        default:
          requiredStart = addDays(p.finish, lag);
      }
      if (requiredStart > bestStart) {
        bestStart = requiredStart;
      }
      // Track longest path (for critical detection)
      const pathLen = p.longest + p.duration;
      if (pathLen > bestPath) {
        bestPath = pathLen;
        critPred = dep.predecessorId;
      }
    }

    // Don't move the user-targeted activity start backwards from the applied change
    if (id === change.activityId && change.kind === "delay") {
      const applied = addDays(parseDate(a.plannedStart) ?? projectOrigin, change.value);
      if (bestStart < applied) bestStart = applied;
    }

    cur.start = bestStart;
    cur.finish = addDays(bestStart, Math.max(cur.duration, 0));
    cur.longest = bestPath;
    cur.critPred = critPred;
  }

  // Find project finish (latest finish)
  let finishNode: string | null = null;
  let latestFinish = new Date(0);
  for (const [id, s] of state) {
    if (s.finish > latestFinish) {
      latestFinish = s.finish;
      finishNode = id;
    }
  }

  // Walk back along critPred chain to find critical path
  const criticalIds = new Set<string>();
  let node: string | null = finishNode;
  while (node) {
    criticalIds.add(node);
    const s = state.get(node);
    node = s?.critPred ?? null;
  }

  // Also mark any activity whose finish equals project finish as critical root
  state.forEach((s, id) => {
    if (diffDays(s.finish, latestFinish) === 0) {
      // Only mark as critical if on the longest path by predecessor chain
      // (already handled by walkback above)
      void id;
    }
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
      earlyFinish: toISODate(s.finish),
      duration: newDur,
      isCritical: criticalIds.has(a.id),
    };
  });

  const deltaDays = Math.max(0, diffDays(origProjectFinish, latestFinish));

  return {
    activities: newActivities,
    projectFinish: toISODate(latestFinish),
    deltaDays,
    criticalIds,
    originalCriticalIds,
    impactedCount,
  };
}

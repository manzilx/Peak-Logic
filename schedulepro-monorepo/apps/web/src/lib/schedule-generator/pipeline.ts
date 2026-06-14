import type {
  ActivitiesStageResponse,
  DependenciesStageResponse,
  GenActivity,
  GenDependency,
  GenWbsNode,
  RefineOp,
  WbsStageRequest,
  WbsStageResponse,
} from "./stage-schemas";

/**
 * Client-side orchestrator for the staged schedule generator.
 *
 * Drives the four stages against the API routes, with:
 *   - limited concurrency on the per-package activity calls (3 at a
 *     time — fast without tripping rate limits),
 *   - per-stage progress callbacks for the studio's progress strip,
 *   - deterministic LOCAL validation + repair between stages, so a
 *     slightly-off model response never produces a broken schedule:
 *       · duplicate activity codes  → suffixed
 *       · dangling dependency refs  → dropped (logged)
 *       · circular dependencies     → back-edges removed (DFS)
 *       · orphan activities         → auto-chained into their package
 *
 * The result is ALWAYS a structurally-valid network, whatever the
 * model returned. Quality (durations, logic sense) is the model's
 * job; structure is ours.
 */

export interface GeneratedSchedule {
  wbs: GenWbsNode[];
  activities: GenActivity[];
  dependencies: GenDependency[];
}

export interface RepairLogEntry {
  kind:
    | "duplicate_code"
    | "dangling_dependency"
    | "cycle_broken"
    | "orphan_linked"
    | "self_dependency";
  detail: string;
}

export type PipelineStage =
  | "wbs"
  | "activities"
  | "dependencies"
  | "validate"
  | "done";

export interface PipelineProgress {
  stage: PipelineStage;
  /** For the activities stage: packages completed / total. */
  completed?: number;
  total?: number;
  message: string;
}

export interface PipelineResult {
  schedule: GeneratedSchedule;
  repairs: RepairLogEntry[];
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const payload = (await res.json().catch(() => null)) as {
      error?: string;
    } | null;
    throw new Error(payload?.error ?? `${url} failed with ${res.status}`);
  }
  return (await res.json()) as T;
}

/** Run async tasks with bounded concurrency, preserving order. */
async function mapWithConcurrency<TIn, TOut>(
  items: TIn[],
  limit: number,
  fn: (item: TIn, index: number) => Promise<TOut>
): Promise<TOut[]> {
  const results: TOut[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index], index);
    }
  }
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    () => worker()
  );
  await Promise.all(workers);
  return results;
}

export async function runGenerationPipeline(
  config: WbsStageRequest,
  onProgress: (p: PipelineProgress) => void,
  signal?: AbortSignal
): Promise<PipelineResult> {
  const throwIfAborted = () => {
    if (signal?.aborted) throw new DOMException("aborted", "AbortError");
  };

  // ── Stage 1: WBS + plan ──
  onProgress({ stage: "wbs", message: "Designing WBS structure…" });
  const wbsStage = await postJson<WbsStageResponse>(
    "/api/generate-schedule/wbs",
    config
  );
  throwIfAborted();

  const packagePlans = wbsStage.packagePlans;
  const otherPackages = packagePlans.map((p) => ({
    wbsCode: p.wbsCode,
    name: p.packageName,
  }));

  // ── Stage 2: activities per package (concurrency 3) ──
  let completed = 0;
  onProgress({
    stage: "activities",
    completed: 0,
    total: packagePlans.length,
    message: `Generating activities for ${packagePlans.length} packages…`,
  });
  const perPackage = await mapWithConcurrency(packagePlans, 3, async (plan) => {
    throwIfAborted();
    const out = await postJson<ActivitiesStageResponse>(
      "/api/generate-schedule/activities",
      {
        projectType: config.projectType,
        projectName: config.projectName,
        durationMonths: config.durationMonths,
        plan,
        otherPackages: otherPackages.filter((p) => p.wbsCode !== plan.wbsCode),
        notes: config.notes,
      }
    );
    completed += 1;
    onProgress({
      stage: "activities",
      completed,
      total: packagePlans.length,
      message: `Generated ${plan.packageName} (${completed}/${packagePlans.length})`,
    });
    return out;
  });
  throwIfAborted();

  const allActivities: GenActivity[] = [
    ...wbsStage.milestones,
    ...perPackage.flatMap((p) => p.activities),
  ];
  const internalDeps: GenDependency[] = perPackage.flatMap(
    (p) => p.internalDependencies
  );

  // ── Stage 3: cross-package dependencies ──
  onProgress({
    stage: "dependencies",
    message: "Linking packages + milestones…",
  });
  const depStage = await postJson<DependenciesStageResponse>(
    "/api/generate-schedule/dependencies",
    {
      projectType: config.projectType,
      durationMonths: config.durationMonths,
      activities: allActivities.map((a) => ({
        code: a.code,
        name: a.name,
        wbsCode: a.wbsCode,
        activityType: a.activityType,
      })),
      notes: config.notes,
    }
  );
  throwIfAborted();

  // ── Stage 4: validate + repair (local, deterministic) ──
  onProgress({ stage: "validate", message: "Validating + repairing network…" });
  const { schedule, repairs } = validateAndRepair({
    wbs: wbsStage.wbs,
    activities: allActivities,
    dependencies: [...internalDeps, ...depStage.dependencies],
  });

  onProgress({
    stage: "done",
    message: `Schedule ready: ${schedule.activities.length} activities, ${schedule.dependencies.length} links${repairs.length > 0 ? ` (${repairs.length} auto-repairs)` : ""}`,
  });

  return { schedule, repairs };
}

// ── Validation + repair ────────────────────────────────────

export function validateAndRepair(
  input: GeneratedSchedule
): { schedule: GeneratedSchedule; repairs: RepairLogEntry[] } {
  const repairs: RepairLogEntry[] = [];

  // 1. Ensure every activity's wbsCode exists in the WBS — add
  //    missing nodes rather than dropping activities.
  const wbs = [...input.wbs];
  const wbsCodes = new Set(wbs.map((w) => w.code));
  for (const a of input.activities) {
    if (!wbsCodes.has(a.wbsCode)) {
      wbs.push({ code: a.wbsCode, name: a.wbsCode, parentCode: null });
      wbsCodes.add(a.wbsCode);
    }
  }

  // 2. Dedupe activity codes (model occasionally repeats one). The
  //    renamed code must not collide with another original code or one
  //    already emitted — otherwise a rename can recreate a duplicate
  //    (e.g. ["A","A","A-2"] would naively produce two "A-2"), which
  //    silently corrupts every dependency that targets that code.
  const originalCodes = new Set(input.activities.map((a) => a.code));
  const usedCodes = new Set<string>();
  const seen = new Map<string, number>();
  const activities: GenActivity[] = input.activities.map((a) => {
    const count = seen.get(a.code) ?? 0;
    seen.set(a.code, count + 1);
    if (count === 0) {
      usedCodes.add(a.code);
      return a;
    }
    let suffix = count + 1;
    let newCode = `${a.code}-${suffix}`;
    while (originalCodes.has(newCode) || usedCodes.has(newCode)) {
      suffix += 1;
      newCode = `${a.code}-${suffix}`;
    }
    usedCodes.add(newCode);
    repairs.push({
      kind: "duplicate_code",
      detail: `${a.code} duplicated — renamed to ${newCode}`,
    });
    return { ...a, code: newCode };
  });
  const codes = new Set(activities.map((a) => a.code));

  // 3. Drop dependencies that reference unknown codes or self-loop,
  //    and dedupe identical pairs.
  const pairSeen = new Set<string>();
  let dependencies: GenDependency[] = [];
  for (const d of input.dependencies) {
    if (!codes.has(d.predecessorCode) || !codes.has(d.successorCode)) {
      repairs.push({
        kind: "dangling_dependency",
        detail: `${d.predecessorCode} → ${d.successorCode} references a missing activity`,
      });
      continue;
    }
    if (d.predecessorCode === d.successorCode) {
      repairs.push({
        kind: "self_dependency",
        detail: `${d.predecessorCode} linked to itself`,
      });
      continue;
    }
    const key = `${d.predecessorCode}|${d.successorCode}`;
    if (pairSeen.has(key)) continue;
    pairSeen.add(key);
    dependencies.push(d);
  }

  // 4. Break cycles: iterative DFS; when we close a loop back onto
  //    the active stack, drop that edge. Repeats until acyclic.
  dependencies = breakCycles(activities, dependencies, repairs);

  // 5. Orphans: an activity with neither predecessors nor successors
  //    gets chained after its package neighbour (by code order) so
  //    nothing floats free. Milestones are exempt from the
  //    no-predecessor check (start milestones legitimately have none).
  const hasPred = new Set(dependencies.map((d) => d.successorCode));
  const hasSucc = new Set(dependencies.map((d) => d.predecessorCode));
  const byPackage = new Map<string, GenActivity[]>();
  for (const a of activities) {
    const list = byPackage.get(a.wbsCode) ?? [];
    list.push(a);
    byPackage.set(a.wbsCode, list);
  }
  for (const list of byPackage.values()) {
    list.sort((x, y) => x.code.localeCompare(y.code));
  }
  for (const a of activities) {
    const orphan = !hasPred.has(a.code) && !hasSucc.has(a.code);
    if (!orphan) continue;
    const peers = byPackage.get(a.wbsCode) ?? [];
    const idx = peers.findIndex((p) => p.code === a.code);
    const prev = idx > 0 ? peers[idx - 1] : null;
    const next = idx >= 0 && idx < peers.length - 1 ? peers[idx + 1] : null;
    if (prev) {
      dependencies.push({
        predecessorCode: prev.code,
        successorCode: a.code,
        depType: "FS",
        lag: 0,
      });
      repairs.push({
        kind: "orphan_linked",
        detail: `${a.code} had no links — chained after ${prev.code}`,
      });
    } else if (next) {
      dependencies.push({
        predecessorCode: a.code,
        successorCode: next.code,
        depType: "FS",
        lag: 0,
      });
      repairs.push({
        kind: "orphan_linked",
        detail: `${a.code} had no links — chained before ${next.code}`,
      });
    }
    // A package with a single activity and no links stays an orphan —
    // surfaced by the DCMA check rather than silently mis-linked.
  }

  return { schedule: { wbs, activities, dependencies }, repairs };
}

/**
 * Remove back-edges until the dependency graph is acyclic. DFS with
 * an explicit stack; any edge that points back into the current
 * path is a back-edge and gets dropped. Bounded at 50 passes (a
 * sane network needs 1).
 */
function breakCycles(
  activities: GenActivity[],
  dependencies: GenDependency[],
  repairs: RepairLogEntry[]
): GenDependency[] {
  let deps = dependencies;
  for (let pass = 0; pass < 50; pass += 1) {
    const adj = new Map<string, GenDependency[]>();
    for (const a of activities) adj.set(a.code, []);
    for (const d of deps) adj.get(d.predecessorCode)?.push(d);

    const WHITE = 0,
      GREY = 1,
      BLACK = 2;
    const colour = new Map<string, number>();
    for (const a of activities) colour.set(a.code, WHITE);

    let backEdge: GenDependency | null = null;

    const visit = (start: string) => {
      const stack: { code: string; edgeIndex: number }[] = [
        { code: start, edgeIndex: 0 },
      ];
      colour.set(start, GREY);
      while (stack.length > 0 && !backEdge) {
        const frame = stack[stack.length - 1];
        const edges = adj.get(frame.code) ?? [];
        if (frame.edgeIndex >= edges.length) {
          colour.set(frame.code, BLACK);
          stack.pop();
          continue;
        }
        const edge = edges[frame.edgeIndex];
        frame.edgeIndex += 1;
        const c = colour.get(edge.successorCode);
        if (c === GREY) {
          backEdge = edge;
        } else if (c === WHITE) {
          colour.set(edge.successorCode, GREY);
          stack.push({ code: edge.successorCode, edgeIndex: 0 });
        }
      }
    };

    for (const a of activities) {
      if (colour.get(a.code) === WHITE) visit(a.code);
      if (backEdge) break;
    }

    if (!backEdge) return deps;
    const dropped: GenDependency = backEdge;
    repairs.push({
      kind: "cycle_broken",
      detail: `removed ${dropped.predecessorCode} → ${dropped.successorCode} to break a circular dependency`,
    });
    deps = deps.filter((d) => d !== dropped);
  }
  return deps;
}

// ── Refine ops application ─────────────────────────────────

export interface ApplyOpsResult {
  schedule: GeneratedSchedule;
  applied: number;
  skipped: string[];
}

/**
 * Apply refinement patch ops to a schedule, defensively: ops that
 * reference missing codes are skipped (reported), not fatal. The
 * result is re-validated by the caller before display.
 */
export function applyRefineOps(
  schedule: GeneratedSchedule,
  ops: RefineOp[]
): ApplyOpsResult {
  const wbs = [...schedule.wbs];
  let activities = [...schedule.activities];
  let dependencies = [...schedule.dependencies];
  const skipped: string[] = [];
  let applied = 0;

  for (const op of ops) {
    switch (op.op) {
      case "add_wbs": {
        if (!wbs.some((w) => w.code === op.wbs.code)) {
          wbs.push(op.wbs);
          applied += 1;
        }
        break;
      }
      case "add_activity": {
        if (activities.some((a) => a.code === op.activity.code)) {
          skipped.push(`add_activity ${op.activity.code}: code already exists`);
          break;
        }
        activities.push(op.activity);
        applied += 1;
        break;
      }
      case "update_activity": {
        const idx = activities.findIndex((a) => a.code === op.code);
        if (idx === -1) {
          skipped.push(`update_activity ${op.code}: not found`);
          break;
        }
        activities[idx] = { ...activities[idx], ...op.patch };
        applied += 1;
        break;
      }
      case "delete_activity": {
        const before = activities.length;
        activities = activities.filter((a) => a.code !== op.code);
        if (activities.length === before) {
          skipped.push(`delete_activity ${op.code}: not found`);
          break;
        }
        dependencies = dependencies.filter(
          (d) => d.predecessorCode !== op.code && d.successorCode !== op.code
        );
        applied += 1;
        break;
      }
      case "add_dependency": {
        const d = op.dependency;
        const exists = dependencies.some(
          (x) =>
            x.predecessorCode === d.predecessorCode &&
            x.successorCode === d.successorCode
        );
        if (exists) break;
        dependencies.push(d);
        applied += 1;
        break;
      }
      case "delete_dependency": {
        const before = dependencies.length;
        dependencies = dependencies.filter(
          (d) =>
            !(
              d.predecessorCode === op.predecessorCode &&
              d.successorCode === op.successorCode
            )
        );
        if (dependencies.length === before) {
          skipped.push(
            `delete_dependency ${op.predecessorCode}→${op.successorCode}: not found`
          );
          break;
        }
        applied += 1;
        break;
      }
    }
  }

  return { schedule: { wbs, activities, dependencies }, applied, skipped };
}

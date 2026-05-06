/**
 * Test fixtures for schedule-quality.
 *
 * `healthyNetwork()` produces a small, well-linked schedule that should
 * grade A. `prelinkageNetwork()` mimics the real-world hydro_power XER the
 * user pasted: 205 activities, 1 critical, max float ~750d. Use these as
 * the canonical inputs for unit + integration tests.
 */

import type { ActivityInput, DependencyInput } from "../types";

interface NetworkSpec {
  activities: ActivityInput[];
  dependencies: DependencyInput[];
}

/**
 * Healthy 20-activity network: 5 critical-path activities, 15 parallel
 * non-critical with 30-100d float, ~1.6 links per activity, no open ends,
 * no hard constraints. Should grade A (90+).
 */
export function healthyNetwork(): NetworkSpec {
  const activities: ActivityInput[] = [];
  const dependencies: DependencyInput[] = [];

  // Critical path spine: start → A → B → C → D → E → finish (5 critical work activities)
  activities.push(act("ms-start", "Project Start", 0, 0, true, "milestone"));
  activities.push(act("c-A", "Engineering Critical", 20, 0, true));
  activities.push(act("c-B", "Foundation Critical", 30, 0, true));
  activities.push(act("c-C", "Erection Critical", 40, 0, true));
  activities.push(act("c-D", "Mech Completion Critical", 20, 0, true));
  activities.push(act("c-E", "Commissioning Critical", 15, 0, true));
  activities.push(act("ms-finish", "Project Finish", 0, 0, true, "milestone"));

  dependencies.push(dep("ms-start", "c-A"));
  dependencies.push(dep("c-A", "c-B"));
  dependencies.push(dep("c-B", "c-C"));
  dependencies.push(dep("c-C", "c-D"));
  dependencies.push(dep("c-D", "c-E"));
  dependencies.push(dep("c-E", "ms-finish"));

  // 15 parallel non-critical activities with healthy float (30-100d).
  // Each is fully linked: predecessor from c-A, successor to c-D.
  // That gives 15 + 15 = 30 extra links → density rises to ~1.7.
  const floats = [30, 40, 50, 60, 80, 100, 30, 40, 50, 60, 80, 100, 35, 45, 55];
  for (let i = 0; i < 15; i += 1) {
    const id = `nc${i}`;
    activities.push(act(id, `Parallel Work ${i}`, 5, floats[i], false));
    dependencies.push(dep("c-A", id));
    dependencies.push(dep(id, "c-D"));
  }

  return { activities, dependencies };
}

/**
 * Pre-linkage simulation. 50 activities, only project-finish milestone
 * connected (1 critical), majority floating freely with 200-750d float,
 * many open ends. Should grade F.
 *
 * Mirrors the user's hydro_power_project_epc_pre_linkage.xer signature:
 *  - 1 critical activity (the finish milestone)
 *  - large band of activities with high float
 *  - max float ~750d
 *  - many activities with no successors
 */
export function prelinkageNetwork(): NetworkSpec {
  const activities: ActivityInput[] = [];
  const dependencies: DependencyInput[] = [];

  activities.push(act("ms-start", "Project Start", 0, 0, false, "milestone"));
  activities.push(act("ms-finish", "Project Finish", 0, 0, true, "milestone"));

  // 48 disconnected activities with various float levels
  const floats = [50, 100, 150, 200, 250, 300, 400, 500, 600, 700, 750];
  for (let i = 0; i < 48; i += 1) {
    const totalFloat = floats[i % floats.length];
    activities.push(act(`a${i}`, `Activity ${i}`, 10, totalFloat, false));
  }

  // Only one link — project start → finish. Nothing else linked.
  dependencies.push(dep("ms-start", "ms-finish"));

  return { activities, dependencies };
}

/**
 * Network with negative float — used to test the `negative_float` rule.
 */
export function negativeFloatNetwork(): NetworkSpec {
  const activities: ActivityInput[] = [
    act("ms-start", "Start", 0, 0, false, "milestone"),
    act("a1", "Task", 10, -5, true),
    act("a2", "Task 2", 5, -10, true),
    act("a3", "Task 3", 5, -3, true),
    act("a4", "Task 4", 5, -2, true),
    act("a5", "Task 5", 5, -1, true),
    act("a6", "Task 6", 5, -1, true),
    act("ms-end", "Finish", 0, 0, true, "milestone"),
  ];
  const dependencies: DependencyInput[] = [
    dep("ms-start", "a1"),
    dep("a1", "a2"),
    dep("a2", "a3"),
    dep("a3", "a4"),
    dep("a4", "a5"),
    dep("a5", "a6"),
    dep("a6", "ms-end"),
  ];
  return { activities, dependencies };
}

// ── helpers ───────────────────────────────────────────────────────

function act(
  id: string,
  name: string,
  duration: number,
  totalFloat: number,
  isCritical: boolean,
  type: ActivityInput["activityType"] = "task"
): ActivityInput {
  return {
    id,
    code: id.toUpperCase(),
    name,
    duration,
    totalFloat,
    isCritical,
    status: "not_started",
    activityType: type,
  };
}

function dep(predecessorId: string, successorId: string): DependencyInput {
  return { predecessorId, successorId };
}

/**
 * Network layout algorithm: topological sort → rank assignment → vertical stacking.
 * Produces x,y positions for activity shapes in a left-to-right precedence diagram.
 */

interface LayoutActivity {
  code: string;
  wbsCode: string;
  activityType: "task" | "milestone";
}

interface LayoutDependency {
  predecessorCode: string;
  successorCode: string;
}

interface PositionedShape {
  code: string;
  x: number;
  y: number;
}

interface WbsGroupBounds {
  code: string;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

const COLUMN_WIDTH = 280;
const ROW_HEIGHT = 100;
const GROUP_PADDING = 40;
const GROUP_HEADER = 32;
const ACTIVITY_W = 220;
const ACTIVITY_H = 72;

export interface LayoutResult {
  activities: PositionedShape[];
  groups: WbsGroupBounds[];
}

export function computeNetworkLayout(
  activities: LayoutActivity[],
  dependencies: LayoutDependency[],
  wbsMap: Record<string, string> // code → name
): LayoutResult {
  const codes = new Set(activities.map((a) => a.code));

  // Build adjacency (successor) and in-degree maps
  const successors = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const a of activities) {
    successors.set(a.code, []);
    inDegree.set(a.code, 0);
  }

  for (const d of dependencies) {
    if (!codes.has(d.predecessorCode) || !codes.has(d.successorCode)) continue;
    successors.get(d.predecessorCode)!.push(d.successorCode);
    inDegree.set(
      d.successorCode,
      (inDegree.get(d.successorCode) ?? 0) + 1
    );
  }

  // Topological sort (Kahn's algorithm) → assign ranks
  const rank = new Map<string, number>();
  const queue: string[] = [];

  for (const [code, deg] of inDegree) {
    if (deg === 0) queue.push(code);
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    const currentRank = rank.get(current) ?? 0;

    for (const succ of successors.get(current) ?? []) {
      const newRank = currentRank + 1;
      rank.set(succ, Math.max(rank.get(succ) ?? 0, newRank));
      inDegree.set(succ, (inDegree.get(succ) ?? 0) - 1);
      if (inDegree.get(succ) === 0) queue.push(succ);
    }

    if (!rank.has(current)) rank.set(current, 0);
  }

  // Assign rank 0 to any orphans
  for (const a of activities) {
    if (!rank.has(a.code)) rank.set(a.code, 0);
  }

  // Group activities by WBS code, then sort by rank within each group
  const wbsGroups = new Map<string, LayoutActivity[]>();
  for (const a of activities) {
    const key = a.wbsCode || "__ungrouped";
    if (!wbsGroups.has(key)) wbsGroups.set(key, []);
    wbsGroups.get(key)!.push(a);
  }

  // Sort groups by the minimum rank of their activities
  const sortedGroupKeys = [...wbsGroups.keys()].sort((a, b) => {
    const minA = Math.min(
      ...(wbsGroups.get(a)?.map((act) => rank.get(act.code) ?? 0) ?? [0])
    );
    const minB = Math.min(
      ...(wbsGroups.get(b)?.map((act) => rank.get(act.code) ?? 0) ?? [0])
    );
    return minA - minB;
  });

  // Position activities: x = rank * COLUMN_WIDTH, y stacked per group
  const positioned: PositionedShape[] = [];
  const groups: WbsGroupBounds[] = [];
  let currentGroupY = 0;

  for (const groupKey of sortedGroupKeys) {
    const groupActivities = wbsGroups.get(groupKey) ?? [];
    groupActivities.sort(
      (a, b) => (rank.get(a.code) ?? 0) - (rank.get(b.code) ?? 0)
    );

    const groupStartY = currentGroupY;
    let maxRank = 0;

    for (let i = 0; i < groupActivities.length; i++) {
      const act = groupActivities[i];
      const r = rank.get(act.code) ?? 0;
      maxRank = Math.max(maxRank, r);

      positioned.push({
        code: act.code,
        x: GROUP_PADDING + r * COLUMN_WIDTH,
        y: groupStartY + GROUP_HEADER + GROUP_PADDING + i * ROW_HEIGHT,
      });
    }

    if (groupKey !== "__ungrouped") {
      groups.push({
        code: groupKey,
        name: wbsMap[groupKey] ?? groupKey,
        x: 0,
        y: groupStartY,
        w:
          GROUP_PADDING * 2 +
          ACTIVITY_W +
          maxRank * COLUMN_WIDTH,
        h:
          GROUP_HEADER +
          GROUP_PADDING * 2 +
          groupActivities.length * ROW_HEIGHT,
      });
    }

    currentGroupY =
      groupStartY +
      GROUP_HEADER +
      GROUP_PADDING * 2 +
      groupActivities.length * ROW_HEIGHT +
      20; // gap between groups
  }

  return { activities: positioned, groups };
}

/**
 * Pure dependency-graph mutation guards shared by the node inspector,
 * the graph's drag-to-link handler, and edge editing in both studios.
 *
 * Unlike the generator pipeline's validateAndRepair (which silently
 * BREAKS cycles after the fact), interactive edits must REJECT a
 * cycle-creating link up front with a reason the user can read —
 * silently dropping someone's explicit drag is worse than refusing it.
 */

export interface DepPair {
  predecessorCode: string;
  successorCode: string;
}

/**
 * True if adding `candidate` to `deps` would create a cycle: BFS the
 * existing graph from candidate.successorCode; a cycle exists iff we
 * can already reach candidate.predecessorCode. Self-loops are always
 * cycles. Works for both InstantiatedDependency and GenDependency
 * (anything with predecessorCode/successorCode).
 */
export function wouldCreateCycle(
  deps: readonly DepPair[],
  candidate: DepPair
): boolean {
  if (candidate.predecessorCode === candidate.successorCode) return true;

  const adjacency = new Map<string, string[]>();
  for (const d of deps) {
    const list = adjacency.get(d.predecessorCode);
    if (list) list.push(d.successorCode);
    else adjacency.set(d.predecessorCode, [d.successorCode]);
  }

  const target = candidate.predecessorCode;
  const queue = [candidate.successorCode];
  const seen = new Set<string>(queue);
  while (queue.length > 0) {
    const node = queue.pop() as string;
    if (node === target) return true;
    for (const next of adjacency.get(node) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

/**
 * Full validation for creating pred→succ interactively. Returns a
 * user-facing error string, or null when the link is acceptable.
 */
export function validateNewDependency(
  deps: readonly DepPair[],
  predecessorCode: string,
  successorCode: string
): string | null {
  if (predecessorCode === successorCode) {
    return "An activity can't depend on itself.";
  }
  if (
    deps.some(
      (d) =>
        d.predecessorCode === predecessorCode &&
        d.successorCode === successorCode
    )
  ) {
    return `${predecessorCode} → ${successorCode} already exists.`;
  }
  if (wouldCreateCycle(deps, { predecessorCode, successorCode })) {
    return `Rejected: ${predecessorCode} → ${successorCode} would create a circular dependency.`;
  }
  return null;
}

/**
 * Activities not wired into the network: no predecessor (nothing
 * feeds them) or no successor (they feed nothing). The project's
 * legitimate first/last activities appear here too — callers pass
 * the lists to a human or an LLM, both of which can tell "Notice of
 * Award" apart from a genuinely dangling task.
 */
export function computeOpenEnds(
  deps: readonly DepPair[],
  codes: readonly string[]
): { noPredecessor: string[]; noSuccessor: string[] } {
  const hasPred = new Set(deps.map((d) => d.successorCode));
  const hasSucc = new Set(deps.map((d) => d.predecessorCode));
  return {
    noPredecessor: codes.filter((c) => !hasPred.has(c)),
    noSuccessor: codes.filter((c) => !hasSucc.has(c)),
  };
}

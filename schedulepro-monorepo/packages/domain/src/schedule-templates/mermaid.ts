/**
 * Mermaid renderers for schedule visualization.
 *
 * Two views:
 *   - WBS tree (`flowchart TB`): packages branching from a single
 *     project root, activities hanging off each package.
 *   - Dependency network (`flowchart LR`): one node per activity,
 *     edges from `predecessor -> successor`. Critical-path edges
 *     are styled differently so the user can see the path through
 *     the network.
 *
 * The output strings are valid Mermaid and render in any browser
 * via the `mermaid` package. They also embed in markdown / Notion /
 * the strategy deck.
 */

import type { InstantiatedSchedule } from "./instantiator";

/**
 * Sanitize a string so Mermaid won't choke on it. Mermaid node IDs
 * must be alphanumeric+underscore; the labels in `["..."]` need to
 * have escaped double-quotes. Dashes are allowed in IDs.
 */
function safeId(code: string): string {
  return code.replace(/[^A-Za-z0-9_-]/g, "_");
}
function safeLabel(text: string): string {
  // Full HTML-entity escaping for user/AI-supplied text. The renderers
  // wrap this output in `["..."]` and add their own structural <br/> /
  // <small> tags OUTSIDE this call, so any <, >, & or " in a name or
  // code is data that must be neutralised — otherwise a name like
  // "Pour >C40 concrete" or "R&D" breaks or corrupts the Mermaid label.
  // Escape & FIRST so the entities introduced below aren't double-escaped.
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/\n/g, " ");
}

/**
 * Build a WBS tree Mermaid diagram. Top node is the project name,
 * branches go to each package in declaration order.
 */
export function renderWbsTree(
  schedule: InstantiatedSchedule,
  projectName: string,
  options?: { showActivityCount?: boolean }
): string {
  const lines: string[] = ["flowchart TB"];
  const root = "PROJECT";
  lines.push(`    ${root}["${safeLabel(projectName)}"]`);
  for (const pkg of schedule.packageMeta) {
    const pkgId = safeId(pkg.code);
    const count = schedule.wbsByPackage[pkg.code]?.length ?? 0;
    const label = options?.showActivityCount
      ? `${pkg.code}<br/>${safeLabel(pkg.name)}<br/><small>${count} activities</small>`
      : `${pkg.code}<br/>${safeLabel(pkg.name)}`;
    lines.push(`    ${pkgId}["${label}"]`);
    lines.push(`    ${root} --> ${pkgId}`);
  }
  // Class for the project root vs packages
  lines.push("    classDef root fill:#0f172a,color:#fff,stroke:#0f172a,stroke-width:2px;");
  lines.push("    classDef pkg fill:#f1f5f9,color:#0f172a,stroke:#94a3b8,stroke-width:1px;");
  lines.push(`    class ${root} root;`);
  for (const pkg of schedule.packageMeta) {
    lines.push(`    class ${safeId(pkg.code)} pkg;`);
  }
  return lines.join("\n");
}

/**
 * Build the dependency network Mermaid diagram. Each activity is a
 * node; each dependency is an edge.
 *
 * `criticalCodes` (optional) styles those nodes red — pass the set
 * of activity codes the CPM engine flagged as critical so the
 * user can see the chain through the diagram.
 *
 * For schedules > ~150 activities Mermaid SVG starts to get
 * unwieldy. We default to `compact: true` which collapses each
 * package to a single node + only inter-package edges.
 */
export function renderDependencyGraph(
  schedule: InstantiatedSchedule,
  options?: {
    criticalCodes?: Set<string>;
    /** When true, collapse each package to a single node. Default true. */
    compact?: boolean;
  }
): string {
  const compact = options?.compact ?? true;
  const critical = options?.criticalCodes ?? new Set<string>();

  const lines: string[] = ["flowchart LR"];

  if (compact) {
    // One node per package; aggregate edges between packages.
    for (const pkg of schedule.packageMeta) {
      const id = safeId(pkg.code);
      const count = schedule.wbsByPackage[pkg.code]?.length ?? 0;
      lines.push(
        `    ${id}["${pkg.code}<br/>${safeLabel(pkg.name)}<br/><small>${count}</small>"]`
      );
    }
    const seen = new Set<string>();
    for (const d of schedule.dependencies) {
      const predPkg = packageOf(d.predecessorCode);
      const succPkg = packageOf(d.successorCode);
      if (predPkg === succPkg) continue; // skip intra-package
      const k = `${predPkg}|${succPkg}`;
      if (seen.has(k)) continue;
      seen.add(k);
      lines.push(`    ${safeId(predPkg)} --> ${safeId(succPkg)}`);
    }
    lines.push("    classDef pkg fill:#f1f5f9,color:#0f172a,stroke:#94a3b8,stroke-width:1px;");
    for (const pkg of schedule.packageMeta) {
      lines.push(`    class ${safeId(pkg.code)} pkg;`);
    }
  } else {
    // Activity-level — full network.
    for (const a of schedule.activities) {
      const id = safeId(a.code);
      const isMile = a.activityType === "milestone";
      const shape = isMile
        ? `${id}{{"${safeLabel(a.code)}<br/>${safeLabel(a.name)}"}}`
        : `${id}["${safeLabel(a.code)}<br/>${safeLabel(a.name)}<br/><small>${a.duration}d</small>"]`;
      lines.push(`    ${shape}`);
    }
    for (const d of schedule.dependencies) {
      const arrow = d.type === "fs" ? "-->" : `-. ${d.type.toUpperCase()} .->`;
      lines.push(`    ${safeId(d.predecessorCode)} ${arrow} ${safeId(d.successorCode)}`);
    }
    lines.push("    classDef critical fill:#fee2e2,color:#991b1b,stroke:#dc2626,stroke-width:2px;");
    lines.push("    classDef milestone fill:#0f172a,color:#fff,stroke:#0f172a,stroke-width:1px;");
    lines.push("    classDef task fill:#f1f5f9,color:#0f172a,stroke:#94a3b8,stroke-width:1px;");
    for (const a of schedule.activities) {
      const cls = critical.has(a.code)
        ? "critical"
        : a.activityType === "milestone"
          ? "milestone"
          : "task";
      lines.push(`    class ${safeId(a.code)} ${cls};`);
    }
  }

  return lines.join("\n");
}

function packageOf(code: string): string {
  // Codes are "<package>-<local>". Package can have its own dash
  // (e.g. "EM-ENG"), so split on the LAST "-" only when local code
  // is purely numeric / short — keep most of the prefix as the package.
  // For our templates, local codes are 1-3 chars or "01"/"01A" etc;
  // packages are "MS", "EM-ENG", "HM-PRO", etc. So we strip the
  // final segment after the last dash.
  const idx = code.lastIndexOf("-");
  return idx > 0 ? code.slice(0, idx) : code;
}

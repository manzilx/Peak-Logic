"use client";

import { useState } from "react";

interface WbsActivity {
  id: string;
  code: string;
  name: string;
  duration: number;
  status: string;
  isCritical: boolean;
  percentComplete: number;
}

interface TreeNode {
  id: string;
  code: string;
  name: string;
  activityCount?: number;
  children?: TreeNode[];
}

interface WbsTreeClientProps {
  tree: TreeNode[];
  activitiesByWbs: Record<string, WbsActivity[]>;
}

function statusColor(status: string): string {
  switch (status) {
    case "complete": return "#16a34a";
    case "in_progress": return "#2563eb";
    default: return "#64748b";
  }
}

function statusLabel(status: string): string {
  switch (status) {
    case "complete": return "Done";
    case "in_progress": return "IP";
    default: return "NS";
  }
}

function WbsNodeRow({
  node,
  depth,
  activitiesByWbs
}: {
  node: TreeNode;
  depth: number;
  activitiesByWbs: Record<string, WbsActivity[]>;
}) {
  const [expanded, setExpanded] = useState(depth < 2);
  const [showActivities, setShowActivities] = useState(false);
  const activities = activitiesByWbs[node.id] || [];
  const hasChildren = (node.children && node.children.length > 0) || activities.length > 0;

  return (
    <li style={{ listStyle: "none" }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "8px 12px",
          paddingLeft: 12 + depth * 24,
          borderBottom: "1px solid #f1f5f9",
          cursor: hasChildren ? "pointer" : "default",
          background: depth === 0 ? "#f8fafc" : "#fff",
        }}
        onClick={() => hasChildren && setExpanded(!expanded)}
      >
        {/* Expand/collapse icon */}
        <span style={{
          width: 16, fontSize: 12, color: "#94a3b8",
          transform: expanded ? "rotate(90deg)" : "none",
          transition: "transform 0.15s",
          display: "inline-block",
          visibility: hasChildren ? "visible" : "hidden",
        }}>
          ▶
        </span>

        <span style={{
          fontWeight: 700, fontSize: 13, color: "#0f172a",
          fontFamily: "monospace", minWidth: 80
        }}>
          {node.code}
        </span>
        <span style={{ fontSize: 13, color: "#334155", flex: 1 }}>{node.name}</span>

        {activities.length > 0 && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setShowActivities(!showActivities);
              if (!expanded) setExpanded(true);
            }}
            style={{
              fontSize: 11,
              color: "#0f766e",
              background: "#f0fdfa",
              border: "1px solid #99f6e4",
              borderRadius: 4,
              padding: "2px 8px",
              cursor: "pointer",
            }}
          >
            {activities.length} activities {showActivities ? "▲" : "▼"}
          </button>
        )}

        {node.activityCount != null && node.activityCount > 0 && activities.length === 0 && (
          <span style={{ fontSize: 11, color: "#94a3b8" }}>
            {node.activityCount} activities
          </span>
        )}
      </div>

      {expanded && (
        <ul style={{ margin: 0, padding: 0 }}>
          {/* Show activities if toggled */}
          {showActivities && activities.length > 0 && (
            <li style={{ listStyle: "none" }}>
              <table style={{
                width: "100%", fontSize: 12, borderCollapse: "collapse",
                marginLeft: 12 + (depth + 1) * 24,
              }}>
                <thead>
                  <tr style={{ background: "#f1f5f9" }}>
                    <th style={{ textAlign: "left", padding: "4px 8px", fontWeight: 600, color: "#64748b", width: 120 }}>Code</th>
                    <th style={{ textAlign: "left", padding: "4px 8px", fontWeight: 600, color: "#64748b" }}>Activity</th>
                    <th style={{ textAlign: "center", padding: "4px 8px", fontWeight: 600, color: "#64748b", width: 50 }}>Dur</th>
                    <th style={{ textAlign: "center", padding: "4px 8px", fontWeight: 600, color: "#64748b", width: 50 }}>%</th>
                    <th style={{ textAlign: "center", padding: "4px 8px", fontWeight: 600, color: "#64748b", width: 60 }}>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {activities.map((act) => (
                    <tr key={act.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                      <td style={{ padding: "4px 8px", fontFamily: "monospace", fontWeight: 600, fontSize: 11 }}>
                        {act.code}
                      </td>
                      <td style={{ padding: "4px 8px", color: "#1e293b" }}>{act.name}</td>
                      <td style={{ padding: "4px 8px", textAlign: "center", color: "#64748b" }}>{act.duration}d</td>
                      <td style={{ padding: "4px 8px", textAlign: "center", color: "#64748b" }}>{act.percentComplete}%</td>
                      <td style={{ padding: "4px 8px", textAlign: "center" }}>
                        <span style={{
                          fontSize: 10, fontWeight: 700, color: statusColor(act.status),
                          background: statusColor(act.status) + "1a",
                          padding: "2px 6px", borderRadius: 3,
                        }}>
                          {statusLabel(act.status)}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </li>
          )}

          {/* Render children */}
          {node.children?.map((child) => (
            <WbsNodeRow
              key={child.id}
              node={child}
              depth={depth + 1}
              activitiesByWbs={activitiesByWbs}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

export function WbsTreeClient({ tree, activitiesByWbs }: WbsTreeClientProps) {
  return (
    <div className="card" style={{ padding: 0, overflow: "hidden" }}>
      <ul style={{ margin: 0, padding: 0 }}>
        {tree.map((node) => (
          <WbsNodeRow
            key={node.id}
            node={node}
            depth={0}
            activitiesByWbs={activitiesByWbs}
          />
        ))}
      </ul>
    </div>
  );
}

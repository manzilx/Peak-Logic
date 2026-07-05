"use client";

import type {
  ScheduleQualityIssue,
  ScheduleQualityReport,
} from "@schedulepro/domain";

import type { RepairLogEntry } from "../../lib/schedule-generator/pipeline";

/**
 * IssuesPanel — the shared DCMA-14 quality report used by Build
 * Studio and Generator Studio. Grade summary + severity cards, an
 * optional auto-repair log (Generator passes it, Build omits it),
 * and — when onFixIssue is set — a "Fix with copilot" button per
 * issue card.
 */

interface IssuesPanelProps {
  quality: ScheduleQualityReport | null;
  repairs?: RepairLogEntry[];
  /** When set, the summary line includes "N critical-path activities". */
  criticalCount?: number;
  emptyText?: string;
  /** True while a CPM run is in flight — the displayed grade is stale. */
  cpmPending?: boolean;
  onFixIssue?: (issue: ScheduleQualityIssue) => void;
}

export function IssuesPanel({
  quality,
  repairs,
  criticalCount,
  emptyText = "Quality grading starts once the schedule has activities.",
  cpmPending,
  onFixIssue,
}: IssuesPanelProps) {
  if (!quality) {
    return (
      <div style={scrollStyle}>
        <p style={{ color: "#64748b", fontSize: "0.8rem" }}>{emptyText}</p>
      </div>
    );
  }
  return (
    <div style={scrollStyle}>
      {cpmPending && (
        <div style={pendingBannerStyle}>
          Recalculating… the grade will refresh when CPM completes.
        </div>
      )}
      <div style={qualitySummaryStyle}>
        <span style={{ ...bigGradeStyle, color: gradeColor(quality.grade) }}>
          {quality.grade}
        </span>
        <div>
          <div style={{ fontWeight: 700 }}>{quality.score}/100</div>
          <div style={{ fontSize: "0.72rem", color: "#64748b" }}>
            {criticalCount !== undefined
              ? `${criticalCount} critical-path activities · `
              : ""}
            {quality.tiaReliable ? "TIA-reliable" : "not TIA-reliable yet"}
          </div>
        </div>
      </div>

      {quality.issues.length === 0 && (
        <p style={{ color: "#059669", fontSize: "0.82rem" }}>
          No issues — passes the DCMA-14 gate.
        </p>
      )}
      {quality.issues.map((issue) => (
        <div key={issue.code} style={issueCardStyle(issue.severity)}>
          <strong style={{ fontSize: "0.78rem" }}>{issue.title}</strong>
          <p style={issueTextStyle}>{issue.message}</p>
          <p style={{ ...issueTextStyle, color: "#0f766e" }}>
            Fix: {issue.fixSuggestion}
          </p>
          {onFixIssue && (
            <button
              type="button"
              onClick={() => onFixIssue(issue)}
              style={fixBtnStyle}
            >
              ✨ Fix with copilot
            </button>
          )}
        </div>
      ))}

      {repairs && repairs.length > 0 && (
        <>
          <h4 style={repairHeaderStyle}>Auto-repairs ({repairs.length})</h4>
          {repairs.slice(0, 20).map((r, i) => (
            <p key={i} style={repairLineStyle}>
              · {r.detail}
            </p>
          ))}
          {repairs.length > 20 && (
            <p style={repairLineStyle}>…and {repairs.length - 20} more</p>
          )}
        </>
      )}
    </div>
  );
}

// ── Styles (moved from the studios) ────────────────────────

const scrollStyle: React.CSSProperties = {
  overflow: "auto",
  padding: 12,
  display: "flex",
  flexDirection: "column",
  gap: 8,
  minHeight: 0,
};

const pendingBannerStyle: React.CSSProperties = {
  padding: "6px 10px",
  borderRadius: 8,
  background: "#f1f5f9",
  border: "1px solid #cbd5e1",
  color: "#64748b",
  fontSize: "0.74rem",
};

const qualitySummaryStyle: React.CSSProperties = {
  display: "flex",
  gap: 12,
  alignItems: "center",
  padding: 12,
  borderRadius: 8,
  background: "#f8fafc",
  border: "1px solid #e2e8f0",
};

const bigGradeStyle: React.CSSProperties = {
  fontSize: "2rem",
  fontWeight: 800,
};

function gradeColor(grade: string): string {
  switch (grade) {
    case "A":
      return "#059669";
    case "B":
      return "#0891b2";
    case "C":
      return "#d97706";
    default:
      return "#dc2626";
  }
}

function issueCardStyle(severity: string): React.CSSProperties {
  const colours: Record<string, { bg: string; border: string }> = {
    critical: { bg: "#fef2f2", border: "#fecaca" },
    warning: { bg: "#fffbeb", border: "#fde68a" },
    info: { bg: "#eff6ff", border: "#bfdbfe" },
  };
  const c = colours[severity] ?? colours.info;
  return {
    padding: 10,
    borderRadius: 8,
    background: c.bg,
    border: `1px solid ${c.border}`,
    display: "flex",
    flexDirection: "column",
    gap: 4,
  };
}

const issueTextStyle: React.CSSProperties = {
  margin: 0,
  fontSize: "0.74rem",
  color: "#334155",
  lineHeight: 1.4,
};

const fixBtnStyle: React.CSSProperties = {
  alignSelf: "flex-start",
  marginTop: 2,
  padding: "4px 10px",
  fontSize: "0.72rem",
  fontWeight: 600,
  borderRadius: 6,
  border: "1px solid #bfdbfe",
  background: "#eff6ff",
  color: "#1d4ed8",
  cursor: "pointer",
};

const repairHeaderStyle: React.CSSProperties = {
  margin: "16px 0 4px",
  fontSize: "0.72rem",
  textTransform: "uppercase",
  letterSpacing: "0.05em",
  color: "#475569",
};

const repairLineStyle: React.CSSProperties = {
  margin: 0,
  fontSize: "0.72rem",
  color: "#64748b",
  lineHeight: 1.5,
};

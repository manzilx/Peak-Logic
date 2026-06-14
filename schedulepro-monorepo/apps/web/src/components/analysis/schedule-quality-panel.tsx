"use client";

/**
 * Schedule Quality panel — the inline view used both as the first tab on
 * the Delay Analysis page and as the body of the pre-TIA gate dialog.
 *
 * Renders three sections:
 *   1. Score card (grade, score, "TIA reliable?" pill, "Run again" button)
 *   2. Issue list grouped by severity (critical → warning → info)
 *   3. Float distribution histogram + open-ends list + raw metrics
 *
 * Data shape comes from `@schedulepro/contracts/ScheduleQualityReport`.
 */

import { useEffect, useMemo, useState } from "react";

import type {
  IssueSeverity,
  ScheduleQualityIssue,
  ScheduleQualityReport,
} from "@schedulepro/contracts";

import { ApiClient } from "@schedulepro/sdk";

const SEVERITY_COLOR: Record<IssueSeverity, { fg: string; bg: string; border: string }> = {
  critical: { fg: "#991b1b", bg: "#fef2f2", border: "#fecaca" },
  warning: { fg: "#9a3412", bg: "#fff7ed", border: "#fed7aa" },
  info: { fg: "#1e40af", bg: "#eff6ff", border: "#bfdbfe" },
};

const GRADE_COLOR: Record<ScheduleQualityReport["grade"], string> = {
  A: "#16a34a",
  B: "#15803d",
  C: "#ca8a04",
  D: "#ea580c",
  F: "#dc2626",
};

const TIA_IMPACT_LABEL: Record<
  ScheduleQualityIssue["tiaImpact"],
  string
> = {
  under_states_impact: "TIA will under-state EOT impact",
  over_states_impact: "TIA will over-state EOT impact",
  blocks_propagation: "TIA cannot propagate impact through this",
  granularity: "Limits TIA granularity",
};

export interface ScheduleQualityPanelProps {
  projectId: string;
  apiBaseUrl: string;
  initialReport: ScheduleQualityReport | null;
  /** When true, render the compact dialog version (no histogram). */
  compact?: boolean;
  /** Called whenever a new report is computed (run / auto-fix). */
  onReportChange?: (report: ScheduleQualityReport | null) => void;
  /**
   * Called when the user clicks an example activity id. Lets the parent
   * jump to that activity in the schedule grid. Optional.
   */
  onJumpToActivity?: (activityId: string) => void;
}

export function ScheduleQualityPanel({
  projectId,
  apiBaseUrl,
  initialReport,
  compact = false,
  onReportChange,
  onJumpToActivity,
}: ScheduleQualityPanelProps) {
  const [report, setReport] = useState<ScheduleQualityReport | null>(
    initialReport
  );
  const [busy, setBusy] = useState<"run" | "fix" | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Sync with parent if it pushes a new report (e.g. after auto-fix
  // somewhere else in the app).
  useEffect(() => {
    setReport(initialReport);
  }, [initialReport]);

  const api = useMemo(
    () =>
      new ApiClient(apiBaseUrl, {
        headers: {
          "X-User-Id": "demo-user",
          "X-Org-Id": "demo-org",
          "X-Role": "owner",
        },
      }),
    [apiBaseUrl]
  );

  async function handleRun() {
    setBusy("run");
    setErrorMsg(null);
    try {
      const r = await api.runScheduleQuality(projectId, {
        triggeredBy: "manual",
      });
      setReport(r);
      onReportChange?.(r);
    } catch (e) {
      setErrorMsg(
        e instanceof Error ? e.message : "Failed to run quality assessment"
      );
    } finally {
      setBusy(null);
    }
  }

  async function handleAutoFixOpenEnds() {
    setBusy("fix");
    setErrorMsg(null);
    try {
      const result = await api.autoFixScheduleQuality(projectId, {
        issueCode: "open_ends",
      });
      setReport(result.report);
      onReportChange?.(result.report);
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : "Auto-fix failed");
    } finally {
      setBusy(null);
    }
  }

  if (!report) {
    return (
      <div
        style={{
          padding: 24,
          background: "#f8fafc",
          border: "1px solid #e2e8f0",
          borderRadius: 12,
          textAlign: "center",
        }}
      >
        <h3 style={{ margin: "0 0 8px", fontSize: 16, color: "#0f172a" }}>
          No quality assessment yet
        </h3>
        <p style={{ margin: "0 0 16px", color: "#64748b", fontSize: 13 }}>
          The DCMA-14 inspired check runs automatically after every import.
          For older projects, run it now.
        </p>
        <button
          onClick={handleRun}
          disabled={busy === "run"}
          style={primaryButton}
        >
          {busy === "run" ? "Running…" : "Run quality assessment"}
        </button>
        {errorMsg && (
          <p style={{ marginTop: 12, color: "#dc2626", fontSize: 12 }}>
            {errorMsg}
          </p>
        )}
      </div>
    );
  }

  const criticals = report.issues.filter((i) => i.severity === "critical");
  const warnings = report.issues.filter((i) => i.severity === "warning");
  const infos = report.issues.filter((i) => i.severity === "info");
  const openEndsIssue = report.issues.find((i) => i.code === "open_ends");

  return (
    <div>
      {/* ── Score Card ───────────────────────────── */}
      <div
        style={{
          display: "flex",
          gap: 16,
          alignItems: "stretch",
          marginBottom: 16,
        }}
      >
        <div
          style={{
            background: "#fff",
            border: `2px solid ${GRADE_COLOR[report.grade]}`,
            borderRadius: 12,
            padding: "16px 24px",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            minWidth: 120,
          }}
        >
          <div
            style={{
              fontSize: 48,
              fontWeight: 800,
              lineHeight: 1,
              color: GRADE_COLOR[report.grade],
            }}
          >
            {report.grade}
          </div>
          <div
            style={{
              fontSize: 13,
              color: "#475569",
              marginTop: 4,
              fontWeight: 600,
            }}
          >
            Score {report.score}/100
          </div>
        </div>
        <div
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
          }}
        >
          <div>
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <h3 style={{ margin: 0, fontSize: 16, color: "#0f172a" }}>
                Schedule Quality
              </h3>
              <span
                style={{
                  fontSize: 11,
                  padding: "2px 8px",
                  borderRadius: 999,
                  fontWeight: 600,
                  ...(report.tiaReliable
                    ? {
                        background: "#dcfce7",
                        color: "#166534",
                        border: "1px solid #86efac",
                      }
                    : {
                        background: "#fee2e2",
                        color: "#991b1b",
                        border: "1px solid #fca5a5",
                      }),
                }}
              >
                {report.tiaReliable
                  ? "TIA-reliable"
                  : "TIA results unreliable"}
              </span>
            </div>
            <div style={{ marginTop: 6, fontSize: 13, color: "#64748b" }}>
              {summaryLine(report)}
            </div>
          </div>
          <div
            style={{
              display: "flex",
              gap: 8,
              alignItems: "center",
              marginTop: 12,
            }}
          >
            <button
              onClick={handleRun}
              disabled={busy !== null}
              style={secondaryButton}
            >
              {busy === "run" ? "Running…" : "Re-run assessment"}
            </button>
            {openEndsIssue && (
              <button
                onClick={handleAutoFixOpenEnds}
                disabled={busy !== null}
                style={primaryButton}
                title="Adds finish-to-start links from every open-end activity to the project finish milestone."
              >
                {busy === "fix" ? "Fixing…" : `Auto-fix open ends (${openEndsIssue.count})`}
              </button>
            )}
            <span style={{ fontSize: 11, color: "#94a3b8" }}>
              Last assessed{" "}
              {new Date(report.computedAt).toLocaleString(undefined, {
                dateStyle: "medium",
                timeStyle: "short",
              })}{" "}
              ({report.triggeredBy.replace("_", " ")})
            </span>
          </div>
        </div>
      </div>

      {errorMsg && (
        <div
          style={{
            padding: 10,
            background: "#fef2f2",
            border: "1px solid #fecaca",
            borderRadius: 8,
            color: "#991b1b",
            fontSize: 13,
            marginBottom: 12,
          }}
        >
          {errorMsg}
        </div>
      )}

      {/* ── Issue list ───────────────────────────── */}
      {report.issues.length === 0 ? (
        <div
          style={{
            padding: 16,
            background: "#f0fdf4",
            border: "1px solid #bbf7d0",
            borderRadius: 8,
            color: "#166534",
            fontSize: 13,
          }}
        >
          ✓ No quality issues detected. TIA results from this schedule will be
          reliable for an EOT claim.
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {[...criticals, ...warnings, ...infos].map((issue) => (
            <IssueCard
              key={issue.code}
              issue={issue}
              onJumpToActivity={onJumpToActivity}
            />
          ))}
        </div>
      )}

      {/* ── Float distribution & open ends (full mode only) ── */}
      {!compact && (
        <>
          <div style={{ marginTop: 24 }}>
            <h4
              style={{
                margin: "0 0 8px",
                fontSize: 13,
                color: "#0f172a",
                textTransform: "uppercase",
                letterSpacing: 0.5,
              }}
            >
              Float distribution
            </h4>
            <FloatHistogram report={report} />
          </div>
          <div style={{ marginTop: 24 }}>
            <h4
              style={{
                margin: "0 0 8px",
                fontSize: 13,
                color: "#0f172a",
                textTransform: "uppercase",
                letterSpacing: 0.5,
              }}
            >
              Open ends ({report.metrics.openFinishCount})
            </h4>
            <OpenEndsList
              report={report}
              onJumpToActivity={onJumpToActivity}
            />
          </div>
        </>
      )}
    </div>
  );
}

// ── Sub-components ──────────────────────────────────────────────

function IssueCard({
  issue,
  onJumpToActivity,
}: {
  issue: ScheduleQualityIssue;
  onJumpToActivity?: (id: string) => void;
}) {
  const c = SEVERITY_COLOR[issue.severity];
  return (
    <div
      style={{
        padding: 12,
        background: c.bg,
        border: `1px solid ${c.border}`,
        borderLeft: `4px solid ${c.fg}`,
        borderRadius: 8,
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "baseline",
          gap: 8,
        }}
      >
        <div style={{ flex: 1 }}>
          <div
            style={{
              display: "flex",
              gap: 6,
              alignItems: "center",
              marginBottom: 4,
            }}
          >
            <span
              style={{
                fontSize: 10,
                fontWeight: 700,
                textTransform: "uppercase",
                letterSpacing: 0.5,
                padding: "2px 6px",
                borderRadius: 4,
                background: c.fg,
                color: "#fff",
              }}
            >
              {issue.severity}
            </span>
            <h4 style={{ margin: 0, fontSize: 14, color: c.fg }}>
              {issue.title}
            </h4>
          </div>
          <p style={{ margin: "0 0 6px", fontSize: 13, color: "#1f2937" }}>
            {issue.message}
          </p>
          <p
            style={{
              margin: "0 0 4px",
              fontSize: 12,
              color: "#475569",
              fontStyle: "italic",
            }}
          >
            <strong style={{ color: c.fg }}>Fix:</strong>{" "}
            {issue.fixSuggestion}
          </p>
          <p style={{ margin: 0, fontSize: 11, color: "#64748b" }}>
            <strong>Effect:</strong> {TIA_IMPACT_LABEL[issue.tiaImpact]}
          </p>
          {issue.exampleActivityIds.length > 0 && onJumpToActivity && (
            <div
              style={{
                marginTop: 6,
                display: "flex",
                gap: 6,
                flexWrap: "wrap",
              }}
            >
              {issue.exampleActivityIds.slice(0, 5).map((id) => (
                <button
                  key={id}
                  onClick={() => onJumpToActivity(id)}
                  style={chipButton}
                  title="Jump to activity"
                >
                  {shortId(id)}
                </button>
              ))}
            </div>
          )}
        </div>
        <div
          style={{
            fontSize: 22,
            fontWeight: 700,
            color: c.fg,
            minWidth: 40,
            textAlign: "right",
          }}
        >
          {issue.count}
        </div>
      </div>
    </div>
  );
}

function FloatHistogram({ report }: { report: ScheduleQualityReport }) {
  const max = Math.max(
    1,
    ...report.metrics.floatDistribution.map((b) => b.count)
  );
  return (
    <div
      style={{
        background: "#fff",
        border: "1px solid #e2e8f0",
        borderRadius: 8,
        padding: 12,
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        {report.metrics.floatDistribution.map((b) => (
          <div
            key={b.label}
            style={{
              display: "grid",
              gridTemplateColumns: "180px 1fr 50px",
              alignItems: "center",
              gap: 8,
              fontSize: 12,
            }}
          >
            <span style={{ color: "#475569" }}>{b.label}</span>
            <div
              style={{
                background: "#f1f5f9",
                borderRadius: 4,
                height: 12,
                position: "relative",
              }}
            >
              <div
                style={{
                  width: `${(b.count / max) * 100}%`,
                  height: "100%",
                  background: barColor(b.label),
                  borderRadius: 4,
                  transition: "width 0.2s",
                }}
              />
            </div>
            <span style={{ textAlign: "right", color: "#0f172a", fontWeight: 600 }}>
              {b.count}
            </span>
          </div>
        ))}
      </div>
      <div style={{ marginTop: 12, fontSize: 11, color: "#64748b" }}>
        avg {fmt(report.metrics.averageFloat)}d · median{" "}
        {fmt(report.metrics.medianFloat)}d · max {fmt(report.metrics.maxFloat)}d
      </div>
    </div>
  );
}

function OpenEndsList({
  report,
  onJumpToActivity,
}: {
  report: ScheduleQualityReport;
  onJumpToActivity?: (id: string) => void;
}) {
  const examples = report.metrics.openEndExamples;
  if (examples.length === 0) {
    return (
      <div
        style={{
          padding: 12,
          background: "#f0fdf4",
          border: "1px solid #bbf7d0",
          borderRadius: 8,
          color: "#166534",
          fontSize: 13,
        }}
      >
        None — every activity links into the project finish.
      </div>
    );
  }
  return (
    <div
      style={{
        background: "#fff",
        border: "1px solid #e2e8f0",
        borderRadius: 8,
        padding: 8,
        maxHeight: 200,
        overflowY: "auto",
      }}
    >
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
        <thead>
          <tr style={{ background: "#f8fafc", textAlign: "left" }}>
            <th style={th}>Code</th>
            <th style={th}>Name</th>
            <th style={th}>Float (d)</th>
            <th style={th}>Issue</th>
          </tr>
        </thead>
        <tbody>
          {examples.map((e) => (
            <tr
              key={e.activityId}
              role={onJumpToActivity ? "button" : undefined}
              tabIndex={onJumpToActivity ? 0 : undefined}
              aria-label={
                onJumpToActivity ? `Jump to activity ${e.code}` : undefined
              }
              style={{
                cursor: onJumpToActivity ? "pointer" : undefined,
              }}
              onClick={() => onJumpToActivity?.(e.activityId)}
              onKeyDown={
                onJumpToActivity
                  ? (ev) => {
                      if (ev.key === "Enter" || ev.key === " ") {
                        ev.preventDefault();
                        onJumpToActivity(e.activityId);
                      }
                    }
                  : undefined
              }
            >
              <td style={td}>
                <code style={{ fontFamily: "ui-monospace, monospace" }}>
                  {e.code}
                </code>
              </td>
              <td style={td}>{e.name}</td>
              <td style={{ ...td, textAlign: "right" }}>
                {e.totalFloat ?? "—"}
              </td>
              <td style={td}>
                {e.kind === "no_successor"
                  ? "No successor link"
                  : "No predecessor link"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ── Helpers ──────────────────────────────────────────────────────

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

function summaryLine(report: ScheduleQualityReport): string {
  const m = report.metrics;
  const parts: string[] = [];
  parts.push(
    `${m.remainingActivities} ${plural(
      m.remainingActivities,
      "activity",
      "activities"
    )} remaining (${m.completeActivities} complete)`
  );
  if (m.criticalActivities > 0) {
    parts.push(
      `${m.criticalActivities} critical (${(m.criticalPathCoverage * 100).toFixed(1)}%)`
    );
  }
  if (m.openFinishCount > 0) {
    parts.push(
      `${m.openFinishCount} ${plural(m.openFinishCount, "open-end", "open-ends")}`
    );
  }
  return parts.join(" · ");
}

function shortId(id: string): string {
  // Cuids are 25-char; show last 8 with prefix to keep the chip readable.
  return id.length > 12 ? id.slice(-8) : id;
}

function barColor(label: string): string {
  if (label.startsWith("Negative")) return "#dc2626";
  if (label.startsWith("Critical")) return "#ea580c";
  if (label.startsWith(">500")) return "#dc2626";
  if (label.startsWith("201")) return "#f59e0b";
  return "#3b82f6";
}

function fmt(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  return Number.isInteger(n) ? `${n}` : n.toFixed(1);
}

const primaryButton: React.CSSProperties = {
  fontSize: 13,
  padding: "6px 12px",
  background: "#0f172a",
  color: "#fff",
  border: "none",
  borderRadius: 6,
  cursor: "pointer",
  fontWeight: 600,
};

const secondaryButton: React.CSSProperties = {
  fontSize: 13,
  padding: "6px 12px",
  background: "#fff",
  color: "#0f172a",
  border: "1px solid #cbd5e1",
  borderRadius: 6,
  cursor: "pointer",
  fontWeight: 500,
};

const chipButton: React.CSSProperties = {
  fontSize: 11,
  padding: "2px 8px",
  background: "#fff",
  color: "#0f172a",
  border: "1px solid #cbd5e1",
  borderRadius: 999,
  cursor: "pointer",
  fontFamily: "ui-monospace, monospace",
};

const th: React.CSSProperties = {
  padding: "6px 10px",
  borderBottom: "1px solid #cbd5e1",
  fontWeight: 600,
  whiteSpace: "nowrap",
};

const td: React.CSSProperties = {
  padding: "5px 10px",
  borderBottom: "1px solid #f1f5f9",
};

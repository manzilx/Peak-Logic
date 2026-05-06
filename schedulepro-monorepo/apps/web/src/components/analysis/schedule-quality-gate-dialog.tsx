"use client";

/**
 * Pre-TIA quality gate dialog.
 *
 * Intercepts "Run TIA" when the project's latest quality report has
 * critical issues. The user must explicitly choose:
 *   - Cancel               (close, do nothing)
 *   - Run TIA Anyway       (proceed; we log this in the audit trail
 *                           via the `runTia` server action)
 *   - View Quality Report  (closes the dialog and switches the parent
 *                           panel to the Quality tab)
 *
 * The dialog reuses `<ScheduleQualityPanel compact />` so users see
 * exactly what we showed them on the standalone tab — no surprise
 * differences.
 */

import { useEffect } from "react";

import type { ScheduleQualityReport } from "@schedulepro/contracts";

import { ScheduleQualityPanel } from "./schedule-quality-panel";

export interface ScheduleQualityGateDialogProps {
  open: boolean;
  projectId: string;
  apiBaseUrl: string;
  report: ScheduleQualityReport;
  onCancel: () => void;
  onProceed: () => void;
  onViewReport: () => void;
}

export function ScheduleQualityGateDialog({
  open,
  projectId,
  apiBaseUrl,
  report,
  onCancel,
  onProceed,
  onViewReport,
}: ScheduleQualityGateDialogProps) {
  // Close on Escape key
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [open, onCancel]);

  if (!open) return null;

  const criticalIssues = report.issues.filter(
    (i) => i.severity === "critical"
  );

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="quality-gate-title"
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(15, 23, 42, 0.55)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000,
        padding: 16,
      }}
      onClick={onCancel}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#fff",
          borderRadius: 12,
          maxWidth: 720,
          width: "100%",
          maxHeight: "90vh",
          overflowY: "auto",
          boxShadow: "0 25px 50px -12px rgba(0,0,0,0.25)",
        }}
      >
        <header
          style={{
            padding: "16px 20px",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            alignItems: "center",
            gap: 8,
          }}
        >
          <span style={{ fontSize: 22 }}>⚠️</span>
          <h2
            id="quality-gate-title"
            style={{
              margin: 0,
              fontSize: 18,
              color: "#0f172a",
              fontWeight: 700,
            }}
          >
            Run TIA on a schedule with critical quality issues?
          </h2>
        </header>

        <div style={{ padding: 20 }}>
          <p style={{ margin: "0 0 12px", fontSize: 14, color: "#1f2937" }}>
            Your schedule has{" "}
            <strong>
              {criticalIssues.length} critical
              {criticalIssues.length === 1 ? " issue" : " issues"}
            </strong>{" "}
            that will make TIA results unreliable for an EOT claim. Tribunal
            and DAB panels routinely reject TIA submissions built on
            poorly-linked baselines.
          </p>

          <ScheduleQualityPanel
            projectId={projectId}
            apiBaseUrl={apiBaseUrl}
            initialReport={report}
            compact
          />

          <div
            style={{
              marginTop: 16,
              padding: 12,
              background: "#fffbeb",
              border: "1px solid #fde68a",
              borderRadius: 8,
              fontSize: 13,
              color: "#92400e",
            }}
          >
            <strong>Recommended:</strong> close this dialog, fix the issues
            above (the auto-fix button can handle open ends in one click),
            then run TIA. Running on an unreliable baseline can void the
            claim.
          </div>
        </div>

        <footer
          style={{
            padding: "12px 20px",
            borderTop: "1px solid #e2e8f0",
            display: "flex",
            justifyContent: "flex-end",
            gap: 8,
            background: "#f8fafc",
          }}
        >
          <button onClick={onCancel} style={ghostButton}>
            Cancel
          </button>
          <button onClick={onViewReport} style={secondaryButton}>
            View full report
          </button>
          <button onClick={onProceed} style={dangerButton}>
            Run TIA anyway
          </button>
        </footer>
      </div>
    </div>
  );
}

const ghostButton: React.CSSProperties = {
  padding: "8px 14px",
  background: "transparent",
  border: "1px solid #cbd5e1",
  borderRadius: 6,
  fontSize: 13,
  fontWeight: 500,
  cursor: "pointer",
  color: "#0f172a",
};

const secondaryButton: React.CSSProperties = {
  padding: "8px 14px",
  background: "#fff",
  border: "1px solid #0f172a",
  borderRadius: 6,
  fontSize: 13,
  fontWeight: 600,
  cursor: "pointer",
  color: "#0f172a",
};

const dangerButton: React.CSSProperties = {
  padding: "8px 14px",
  background: "#dc2626",
  border: "1px solid #dc2626",
  borderRadius: 6,
  fontSize: 13,
  fontWeight: 600,
  cursor: "pointer",
  color: "#fff",
};

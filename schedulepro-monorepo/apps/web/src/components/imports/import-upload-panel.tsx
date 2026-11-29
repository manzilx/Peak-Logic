"use client";

import { useRef, useState, useTransition } from "react";
import { Button } from "@schedulepro/ui";
import {
  listImportJobsAction,
  createImportJobAction,
  deleteImportJobAction,
} from "../../app/(workspace)/projects/[projectId]/imports/actions";
import { MAX_IMPORT_FILE_BYTES } from "@schedulepro/contracts";
import type { XerImportSummary } from "@schedulepro/contracts";

interface ImportJobRow {
  id: string;
  format: string;
  status: string;
  fileName: string;
  activitiesCreated: number;
  errorLog?: string | null;
  summary?: XerImportSummary | null;
  createdAt: string;
}

const WEEKDAYS: Array<[string, number]> = [
  ["Mon", 1],
  ["Tue", 2],
  ["Wed", 4],
  ["Thu", 8],
  ["Fri", 16],
  ["Sat", 32],
  ["Sun", 64],
];

function formatWorkDays(mask: number): string {
  if (mask === 127) return "Every day";
  if (mask === 31) return "Mon\u2013Fri";
  if (mask === 63) return "Mon\u2013Sat";
  const days = WEEKDAYS.filter(([, bit]) => (mask & bit) !== 0).map(([d]) => d);
  return days.length > 0 ? days.join(", ") : "None";
}

const summaryTextStyle = { margin: "0.25rem 0 0", fontSize: "0.85rem" } as const;
const summaryCellStyle = { padding: "2px 10px 2px 0", textAlign: "left" } as const;

function SummaryList({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  const list = (
    <ul className="muted" style={{ margin: "0.25rem 0 0", paddingLeft: "1.25rem", fontSize: "0.8rem" }}>
      {items.map((item, i) => (
        <li key={i}>{item}</li>
      ))}
    </ul>
  );
  return (
    <div style={{ marginTop: "0.5rem" }}>
      {items.length > 5 ? (
        <details>
          <summary style={{ fontSize: "0.8rem", fontWeight: 600, cursor: "pointer" }}>
            {title} ({items.length})
          </summary>
          {list}
        </details>
      ) : (
        <>
          <div style={{ fontSize: "0.8rem", fontWeight: 600 }}>{title}</div>
          {list}
        </>
      )}
    </div>
  );
}

function formatHours(hours: number): string {
  return String(Math.round(hours * 100) / 100);
}

function XerSummary({ summary }: { summary: XerImportSummary }) {
  const { durations, finish, dataDate, critical, relationships, progress, constraints } = summary;
  const finishAmber = finish.deltaCalendarDays !== null && Math.abs(finish.deltaCalendarDays) > 7;
  const notModelled = Object.entries(constraints.notModelled);
  const showDataDate =
    dataDate.p6 !== null && dataDate.engineDerived !== null && dataDate.p6 !== dataDate.engineDerived;
  return (
    <div style={{ marginTop: "0.75rem", borderTop: "1px solid #e2e8f0", paddingTop: "0.5rem" }}>
      <p style={{ margin: 0, fontSize: "0.85rem" }}>
        Created project{" "}
        <a href={`/projects/${summary.project.id}/dashboard`}>
          <strong>{summary.project.name}</strong>
        </a>
      </p>

      {summary.calendars.length > 0 && (
        <table style={{ marginTop: "0.5rem", fontSize: "0.8rem", borderCollapse: "collapse" }}>
          <thead>
            <tr>
              <th style={summaryCellStyle}>Calendar</th>
              <th style={summaryCellStyle}>Working days</th>
              <th style={summaryCellStyle}>h/day</th>
              <th style={summaryCellStyle}>Default</th>
              <th style={summaryCellStyle}>Activities</th>
              <th style={summaryCellStyle}>Holidays</th>
              <th style={summaryCellStyle} />
            </tr>
          </thead>
          <tbody>
            {summary.calendars.map((cal, i) => (
              <tr key={`${cal.name}-${i}`}>
                <td style={summaryCellStyle}>{cal.name}</td>
                <td style={summaryCellStyle}>{formatWorkDays(cal.workDays)}</td>
                <td style={summaryCellStyle}>{formatHours(cal.hoursPerDay)}</td>
                <td style={summaryCellStyle}>{cal.isDefault ? "Default" : ""}</td>
                <td style={summaryCellStyle}>{cal.activityCount}</td>
                <td style={summaryCellStyle}>{cal.holidayCount}</td>
                <td style={summaryCellStyle}>
                  {cal.source === "assumed" && <span className="status-badge">assumed</span>}
                  {cal.source === "hours_inferred" && <span className="status-badge">inferred</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <p style={summaryTextStyle}>
        Durations: {durations.changedVsLegacyRule} of {durations.activities} differ from the
        previous &divide;8.5 rule ({durations.legacyTotalDays} d &rarr; {durations.importedTotalDays} d total)
      </p>
      <p
        style={{
          ...summaryTextStyle,
          ...(finishAmber ? { color: "#b45309", background: "#fef3c7", padding: "2px 6px", borderRadius: 4 } : {}),
        }}
      >
        Finish: engine {finish.engine ?? "n/a"} vs P6 {finish.p6 ?? "n/a"}
        {finish.deltaCalendarDays !== null &&
          ` (${finish.deltaCalendarDays > 0 ? "+" : finish.deltaCalendarDays < 0 ? "\u2212" : "\u00b1"}${Math.abs(finish.deltaCalendarDays)} calendar days)`}
      </p>
      {showDataDate && (
        <p style={summaryTextStyle}>
          Data date: P6 {dataDate.p6}, engine schedules remaining work from {dataDate.engineDerived}
        </p>
      )}
      <p style={summaryTextStyle}>
        Critical activities: P6 {critical.p6}, engine {critical.engine}
      </p>
      <p style={summaryTextStyle}>
        Relationships: {relationships.imported} imported
        {relationships.dropped > 0 && `, ${relationships.dropped} dropped`}
        {relationships.duplicatesCollapsed > 0 && `, ${relationships.duplicatesCollapsed} duplicates collapsed`}
        {relationships.lagsApproximated > 0 && `, ${relationships.lagsApproximated} lags approximated`}
        {` (lag calendar: ${relationships.lagCalendar})`}
      </p>
      <p style={summaryTextStyle}>
        Progress: {progress.complete} complete, {progress.inProgress} in progress, {progress.notStarted} not started
        {progress.statusCorrectedFromDates > 0 &&
          `, status corrected from actual dates: ${progress.statusCorrectedFromDates}`}
        {progress.remainingExceedsOriginal > 0 &&
          `; ${progress.remainingExceedsOriginal} with P6 remaining longer than original (engine uses the original duration)`}
      </p>
      <p style={summaryTextStyle}>
        Constraints: {constraints.imported} imported, {constraints.honoured} honoured
        {notModelled.length > 0 &&
          `, not modelled: ${notModelled.map(([type, n]) => `${type}: ${n}`).join(", ")}`}
        {constraints.secondaryIgnored > 0 && `, ${constraints.secondaryIgnored} secondary constraints ignored`}
      </p>

      <SummaryList title="Unsupported" items={summary.unsupported} />
      <SummaryList title="Warnings" items={summary.warnings} />
    </div>
  );
}

interface ImportUploadPanelProps {
  projectId: string;
  initialJobs: ImportJobRow[];
}

export function ImportUploadPanel({
  projectId,
  initialJobs,
}: ImportUploadPanelProps) {
  const [jobs, setJobs] = useState(initialJobs);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const fileInputRef = useRef<HTMLInputElement>(null);

  async function refresh() {
    try {
      const nextJobs = await listImportJobsAction(projectId);
      setJobs(nextJobs);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to refresh");
    }
  }

  async function handleFileUpload(file: File) {
    setUploading(true);
    setError(null);

    try {
      // Determine format from extension
      const ext = file.name.split(".").pop()?.toLowerCase();
      let format: "csv" | "xer" | "xlsx";
      if (ext === "csv") format = "csv";
      else if (ext === "xer") format = "xer";
      else if (ext === "xlsx") format = "xlsx";
      else if (ext === "xls") {
        setError(
          "Legacy .xls is not supported — save as .xlsx (File > Save As > Excel Workbook) and upload that."
        );
        setUploading(false);
        return;
      } else {
        setError(`Unsupported file format: .${ext}. Use CSV, XLSX, or XER.`);
        setUploading(false);
        return;
      }

      if (file.size > MAX_IMPORT_FILE_BYTES) {
        setError(
          `File is ${(file.size / (1024 * 1024)).toFixed(1)} MB — the import limit is ${MAX_IMPORT_FILE_BYTES / (1024 * 1024)} MB.`
        );
        setUploading(false);
        return;
      }

      // Read file as base64 and send inline. Encode in 32KB chunks —
      // spreading the whole byte array into String.fromCharCode blows
      // the argument limit on files beyond ~100KB (real XER files are
      // multi-MB).
      const arrayBuffer = await file.arrayBuffer();
      const bytes = new Uint8Array(arrayBuffer);
      let binary = "";
      const chunkSize = 0x8000;
      for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
      }
      const base64 = btoa(binary);

      await createImportJobAction({
        projectId,
        format,
        fileName: file.name,
        fileContent: base64,
      });

      await refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Upload failed";
      if (msg.includes("404")) {
        setError("Project not found — it may have been deleted. Return to the home page and select a valid project.");
      } else {
        setError(msg);
      }
    } finally {
      setUploading(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    }
  }

  function onFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) {
      void handleFileUpload(file);
    }
  }

  async function handleDelete(job: ImportJobRow) {
    // Deletion is irreversible (no soft delete on the backend), so
    // confirm first — mirrors the delay-event delete flow.
    if (
      typeof window !== "undefined" &&
      !window.confirm(
        `Delete import "${job.fileName}"? This removes the uploaded file and import record. Activities already created by this import are kept.`
      )
    ) {
      return;
    }
    setDeletingId(job.id);
    try {
      await deleteImportJobAction(job.id);
      setJobs((prev) => prev.filter((j) => j.id !== job.id));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to delete import");
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <>
      {/* Upload controls */}
      <div className="card" style={{ marginBottom: "1.25rem" }}>
        <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
          <h3 style={{ margin: 0 }}>Upload Schedule File</h3>
          <p className="muted" style={{ margin: 0, fontSize: "0.85rem" }}>
            Supported formats: CSV, XLSX (Excel), XER (Primavera P6)
          </p>
          <div style={{ display: "flex", gap: "0.75rem", alignItems: "center" }}>
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,.xer,.xlsx"
              onChange={onFileChange}
              style={{ display: "none" }}
              id="import-file-input"
            />
            <Button
              disabled={uploading || isPending}
              onClick={() => fileInputRef.current?.click()}
            >
              {uploading ? "Uploading..." : "Choose File & Import"}
            </Button>
            <Button
              disabled={isPending}
              onClick={() => {
                startTransition(() => {
                  void refresh();
                });
              }}
              style={{ background: "#ffffff", color: "#0f172a", border: "1px solid #e2e8f0" }}
            >
              Refresh
            </Button>
          </div>
        </div>
      </div>

      {error && <p className="error-text" style={{ marginBottom: "1rem" }}>{error}</p>}

      {/* Job list */}
      {jobs.length === 0 ? (
        <div className="empty-state">
          <h3>No imports yet</h3>
          <p>
            Import schedules from XER (Primavera P6), XLSX, or CSV files
            using the upload button above.
          </p>
        </div>
      ) : (
        <div>
          {jobs.map((job) => (
            <div key={job.id} className="import-card">
              <div className="import-header">
                <div className="stack-tight">
                  <strong>{job.fileName}</strong>
                  <span className="muted">
                    Format: {job.format.toUpperCase()} &middot;{" "}
                    {new Date(job.createdAt).toLocaleString()}
                  </span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                  <span className="status-badge">{job.status}</span>
                  <button
                    type="button"
                    onClick={() => void handleDelete(job)}
                    disabled={deletingId === job.id}
                    style={{
                      border: "1px solid #fecaca",
                      background: "#ffffff",
                      color: "#b91c1c",
                      cursor: "pointer",
                      fontSize: 12,
                      fontWeight: 600,
                      padding: "4px 10px",
                      borderRadius: 6,
                    }}
                    title="Delete import"
                  >
                    {deletingId === job.id ? "Deleting..." : "Delete"}
                  </button>
                </div>
              </div>
              {job.status === "completed" && (
                <p style={{ margin: "0.5rem 0 0", fontSize: "0.85rem" }}>
                  Created <strong>{job.activitiesCreated}</strong> activities
                </p>
              )}
              {job.status === "completed" && job.summary && <XerSummary summary={job.summary} />}
              {job.errorLog && (
                <p className="error-text" style={{ marginTop: "0.5rem" }}>
                  {job.errorLog}
                </p>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

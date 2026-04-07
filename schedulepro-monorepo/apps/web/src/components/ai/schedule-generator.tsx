"use client";

import { useState, useCallback } from "react";
import {
  PROJECT_TYPES,
  type ProjectTypeDefinition,
  type ScopePackageOption,
} from "../../lib/schedule-generator/project-types";

// ── Types ──────────────────────────────────────

interface ScopeState {
  included: boolean;
  customerScope: boolean;
}

interface WbsItem {
  code: string;
  name: string;
  parent_code: string | null;
}

interface ActivityItem {
  code: string;
  name: string;
  wbs_code: string;
  duration: number;
  activity_type: string;
}

interface DependencyItem {
  predecessor_code: string;
  successor_code: string;
  dep_type: string;
  lag: number;
}

interface GeneratedSchedule {
  project_name: string;
  project_type: string;
  wbs: WbsItem[];
  activities: ActivityItem[];
  dependencies: DependencyItem[];
  total_activities: number;
  total_dependencies: number;
}

type Step = 1 | 2 | 3 | 4;

interface Props {
  projectId: string;
  engineBaseUrl: string;
  apiBaseUrl: string;
  onSaved?: () => void;
}

// ── Component ──────────────────────────────────

export function ScheduleGenerator({
  projectId,
  engineBaseUrl,
  apiBaseUrl,
  onSaved,
}: Props) {
  const [step, setStep] = useState<Step>(1);
  const [selectedType, setSelectedType] =
    useState<ProjectTypeDefinition | null>(null);
  const [projectName, setProjectName] = useState("");
  const [durationMonths, setDurationMonths] = useState(36);
  const [notes, setNotes] = useState("");
  const [scopeStates, setScopeStates] = useState<
    Record<string, ScopeState>
  >({});

  const [generating, setGenerating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [generated, setGenerated] = useState<GeneratedSchedule | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saveResult, setSaveResult] = useState<{
    wbsCreated: number;
    activitiesCreated: number;
    dependenciesCreated: number;
  } | null>(null);

  // ── Step 1: Select project type ──

  const handleSelectType = useCallback(
    (pt: ProjectTypeDefinition) => {
      setSelectedType(pt);
      setDurationMonths(pt.defaultDurationMonths);
      if (!projectName) {
        setProjectName(pt.name + " Project");
      }
      const states: Record<string, ScopeState> = {};
      for (const sp of pt.scopePackages) {
        states[sp.id] = {
          included: sp.defaultIncluded,
          customerScope: false,
        };
      }
      setScopeStates(states);
      setStep(2);
    },
    [projectName]
  );

  // ── Step 2: Configure scope ──

  const toggleIncluded = (id: string) => {
    setScopeStates((prev) => ({
      ...prev,
      [id]: {
        ...prev[id],
        included: !prev[id].included,
        customerScope: false,
      },
    }));
  };

  const toggleCustomerScope = (id: string) => {
    setScopeStates((prev) => ({
      ...prev,
      [id]: {
        ...prev[id],
        customerScope: !prev[id].customerScope,
        included: prev[id].customerScope ? true : prev[id].included,
      },
    }));
  };

  // ── Step 3: Generate with AI ──

  const handleGenerate = useCallback(async () => {
    if (!selectedType) return;
    setGenerating(true);
    setError(null);

    const scopePackages = selectedType.scopePackages.map((sp) => ({
      name: sp.name,
      included: scopeStates[sp.id]?.included ?? sp.defaultIncluded,
      customer_scope: scopeStates[sp.id]?.customerScope ?? false,
    }));

    try {
      const res = await fetch(`${engineBaseUrl}/ai/generate-schedule`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project_type: selectedType.id,
          project_name: projectName,
          scope_packages: scopePackages,
          duration_months: durationMonths,
          notes,
        }),
      });

      if (!res.ok) {
        const errBody = await res.text();
        throw new Error(
          `Generation failed (${res.status}): ${errBody}`
        );
      }

      const data: GeneratedSchedule = await res.json();
      setGenerated(data);
      setStep(4);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Schedule generation failed"
      );
    } finally {
      setGenerating(false);
    }
  }, [
    selectedType,
    scopeStates,
    projectName,
    durationMonths,
    notes,
    engineBaseUrl,
  ]);

  // ── Step 4: Save to project ──

  const handleSave = useCallback(async () => {
    if (!generated) return;
    setSaving(true);
    setError(null);

    try {
      const res = await fetch(`${apiBaseUrl}/activities/bulk-import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId,
          wbs: generated.wbs.map((w) => ({
            code: w.code,
            name: w.name,
            parentCode: w.parent_code,
          })),
          activities: generated.activities.map((a) => ({
            code: a.code,
            name: a.name,
            wbsCode: a.wbs_code,
            duration: a.duration,
            activityType: a.activity_type,
          })),
          dependencies: generated.dependencies.map((d) => ({
            predecessorCode: d.predecessor_code,
            successorCode: d.successor_code,
            type: d.dep_type,
            lag: d.lag,
          })),
        }),
      });

      if (!res.ok) {
        const errBody = await res.text();
        throw new Error(`Save failed (${res.status}): ${errBody}`);
      }

      const result = await res.json();
      setSaveResult(result);
      onSaved?.();
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Failed to save schedule"
      );
    } finally {
      setSaving(false);
    }
  }, [generated, apiBaseUrl, projectId, onSaved]);

  // ── Render ───────────────────────────────────

  return (
    <div>
      {/* Step indicator */}
      <div
        style={{
          display: "flex",
          gap: 8,
          marginBottom: 24,
          fontSize: 13,
        }}
      >
        {(
          [
            [1, "Project Type"],
            [2, "Scope Config"],
            [3, "Generate"],
            [4, "Review & Save"],
          ] as [number, string][]
        ).map(([n, label]) => (
          <div
            key={n}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            <span
              style={{
                width: 24,
                height: 24,
                borderRadius: "50%",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: 12,
                fontWeight: 700,
                background:
                  step >= n ? "#0f766e" : "#e2e8f0",
                color: step >= n ? "#fff" : "#94a3b8",
              }}
            >
              {n}
            </span>
            <span
              style={{
                fontWeight: step === n ? 700 : 400,
                color:
                  step === n ? "#0f172a" : "#64748b",
              }}
            >
              {label}
            </span>
            {n < 4 && (
              <span
                style={{
                  margin: "0 4px",
                  color: "#cbd5e1",
                }}
              >
                &rarr;
              </span>
            )}
          </div>
        ))}
      </div>

      {error && (
        <div
          className="card"
          style={{
            background: "#fef2f2",
            border: "1px solid #fecaca",
            marginBottom: 16,
          }}
        >
          <p style={{ color: "#dc2626", margin: 0 }}>{error}</p>
        </div>
      )}

      {/* ── Step 1: Project Type ── */}
      {step === 1 && (
        <div
          style={{
            display: "grid",
            gridTemplateColumns:
              "repeat(auto-fill, minmax(280px, 1fr))",
            gap: 12,
          }}
        >
          {PROJECT_TYPES.map((pt) => (
            <button
              key={pt.id}
              onClick={() => handleSelectType(pt)}
              type="button"
              style={{
                background: "#fff",
                border: "1px solid #e2e8f0",
                borderRadius: 8,
                padding: 16,
                textAlign: "left",
                cursor: "pointer",
                transition: "border-color 0.15s, box-shadow 0.15s",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = "#0f766e";
                e.currentTarget.style.boxShadow =
                  "0 0 0 2px rgba(15,118,110,0.1)";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = "#e2e8f0";
                e.currentTarget.style.boxShadow = "none";
              }}
            >
              <p
                style={{
                  fontWeight: 700,
                  fontSize: 14,
                  margin: 0,
                  color: "#0f172a",
                }}
              >
                {pt.name}
              </p>
              <p
                style={{
                  fontSize: 12,
                  color: "#64748b",
                  margin: "6px 0 0",
                }}
              >
                {pt.description}
              </p>
              <p
                style={{
                  fontSize: 11,
                  color: "#94a3b8",
                  margin: "8px 0 0",
                }}
              >
                {pt.scopePackages.length} scope packages
                &middot; ~{pt.defaultDurationMonths} months
              </p>
            </button>
          ))}
        </div>
      )}

      {/* ── Step 2: Scope Config ── */}
      {step === 2 && selectedType && (
        <div>
          <div
            className="card"
            style={{ marginBottom: 16, padding: 16 }}
          >
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr",
                gap: 16,
              }}
            >
              <div>
                <label
                  style={{
                    display: "block",
                    fontSize: 12,
                    fontWeight: 600,
                    marginBottom: 4,
                    color: "#64748b",
                  }}
                >
                  Project Name
                </label>
                <input
                  value={projectName}
                  onChange={(e) =>
                    setProjectName(e.target.value)
                  }
                  style={{
                    width: "100%",
                    padding: "8px 12px",
                    border: "1px solid #e2e8f0",
                    borderRadius: 6,
                    fontSize: 14,
                  }}
                />
              </div>
              <div>
                <label
                  style={{
                    display: "block",
                    fontSize: 12,
                    fontWeight: 600,
                    marginBottom: 4,
                    color: "#64748b",
                  }}
                >
                  Duration (months)
                </label>
                <input
                  type="number"
                  value={durationMonths}
                  onChange={(e) =>
                    setDurationMonths(
                      Number(e.target.value) || 12
                    )
                  }
                  min={3}
                  max={120}
                  style={{
                    width: "100%",
                    padding: "8px 12px",
                    border: "1px solid #e2e8f0",
                    borderRadius: 6,
                    fontSize: 14,
                  }}
                />
              </div>
            </div>
            <div style={{ marginTop: 12 }}>
              <label
                style={{
                  display: "block",
                  fontSize: 12,
                  fontWeight: 600,
                  marginBottom: 4,
                  color: "#64748b",
                }}
              >
                Additional Notes (optional)
              </label>
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={2}
                placeholder="e.g., 2-unit configuration, specific site conditions..."
                style={{
                  width: "100%",
                  padding: "8px 12px",
                  border: "1px solid #e2e8f0",
                  borderRadius: 6,
                  fontSize: 13,
                  resize: "vertical",
                }}
              />
            </div>
          </div>

          <div className="card" style={{ padding: 16 }}>
            <h3
              style={{
                margin: "0 0 12px",
                fontSize: 14,
              }}
            >
              Scope Packages — {selectedType.name}
            </h3>
            <table
              className="data-table"
              style={{ width: "100%" }}
            >
              <thead>
                <tr>
                  <th style={{ width: 40 }}>Include</th>
                  <th>Package</th>
                  <th style={{ width: 140 }}>
                    Customer Scope
                  </th>
                </tr>
              </thead>
              <tbody>
                {selectedType.scopePackages.map(
                  (sp: ScopePackageOption) => {
                    const st = scopeStates[sp.id];
                    return (
                      <tr key={sp.id}>
                        <td style={{ textAlign: "center" }}>
                          <input
                            type="checkbox"
                            checked={st?.included ?? true}
                            onChange={() =>
                              toggleIncluded(sp.id)
                            }
                            style={{ accentColor: "#0f766e" }}
                          />
                        </td>
                        <td>{sp.name}</td>
                        <td style={{ textAlign: "center" }}>
                          {sp.canBeCustomerScope ? (
                            <label
                              style={{
                                display: "flex",
                                alignItems: "center",
                                gap: 4,
                                fontSize: 12,
                                color: st?.customerScope
                                  ? "#d97706"
                                  : "#94a3b8",
                                cursor: "pointer",
                                justifyContent: "center",
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={
                                  st?.customerScope ?? false
                                }
                                onChange={() =>
                                  toggleCustomerScope(sp.id)
                                }
                                style={{
                                  accentColor: "#d97706",
                                }}
                              />
                              On Customer
                            </label>
                          ) : (
                            <span
                              style={{
                                fontSize: 11,
                                color: "#cbd5e1",
                              }}
                            >
                              N/A
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  }
                )}
              </tbody>
            </table>
          </div>

          <div
            style={{
              display: "flex",
              gap: 8,
              marginTop: 16,
            }}
          >
            <button
              onClick={() => setStep(1)}
              type="button"
              style={{
                padding: "8px 20px",
                border: "1px solid #e2e8f0",
                borderRadius: 6,
                background: "#fff",
                cursor: "pointer",
                fontSize: 13,
              }}
            >
              Back
            </button>
            <button
              onClick={() => setStep(3)}
              type="button"
              style={{
                padding: "8px 20px",
                border: "none",
                borderRadius: 6,
                background: "#0f766e",
                color: "#fff",
                fontWeight: 600,
                cursor: "pointer",
                fontSize: 13,
              }}
            >
              Next: Generate Schedule
            </button>
          </div>
        </div>
      )}

      {/* ── Step 3: Generate ── */}
      {step === 3 && selectedType && (
        <div className="card" style={{ padding: 24, textAlign: "center" }}>
          <h3
            style={{ marginTop: 0, fontSize: 16 }}
          >
            Generate CPM Schedule
          </h3>
          <p style={{ color: "#64748b", fontSize: 13 }}>
            <strong>{projectName}</strong> &middot;{" "}
            {selectedType.name} &middot; {durationMonths} months
          </p>
          <p style={{ color: "#64748b", fontSize: 12, marginBottom: 20 }}>
            {Object.values(scopeStates).filter(
              (s) => s.included
            ).length}{" "}
            scope packages included
            {Object.values(scopeStates).filter(
              (s) => s.customerScope
            ).length > 0 &&
              `, ${
                Object.values(scopeStates).filter(
                  (s) => s.customerScope
                ).length
              } on customer scope`}
          </p>

          {!generating && !generated && (
            <div style={{ display: "flex", gap: 8, justifyContent: "center" }}>
              <button
                onClick={() => setStep(2)}
                type="button"
                style={{
                  padding: "10px 24px",
                  border: "1px solid #e2e8f0",
                  borderRadius: 6,
                  background: "#fff",
                  cursor: "pointer",
                  fontSize: 13,
                }}
              >
                Back
              </button>
              <button
                onClick={handleGenerate}
                type="button"
                style={{
                  padding: "10px 32px",
                  border: "none",
                  borderRadius: 6,
                  background: "#0f766e",
                  color: "#fff",
                  fontWeight: 700,
                  cursor: "pointer",
                  fontSize: 14,
                }}
              >
                Generate with Grok AI
              </button>
            </div>
          )}

          {generating && (
            <div>
              <div
                style={{
                  width: 36,
                  height: 36,
                  border: "3px solid #e2e8f0",
                  borderTopColor: "#0f766e",
                  borderRadius: "50%",
                  animation: "spin 0.8s linear infinite",
                  margin: "0 auto 12px",
                }}
              />
              <p
                style={{
                  color: "#64748b",
                  fontSize: 13,
                }}
              >
                Grok is generating your schedule... This may take 15-30 seconds.
              </p>
              <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
            </div>
          )}
        </div>
      )}

      {/* ── Step 4: Review & Save ── */}
      {step === 4 && generated && (
        <div>
          {saveResult ? (
            <div
              className="card"
              style={{
                background: "#f0fdf4",
                border: "1px solid #bbf7d0",
                padding: 20,
                textAlign: "center",
                marginBottom: 16,
              }}
            >
              <p
                style={{
                  fontWeight: 700,
                  color: "#16a34a",
                  fontSize: 15,
                  margin: 0,
                }}
              >
                Schedule saved successfully!
              </p>
              <p
                style={{
                  color: "#64748b",
                  fontSize: 13,
                  marginTop: 8,
                }}
              >
                {saveResult.wbsCreated} WBS nodes,{" "}
                {saveResult.activitiesCreated} activities,{" "}
                {saveResult.dependenciesCreated} dependencies
              </p>
            </div>
          ) : (
            <>
              <div
                className="stat-grid"
                style={{ marginBottom: 16 }}
              >
                <div className="stat-card">
                  <p className="stat-label">WBS Nodes</p>
                  <p className="stat-value">
                    {generated.wbs.length}
                  </p>
                </div>
                <div className="stat-card">
                  <p className="stat-label">Activities</p>
                  <p className="stat-value">
                    {generated.total_activities}
                  </p>
                </div>
                <div className="stat-card">
                  <p className="stat-label">Dependencies</p>
                  <p className="stat-value">
                    {generated.total_dependencies}
                  </p>
                </div>
                <div className="stat-card">
                  <p className="stat-label">Milestones</p>
                  <p className="stat-value">
                    {
                      generated.activities.filter(
                        (a) =>
                          a.activity_type === "milestone"
                      ).length
                    }
                  </p>
                </div>
              </div>

              {/* WBS preview */}
              <div
                className="card"
                style={{
                  marginBottom: 16,
                  maxHeight: 300,
                  overflow: "auto",
                }}
              >
                <h3 style={{ margin: "0 0 8px", fontSize: 14 }}>
                  WBS Structure
                </h3>
                <table
                  className="data-table"
                  style={{ width: "100%", fontSize: 12 }}
                >
                  <thead>
                    <tr>
                      <th>Code</th>
                      <th>Name</th>
                      <th>Parent</th>
                    </tr>
                  </thead>
                  <tbody>
                    {generated.wbs.map((w) => (
                      <tr key={w.code}>
                        <td>
                          <code>{w.code}</code>
                        </td>
                        <td>{w.name}</td>
                        <td className="muted">
                          {w.parent_code ?? "-"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Activities preview */}
              <div
                className="card"
                style={{
                  marginBottom: 16,
                  maxHeight: 400,
                  overflow: "auto",
                }}
              >
                <h3 style={{ margin: "0 0 8px", fontSize: 14 }}>
                  Activities ({generated.total_activities})
                </h3>
                <table
                  className="data-table"
                  style={{ width: "100%", fontSize: 12 }}
                >
                  <thead>
                    <tr>
                      <th>Code</th>
                      <th>Name</th>
                      <th>WBS</th>
                      <th>Duration</th>
                      <th>Type</th>
                    </tr>
                  </thead>
                  <tbody>
                    {generated.activities.map((a) => (
                      <tr key={a.code}>
                        <td>
                          <code>{a.code}</code>
                        </td>
                        <td>{a.name}</td>
                        <td className="muted">
                          {a.wbs_code}
                        </td>
                        <td>{a.duration}d</td>
                        <td>
                          <span
                            className="status-badge"
                            style={
                              a.activity_type === "milestone"
                                ? {
                                    background: "#f0fdf4",
                                    color: "#16a34a",
                                  }
                                : {}
                            }
                          >
                            {a.activity_type}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div
                style={{
                  display: "flex",
                  gap: 8,
                  marginTop: 16,
                }}
              >
                <button
                  onClick={() => {
                    setGenerated(null);
                    setStep(3);
                  }}
                  type="button"
                  style={{
                    padding: "8px 20px",
                    border: "1px solid #e2e8f0",
                    borderRadius: 6,
                    background: "#fff",
                    cursor: "pointer",
                    fontSize: 13,
                  }}
                >
                  Regenerate
                </button>
                <button
                  onClick={handleSave}
                  disabled={saving}
                  type="button"
                  style={{
                    padding: "8px 24px",
                    border: "none",
                    borderRadius: 6,
                    background: saving
                      ? "#94a3b8"
                      : "#0f766e",
                    color: "#fff",
                    fontWeight: 700,
                    cursor: saving
                      ? "not-allowed"
                      : "pointer",
                    fontSize: 14,
                  }}
                >
                  {saving
                    ? "Saving..."
                    : `Save to Project (${generated.total_activities} activities)`}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

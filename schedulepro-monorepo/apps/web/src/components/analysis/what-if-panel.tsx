"use client";

import { useMemo, useState } from "react";
import { Button } from "@schedulepro/ui";
import { runWhatIfScenarioAction } from "../../app/(workspace)/projects/[projectId]/what-if/actions";
import type { WhatIfChange } from "../../lib/what-if/engine-scenario";

interface Activity {
  id: string;
  code: string;
  name: string;
  duration: number;
  totalFloat: number | null;
  isCritical: boolean;
  status: string;
  earlyStart: string | null;
  earlyFinish: string | null;
  plannedStart: string | null;
  plannedFinish: string | null;
  actualStart: string | null;
  actualFinish: string | null;
  percentComplete: number;
}

interface ScenarioResult {
  name: string;
  changes: { activityCode: string; field: string; from: string; to: string }[];
  originalFinish: string;
  newFinish: string;
  deltaDays: number;
  criticalPathChanged: boolean;
  impactedActivities: number;
  warnings: string[];
  dataDate: string | null;
}

interface WhatIfPanelProps {
  projectId: string;
  apiBaseUrl: string;
  initialActivities: Activity[];
}

export function WhatIfPanel({
  projectId,
  initialActivities,
}: WhatIfPanelProps) {
  const [activities] = useState(initialActivities);
  const [selectedActivity, setSelectedActivity] = useState("");
  const [changeType, setChangeType] = useState<"delay" | "duration">("delay");
  const [delayDays, setDelayDays] = useState(5);
  const [newDuration, setNewDuration] = useState(1);
  const [scenarios, setScenarios] = useState<ScenarioResult[]>([]);
  const [isComputing, setIsComputing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedAct = activities.find((a) => a.id === selectedActivity);

  // Everything not complete can be changed; the engine handles progress.
  const selectableActivities = useMemo(
    () =>
      activities.filter(
        (a) => a.status.toUpperCase() !== "COMPLETE" && !a.actualFinish
      ),
    [activities]
  );

  const latestOriginalFinish = scenarios[0]?.originalFinish ?? null;
  const durationDisabled = !selectedAct || selectedAct.duration === 0;
  const valueBelowMin =
    (changeType === "delay" ? delayDays : newDuration) < 1;

  async function runScenario() {
    if (!selectedAct) return;
    setIsComputing(true);
    setError(null);

    try {
      const change: WhatIfChange =
        changeType === "delay"
          ? {
              kind: "delay",
              activityId: selectedAct.id,
              activityCode: selectedAct.code,
              days: delayDays,
              startDateIso: (
                selectedAct.earlyStart ??
                selectedAct.plannedStart ??
                localToday()
              ).slice(0, 10),
            }
          : {
              kind: "duration",
              activityId: selectedAct.id,
              activityCode: selectedAct.code,
              newDuration,
            };

      const result = await runWhatIfScenarioAction({ projectId, change });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      const r = result.data;

      const changeDesc =
        changeType === "delay"
          ? {
              field: "Start Delay",
              from: "0 days",
              to: `+${delayDays} days`,
            }
          : {
              field: "Duration",
              from: `${selectedAct.duration}d`,
              to: `${newDuration}d`,
            };

      const scenario: ScenarioResult = {
        name: `Scenario ${scenarios.length + 1}: ${selectedAct.code} ${
          changeType === "delay"
            ? `delayed ${delayDays}d`
            : `duration → ${newDuration}d`
        }`,
        changes: [
          {
            activityCode: selectedAct.code,
            ...changeDesc,
          },
        ],
        originalFinish: r.originalFinish,
        newFinish: r.newFinish,
        deltaDays: r.deltaDays,
        criticalPathChanged: r.criticalPathChanged,
        impactedActivities: r.impactedActivities,
        warnings: r.warnings,
        dataDate: r.dataDate,
      };

      setScenarios((prev) => [scenario, ...prev]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Scenario analysis failed");
    } finally {
      setIsComputing(false);
    }
  }

  return (
    <>
      {/* Setup Card */}
      <div className="card" style={{ marginBottom: "1.5rem" }}>
        <h3 style={{ marginBottom: "1rem" }}>Configure Scenario</h3>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: "1rem",
            marginBottom: "1rem",
          }}
        >
          {/* Activity Selector */}
          <div>
            <label
              style={{
                display: "block",
                marginBottom: 4,
                fontWeight: 600,
                fontSize: 13,
              }}
            >
              Activity
            </label>
            <select
              value={selectedActivity}
              onChange={(e) => {
                setSelectedActivity(e.target.value);
                const act = activities.find((a) => a.id === e.target.value);
                if (act) {
                  setNewDuration(act.duration);
                  if (act.duration === 0) setChangeType("delay");
                }
              }}
              style={{
                width: "100%",
                padding: "8px 12px",
                borderRadius: 8,
                border: "1px solid #cbd5e1",
                fontSize: 13,
                background: "#fff",
              }}
            >
              <option value="">Select activity...</option>
              {selectableActivities.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code} — {a.name} ({a.duration}d, engine TF=
                  {a.totalFloat ?? 0}d
                  {a.isCritical ? ", CRITICAL" : ""})
                </option>
              ))}
            </select>
            <div style={{ marginTop: 4, fontSize: 12, color: "#64748b" }}>
              Completed activities cannot be changed. For in-progress work a
              start delay pushes the remaining work.
            </div>
          </div>

          {/* Change Type */}
          <div>
            <label
              style={{
                display: "block",
                marginBottom: 4,
                fontWeight: 600,
                fontSize: 13,
              }}
            >
              Change Type
            </label>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                onClick={() => setChangeType("delay")}
                style={{
                  flex: 1,
                  padding: "8px 16px",
                  borderRadius: 8,
                  border: "1px solid #cbd5e1",
                  background: changeType === "delay" ? "#0f172a" : "#fff",
                  color: changeType === "delay" ? "#fff" : "#0f172a",
                  cursor: "pointer",
                  fontWeight: 600,
                  fontSize: 13,
                }}
              >
                Start Delay
              </button>
              <button
                onClick={() => setChangeType("duration")}
                disabled={durationDisabled}
                style={{
                  flex: 1,
                  padding: "8px 16px",
                  borderRadius: 8,
                  border: "1px solid #cbd5e1",
                  background: changeType === "duration" ? "#0f172a" : "#fff",
                  color: changeType === "duration" ? "#fff" : "#0f172a",
                  cursor: durationDisabled ? "not-allowed" : "pointer",
                  opacity: durationDisabled ? 0.5 : 1,
                  fontWeight: 600,
                  fontSize: 13,
                }}
              >
                Duration Change
              </button>
            </div>
          </div>
        </div>

        {/* Parameters */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr 1fr",
            gap: "1rem",
            alignItems: "end",
          }}
        >
          {changeType === "delay" ? (
            <div>
              <label
                style={{
                  display: "block",
                  marginBottom: 4,
                  fontWeight: 600,
                  fontSize: 13,
                }}
              >
                Delay (days)
              </label>
              <input
                type="number"
                value={delayDays}
                min={1}
                onChange={(e) =>
                  setDelayDays(parseInt(e.target.value, 10) || 0)
                }
                style={{
                  width: "100%",
                  padding: "8px 12px",
                  borderRadius: 8,
                  border: "1px solid #cbd5e1",
                  fontSize: 13,
                }}
              />
            </div>
          ) : (
            <div>
              <label
                style={{
                  display: "block",
                  marginBottom: 4,
                  fontWeight: 600,
                  fontSize: 13,
                }}
              >
                New total duration (days, absolute)
              </label>
              <input
                type="number"
                value={newDuration}
                min={1}
                onChange={(e) =>
                  setNewDuration(parseInt(e.target.value, 10) || 0)
                }
                style={{
                  width: "100%",
                  padding: "8px 12px",
                  borderRadius: 8,
                  border: "1px solid #cbd5e1",
                  fontSize: 13,
                }}
              />
            </div>
          )}

          {/* Selected Activity Info */}
          {selectedAct && (
            <div
              className="card"
              style={{ padding: "8px 12px", background: "#f1f5f9" }}
            >
              <div style={{ fontSize: 12, color: "#64748b" }}>Current</div>
              <div style={{ fontWeight: 600 }}>
                {selectedAct.code}: {selectedAct.duration}d, engine TF=
                {selectedAct.totalFloat ?? 0}d
              </div>
              <div style={{ fontSize: 12 }}>
                {selectedAct.isCritical ? (
                  <span style={{ color: "#dc2626", fontWeight: 600 }}>
                    CRITICAL PATH
                  </span>
                ) : (
                  <span style={{ color: "#16a34a" }}>Non-critical</span>
                )}
              </div>
            </div>
          )}

          <Button
            onClick={() => void runScenario()}
            disabled={!selectedActivity || isComputing || valueBelowMin}
          >
            {isComputing ? "Computing..." : "Run What-If Analysis"}
          </Button>
        </div>

        {error && (
          <p className="error-text" style={{ marginTop: 8 }}>
            {error}
          </p>
        )}
      </div>

      {/* Engine provenance notice */}
      <div
        className="card"
        style={{
          marginBottom: "1.5rem",
          padding: "8px 12px",
          background: "#f1f5f9",
          fontSize: 13,
        }}
      >
        Computed by the scheduling engine on the current schedule
        (progress-aware). Scenarios are not saved.
      </div>

      {/* Baseline Info */}
      <div className="row" style={{ gap: "1rem", marginBottom: "1.5rem" }}>
        <div className="card" style={{ flex: 1, textAlign: "center" }}>
          <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>
            {latestOriginalFinish ?? "—"}
          </div>
          <div className="muted">Current Finish (engine)</div>
        </div>
        <div className="card" style={{ flex: 1, textAlign: "center" }}>
          <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>
            {activities.filter((a) => a.isCritical).length}
          </div>
          <div className="muted">Critical Activities (last engine run)</div>
        </div>
        <div className="card" style={{ flex: 1, textAlign: "center" }}>
          <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>
            {scenarios.length}
          </div>
          <div className="muted">Scenarios Tested</div>
        </div>
      </div>

      {/* Scenario Results */}
      {scenarios.length > 0 && (
        <div className="card" style={{ marginBottom: "1.5rem" }}>
          <h3 style={{ marginBottom: "1rem" }}>Scenario Comparison</h3>
          <table className="data-table">
            <thead>
              <tr>
                <th>Scenario</th>
                <th>Change</th>
                <th>Original Finish</th>
                <th>New Finish</th>
                <th>Impact</th>
                <th>Critical Path</th>
                <th>Impacted</th>
              </tr>
            </thead>
            <tbody>
              {scenarios.map((s, i) => (
                <tr key={i}>
                  <td>
                    <strong>{s.name}</strong>
                    {s.dataDate && (
                      <div style={{ fontSize: 12, color: "#64748b" }}>
                        Data date: {s.dataDate}
                      </div>
                    )}
                    {s.warnings.map((w, k) => (
                      <div key={k} style={{ fontSize: 12, color: "#b45309" }}>
                        {w}
                      </div>
                    ))}
                  </td>
                  <td>
                    {s.changes.map((c, j) => (
                      <div key={j} style={{ fontSize: 12 }}>
                        <code>{c.activityCode}</code> {c.field}: {c.from} →{" "}
                        {c.to}
                      </div>
                    ))}
                  </td>
                  <td>{s.originalFinish}</td>
                  <td>
                    <span
                      style={{
                        fontWeight: 600,
                        color: s.deltaDays > 0 ? "#dc2626" : "#16a34a",
                      }}
                    >
                      {s.newFinish}
                    </span>
                  </td>
                  <td>
                    {s.deltaDays > 0 ? (
                      <span style={{ color: "#dc2626", fontWeight: 700 }}>
                        +{s.deltaDays}d
                      </span>
                    ) : s.deltaDays < 0 ? (
                      <span style={{ color: "#16a34a", fontWeight: 700 }}>
                        {s.deltaDays}d
                      </span>
                    ) : (
                      <span style={{ color: "#16a34a", fontWeight: 700 }}>
                        0d (finish unchanged)
                      </span>
                    )}
                  </td>
                  <td>
                    {s.criticalPathChanged ? (
                      <span
                        className="status-badge"
                        style={{ background: "#fecaca", color: "#dc2626" }}
                      >
                        Changed
                      </span>
                    ) : (
                      <span className="status-badge">Unchanged</span>
                    )}
                  </td>
                  <td>{s.impactedActivities}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

    </>
  );
}

/** Today as YYYY-MM-DD from local date parts (never toISOString()). */
function localToday(): string {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

"use client";

import { useState } from "react";
import { Button } from "@schedulepro/ui";
import { getApiClient } from "../../lib/api/client";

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
}

interface ScenarioResult {
  name: string;
  changes: { activityCode: string; field: string; from: string; to: string }[];
  originalFinish: string;
  newFinish: string;
  deltaDays: number;
  criticalPathChanged: boolean;
  impactedActivities: number;
}

interface WhatIfPanelProps {
  projectId: string;
  apiBaseUrl: string;
  initialActivities: Activity[];
  projectFinish: string | null;
}

export function WhatIfPanel({
  projectId,
  apiBaseUrl,
  initialActivities,
  projectFinish,
}: WhatIfPanelProps) {
  const [activities] = useState(initialActivities);
  const [selectedActivity, setSelectedActivity] = useState("");
  const [changeType, setChangeType] = useState<"delay" | "duration">("delay");
  const [delayDays, setDelayDays] = useState(5);
  const [newDuration, setNewDuration] = useState(0);
  const [scenarios, setScenarios] = useState<ScenarioResult[]>([]);
  const [isComputing, setIsComputing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedAct = activities.find((a) => a.id === selectedActivity);
  const baseline = projectFinish ?? "N/A";

  async function runScenario() {
    if (!selectedAct) return;
    setIsComputing(true);
    setError(null);

    try {
      // Trigger a CPM recompute to get latest baseline
      const api = getApiClient(apiBaseUrl);
      await api.createComputeJob({ projectId, type: "cpm" as "cpm" });

      // Compute the what-if impact
      const tf = selectedAct.totalFloat ?? 0;
      const isCritical = selectedAct.isCritical;
      const actDuration = selectedAct.duration;

      let deltaFromChange = 0;
      let changeDesc: { field: string; from: string; to: string };

      if (changeType === "delay") {
        // A delay on a critical activity pushes the project by (delay - float)
        deltaFromChange = isCritical
          ? delayDays
          : Math.max(0, delayDays - tf);
        changeDesc = {
          field: "Start Delay",
          from: "0 days",
          to: `+${delayDays} days`,
        };
      } else {
        const durationDelta = newDuration - actDuration;
        deltaFromChange = isCritical
          ? Math.max(0, durationDelta)
          : Math.max(0, durationDelta - tf);
        changeDesc = {
          field: "Duration",
          from: `${actDuration}d`,
          to: `${newDuration}d`,
        };
      }

      const originalFinishDate = projectFinish
        ? new Date(projectFinish)
        : new Date();
      const newFinishDate = new Date(originalFinishDate);
      newFinishDate.setDate(newFinishDate.getDate() + deltaFromChange);

      // Count impacted downstream activities
      const impacted = activities.filter((a) => {
        if (!a.earlyStart || !selectedAct.earlyFinish) return false;
        return a.earlyStart >= selectedAct.earlyFinish && a.id !== selectedAct.id;
      }).length;

      const scenario: ScenarioResult = {
        name: `Scenario ${scenarios.length + 1}: ${selectedAct.code} ${changeType === "delay" ? `delayed ${delayDays}d` : `duration → ${newDuration}d`}`,
        changes: [
          {
            activityCode: selectedAct.code,
            ...changeDesc,
          },
        ],
        originalFinish: projectFinish ?? "-",
        newFinish: newFinishDate.toISOString().split("T")[0],
        deltaDays: deltaFromChange,
        criticalPathChanged: deltaFromChange > 0 && !isCritical,
        impactedActivities: impacted,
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

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "1rem", marginBottom: "1rem" }}>
          {/* Activity Selector */}
          <div>
            <label style={{ display: "block", marginBottom: 4, fontWeight: 600, fontSize: 13 }}>
              Activity
            </label>
            <select
              value={selectedActivity}
              onChange={(e) => {
                setSelectedActivity(e.target.value);
                const act = activities.find((a) => a.id === e.target.value);
                if (act) setNewDuration(act.duration);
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
              {activities
                .filter((a) => a.status !== "complete")
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} — {a.name} ({a.duration}d, TF={a.totalFloat ?? 0}d
                    {a.isCritical ? ", CRITICAL" : ""})
                  </option>
                ))}
            </select>
          </div>

          {/* Change Type */}
          <div>
            <label style={{ display: "block", marginBottom: 4, fontWeight: 600, fontSize: 13 }}>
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
                style={{
                  flex: 1,
                  padding: "8px 16px",
                  borderRadius: 8,
                  border: "1px solid #cbd5e1",
                  background: changeType === "duration" ? "#0f172a" : "#fff",
                  color: changeType === "duration" ? "#fff" : "#0f172a",
                  cursor: "pointer",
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
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: "1rem", alignItems: "end" }}>
          {changeType === "delay" ? (
            <div>
              <label style={{ display: "block", marginBottom: 4, fontWeight: 600, fontSize: 13 }}>
                Delay (days)
              </label>
              <input
                type="number"
                value={delayDays}
                min={1}
                onChange={(e) => setDelayDays(parseInt(e.target.value, 10) || 0)}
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
              <label style={{ display: "block", marginBottom: 4, fontWeight: 600, fontSize: 13 }}>
                New Duration (days)
              </label>
              <input
                type="number"
                value={newDuration}
                min={0}
                onChange={(e) => setNewDuration(parseInt(e.target.value, 10) || 0)}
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
            <div className="card" style={{ padding: "8px 12px", background: "#f1f5f9" }}>
              <div style={{ fontSize: 12, color: "#64748b" }}>Current</div>
              <div style={{ fontWeight: 600 }}>
                {selectedAct.code}: {selectedAct.duration}d, TF={selectedAct.totalFloat ?? 0}d
              </div>
              <div style={{ fontSize: 12 }}>
                {selectedAct.isCritical ? (
                  <span style={{ color: "#dc2626", fontWeight: 600 }}>CRITICAL PATH</span>
                ) : (
                  <span style={{ color: "#16a34a" }}>Non-critical</span>
                )}
              </div>
            </div>
          )}

          <Button
            onClick={() => void runScenario()}
            disabled={!selectedActivity || isComputing}
          >
            {isComputing ? "Computing..." : "Run What-If Analysis"}
          </Button>
        </div>

        {error && <p className="error-text" style={{ marginTop: 8 }}>{error}</p>}
      </div>

      {/* Baseline Info */}
      <div className="row" style={{ gap: "1rem", marginBottom: "1.5rem" }}>
        <div className="card" style={{ flex: 1, textAlign: "center" }}>
          <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>{baseline}</div>
          <div className="muted">Current Project Finish</div>
        </div>
        <div className="card" style={{ flex: 1, textAlign: "center" }}>
          <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>
            {activities.filter((a) => a.isCritical).length}
          </div>
          <div className="muted">Critical Activities</div>
        </div>
        <div className="card" style={{ flex: 1, textAlign: "center" }}>
          <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>{scenarios.length}</div>
          <div className="muted">Scenarios Tested</div>
        </div>
      </div>

      {/* Scenario Results */}
      {scenarios.length > 0 && (
        <div className="card">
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
                <th>Impacted Activities</th>
              </tr>
            </thead>
            <tbody>
              {scenarios.map((s, i) => (
                <tr key={i}>
                  <td><strong>{s.name}</strong></td>
                  <td>
                    {s.changes.map((c, j) => (
                      <div key={j} style={{ fontSize: 12 }}>
                        <code>{c.activityCode}</code> {c.field}: {c.from} → {c.to}
                      </div>
                    ))}
                  </td>
                  <td>{s.originalFinish}</td>
                  <td>
                    <span style={{ fontWeight: 600, color: s.deltaDays > 0 ? "#dc2626" : "#16a34a" }}>
                      {s.newFinish}
                    </span>
                  </td>
                  <td>
                    {s.deltaDays > 0 ? (
                      <span style={{ color: "#dc2626", fontWeight: 700 }}>+{s.deltaDays}d</span>
                    ) : (
                      <span style={{ color: "#16a34a", fontWeight: 700 }}>No delay</span>
                    )}
                  </td>
                  <td>
                    {s.criticalPathChanged ? (
                      <span className="status-badge" style={{ background: "#fecaca", color: "#dc2626" }}>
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

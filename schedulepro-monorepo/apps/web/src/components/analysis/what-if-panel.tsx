"use client";

import { useMemo, useState } from "react";
import { Button } from "@schedulepro/ui";
import {
  simulateWhatIf,
  type SimActivity,
  type SimDependency,
} from "../../lib/what-if/simulator";
import {
  DEFAULT_CALENDAR,
  compileCalendar,
  workingDaysBetween,
  type WorkCalendar,
} from "../../lib/what-if/calendar";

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

interface Dependency {
  id: string;
  predecessorId: string;
  successorId: string;
  type: string;
  lagDays: number;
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
  initialDependencies: Dependency[];
  /** Project calendar used for working-day math in the simulator. */
  calendar?: WorkCalendar;
}

export function WhatIfPanel({
  initialActivities,
  initialDependencies,
  calendar,
}: WhatIfPanelProps) {
  const workCalendar: WorkCalendar = calendar ?? DEFAULT_CALENDAR;
  const [activities] = useState(initialActivities);
  const [dependencies] = useState(initialDependencies);
  const [selectedActivity, setSelectedActivity] = useState("");
  const [changeType, setChangeType] = useState<"delay" | "duration">("delay");
  const [delayDays, setDelayDays] = useState(5);
  const [newDuration, setNewDuration] = useState(0);
  const [scenarios, setScenarios] = useState<ScenarioResult[]>([]);
  const [isComputing, setIsComputing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedAct = activities.find((a) => a.id === selectedActivity);

  // The simulator pins any started activity to its actual dates and ignores
  // changes applied to it, so only unstarted work can be offered here.
  const selectableActivities = useMemo(
    () => activities.filter((a) => !a.actualStart && a.status !== "complete"),
    [activities]
  );

  // Convert current activities to SimActivity shape for the simulator.
  const baselineSimActivities: SimActivity[] = useMemo(
    () =>
      activities.map((a) => ({
        id: a.id,
        code: a.code,
        name: a.name,
        duration: a.duration,
        plannedStart: a.plannedStart ?? a.earlyStart ?? null,
        earlyStart: a.earlyStart,
        earlyFinish: a.earlyFinish,
        actualStart: a.actualStart ?? null,
        actualFinish: a.actualFinish ?? null,
        totalFloat: a.totalFloat,
        isCritical: a.isCritical,
        status: a.status,
        percentComplete: a.percentComplete ?? 0,
      })),
    [activities]
  );

  const simDependencies: SimDependency[] = useMemo(
    () =>
      dependencies.map((d) => ({
        id: d.id,
        predecessorId: d.predecessorId,
        successorId: d.successorId,
        type: d.type,
        lagDays: d.lagDays,
      })),
    [dependencies]
  );

  // No-change run of the same simulator on the same inputs. "Original
  // Finish" comes from here (not the stored engine result) so original,
  // new and delta in every scenario row are produced by one model.
  const baselineSim = useMemo(
    () =>
      simulateWhatIf(baselineSimActivities, simDependencies, [], {
        calendar: workCalendar,
      }),
    [baselineSimActivities, simDependencies, workCalendar]
  );
  const baselineFinish = baselineSim.projectFinish;
  const compiledCalendar = useMemo(
    () => compileCalendar(workCalendar),
    [workCalendar]
  );

  function runScenario() {
    if (!selectedAct) return;
    setIsComputing(true);
    setError(null);

    try {
      const change =
        changeType === "delay"
          ? {
              activityId: selectedAct.id,
              kind: "delay" as const,
              value: delayDays,
            }
          : {
              activityId: selectedAct.id,
              kind: "duration" as const,
              value: newDuration,
            };

      const sim = simulateWhatIf(
        baselineSimActivities,
        simDependencies,
        change,
        { calendar: workCalendar }
      );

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

      // Diff critical ids
      let addedCount = 0;
      let removedCount = 0;
      sim.criticalIds.forEach((id) => {
        if (!sim.originalCriticalIds.has(id)) addedCount++;
      });
      sim.originalCriticalIds.forEach((id) => {
        if (!sim.criticalIds.has(id)) removedCount++;
      });
      const criticalPathChanged = addedCount > 0 || removedCount > 0;

      // Signed working-day delta between the two displayed finishes, so a
      // shortened duration that pulls the finish in is shown as negative
      // rather than clamped to zero.
      const originalDate = parseLocalDate(baselineFinish);
      const newDate = parseLocalDate(sim.projectFinish);
      const deltaDays =
        originalDate && newDate
          ? workingDaysBetween(originalDate, newDate, compiledCalendar)
          : 0;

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
        originalFinish: formatLocalDate(baselineFinish),
        newFinish: formatLocalDate(sim.projectFinish),
        deltaDays,
        criticalPathChanged,
        impactedActivities: sim.impactedCount,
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
              {selectableActivities.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code} — {a.name} ({a.duration}d, engine TF=
                  {a.totalFloat ?? 0}d
                  {a.isCritical ? ", CRITICAL" : ""})
                </option>
              ))}
            </select>
            <div style={{ marginTop: 4, fontSize: 12, color: "#64748b" }}>
              In-progress and completed activities are not available here.
              Use Delay Analysis, which runs the scheduling engine and
              reschedules remaining work.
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
                New Duration (days)
              </label>
              <input
                type="number"
                value={newDuration}
                min={0}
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
            disabled={!selectedActivity || isComputing}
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

      {/* Estimate notice */}
      <div
        className="card"
        style={{
          marginBottom: "1.5rem",
          padding: "8px 12px",
          background: "#f1f5f9",
          fontSize: 13,
        }}
      >
        This is a quick browser estimate, not the scheduling engine. It
        ignores progress on in-progress work, the data date and per-activity
        calendars. Run Delay Analysis for figures you can rely on.
      </div>

      {/* Baseline Info */}
      <div className="row" style={{ gap: "1rem", marginBottom: "1.5rem" }}>
        <div className="card" style={{ flex: 1, textAlign: "center" }}>
          <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>
            {formatLocalDate(baselineFinish)}
          </div>
          <div className="muted">Estimated Finish (no changes)</div>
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
                        0d (absorbed by float)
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

/** Parse a YYYY-MM-DD (or longer ISO) string as a local-midnight Date. */
function parseLocalDate(iso: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

/** Format a date string from its local date parts (never toISOString()). */
function formatLocalDate(iso: string): string {
  const d = parseLocalDate(iso);
  if (!d) return "N/A";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

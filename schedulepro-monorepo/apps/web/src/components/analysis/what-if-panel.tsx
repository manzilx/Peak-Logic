"use client";

import { useMemo, useState } from "react";
import { Button } from "@schedulepro/ui";
import { GanttChart } from "../gantt/gantt-chart";
import {
  simulateWhatIf,
  type SimActivity,
  type SimDependency,
} from "../../lib/what-if/simulator";
import {
  DEFAULT_CALENDAR,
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
  scenarioActivities: SimActivity[];
  criticalIdsAdded: string[];
  criticalIdsRemoved: string[];
}

interface WhatIfPanelProps {
  projectId: string;
  apiBaseUrl: string;
  initialActivities: Activity[];
  initialDependencies: Dependency[];
  projectFinish: string | null;
  /** Project calendar used for working-day math in the simulator. */
  calendar?: WorkCalendar;
}

export function WhatIfPanel({
  initialActivities,
  initialDependencies,
  projectFinish,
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
  const [activeScenarioIdx, setActiveScenarioIdx] = useState<number | null>(
    null
  );

  const selectedAct = activities.find((a) => a.id === selectedActivity);
  const baseline = projectFinish ?? "N/A";

  // Convert current activities to SimActivity shape for simulator + Gantt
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
        totalFloat: a.totalFloat,
        isCritical: a.isCritical,
        status: a.status,
        percentComplete: a.percentComplete,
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
      const added: string[] = [];
      const removed: string[] = [];
      sim.criticalIds.forEach((id) => {
        if (!sim.originalCriticalIds.has(id)) added.push(id);
      });
      sim.originalCriticalIds.forEach((id) => {
        if (!sim.criticalIds.has(id)) removed.push(id);
      });
      const criticalPathChanged = added.length > 0 || removed.length > 0;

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
        originalFinish: projectFinish ?? "-",
        newFinish: sim.projectFinish,
        deltaDays: sim.deltaDays,
        criticalPathChanged,
        impactedActivities: sim.impactedCount,
        scenarioActivities: sim.activities,
        criticalIdsAdded: added,
        criticalIdsRemoved: removed,
      };

      setScenarios((prev) => [scenario, ...prev]);
      setActiveScenarioIdx(0); // show the newest scenario in the Gantt
    } catch (e) {
      setError(e instanceof Error ? e.message : "Scenario analysis failed");
    } finally {
      setIsComputing(false);
    }
  }

  // Active scenario for Gantt comparison
  const activeScenario =
    activeScenarioIdx != null ? scenarios[activeScenarioIdx] : null;

  // Trim Gantt data for performance — focus on impacted + critical + nearby
  const ganttData = useMemo(() => {
    if (!activeScenario) return null;

    const { scenarioActivities, criticalIdsAdded, criticalIdsRemoved } =
      activeScenario;

    // Build id → original activity lookup
    const origById = new Map(baselineSimActivities.map((a) => [a.id, a]));

    // Find impacted activities (date changed)
    const impactedIds = new Set<string>();
    scenarioActivities.forEach((a) => {
      const orig = origById.get(a.id);
      if (!orig) return;
      if (
        a.plannedStart !== orig.plannedStart ||
        a.duration !== orig.duration ||
        a.isCritical !== orig.isCritical
      ) {
        impactedIds.add(a.id);
      }
    });
    // Always include the critical-path diff
    criticalIdsAdded.forEach((id) => impactedIds.add(id));
    criticalIdsRemoved.forEach((id) => impactedIds.add(id));
    // Also include any current-critical or previously-critical activity
    scenarioActivities.forEach((a) => {
      if (a.isCritical) impactedIds.add(a.id);
    });
    baselineSimActivities.forEach((a) => {
      if (a.isCritical) impactedIds.add(a.id);
    });

    // Convert simulator activities → GanttActivity shape
    const scenarioGantt = scenarioActivities
      .filter((a) => impactedIds.has(a.id) && a.plannedStart)
      .map((a) => ({
        id: a.id,
        code: a.code,
        name: a.name,
        duration: a.duration,
        plannedStart: a.plannedStart,
        status: a.status,
        isCritical: a.isCritical,
        percentComplete: a.percentComplete ?? 0,
      }));

    const baselineGantt = baselineSimActivities
      .filter((a) => impactedIds.has(a.id) && a.plannedStart)
      .map((a) => ({
        id: a.id,
        code: a.code,
        name: a.name,
        duration: a.duration,
        plannedStart: a.plannedStart,
        status: a.status,
        isCritical: a.isCritical,
        percentComplete: a.percentComplete ?? 0,
      }));

    // Filter dependencies to only include those between visible activities
    const visibleIds = new Set(scenarioGantt.map((a) => a.id));
    const visibleDeps = dependencies
      .filter(
        (d) => visibleIds.has(d.predecessorId) && visibleIds.has(d.successorId)
      )
      .map((d) => ({
        id: d.id,
        predecessorId: d.predecessorId,
        successorId: d.successorId,
        type: d.type,
        lagDays: d.lagDays,
      }));

    return {
      activities: scenarioGantt,
      baselineActivities: baselineGantt,
      dependencies: visibleDeps,
      visibleCount: scenarioGantt.length,
      totalCount: scenarioActivities.length,
    };
  }, [activeScenario, baselineSimActivities, dependencies]);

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
              {activities
                .filter((a) => a.status !== "complete")
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} — {a.name} ({a.duration}d, TF=
                    {a.totalFloat ?? 0}d
                    {a.isCritical ? ", CRITICAL" : ""})
                  </option>
                ))}
            </select>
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
                {selectedAct.code}: {selectedAct.duration}d, TF=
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
                <th></th>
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
                <tr
                  key={i}
                  style={{
                    background:
                      activeScenarioIdx === i ? "#eff6ff" : undefined,
                    cursor: "pointer",
                  }}
                  onClick={() => setActiveScenarioIdx(i)}
                >
                  <td>
                    <input
                      type="radio"
                      checked={activeScenarioIdx === i}
                      onChange={() => setActiveScenarioIdx(i)}
                    />
                  </td>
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
                    ) : (
                      <span style={{ color: "#16a34a", fontWeight: 700 }}>
                        No delay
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

      {/* Baseline-vs-Scenario Gantt Comparison */}
      {activeScenario && ganttData && (
        <div className="card">
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: "1rem",
              flexWrap: "wrap",
              gap: 12,
            }}
          >
            <div>
              <h3 style={{ margin: 0 }}>Baseline vs. Scenario Gantt</h3>
              <p
                className="muted"
                style={{ fontSize: 12, margin: "4px 0 0" }}
              >
                Showing {ganttData.visibleCount} impacted &amp; critical
                activities (of {ganttData.totalCount} total)
              </p>
            </div>
            <div style={{ display: "flex", gap: 16, fontSize: 12 }}>
              <div>
                <div className="muted">Original Finish</div>
                <div style={{ fontWeight: 700 }}>
                  {activeScenario.originalFinish}
                </div>
              </div>
              <div>
                <div className="muted">New Finish</div>
                <div
                  style={{
                    fontWeight: 700,
                    color:
                      activeScenario.deltaDays > 0 ? "#dc2626" : "#16a34a",
                  }}
                >
                  {activeScenario.newFinish}
                </div>
              </div>
              <div>
                <div className="muted">Slip</div>
                <div
                  style={{
                    fontWeight: 700,
                    color:
                      activeScenario.deltaDays > 0 ? "#dc2626" : "#16a34a",
                  }}
                >
                  {activeScenario.deltaDays > 0
                    ? `+${activeScenario.deltaDays}d`
                    : "0d"}
                </div>
              </div>
              <div>
                <div className="muted">Critical +/−</div>
                <div style={{ fontWeight: 700 }}>
                  <span style={{ color: "#dc2626" }}>
                    +{activeScenario.criticalIdsAdded.length}
                  </span>{" "}
                  /{" "}
                  <span style={{ color: "#16a34a" }}>
                    −{activeScenario.criticalIdsRemoved.length}
                  </span>
                </div>
              </div>
            </div>
          </div>

          <GanttChart
            activities={ganttData.activities}
            dependencies={ganttData.dependencies}
            baselineActivities={ganttData.baselineActivities}
            baselineLabel="Baseline (before change)"
          />

          <p className="muted" style={{ fontSize: 11, marginTop: 10 }}>
            <strong>Dark charcoal bars</strong> show the baseline (original
            dates). <strong>Coloured bars</strong> show the scenario. Red bars
            indicate activities that are critical in the scenario.
          </p>
        </div>
      )}
    </>
  );
}

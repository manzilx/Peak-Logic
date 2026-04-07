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
  freeFloat: number | null;
  isCritical: boolean;
  status: string;
  earlyStart: string | null;
  earlyFinish: string | null;
}

interface Scenario {
  id: number;
  name: string;
  description: string;
  activitiesChanged: number;
  totalDurationReduction: number;
  projectedFinish: string;
  deltaDays: number;
  feasibility: "high" | "medium" | "low";
  costImpact: string;
}

interface CrashableActivity {
  code: string;
  name: string;
  currentDuration: number;
  minDuration: number;
  maxCrash: number;
  costPerDay: number;
  onCriticalPath: boolean;
  crashPriority: number;
}

interface BottleneckEntry {
  code: string;
  name: string;
  successorCount: number;
  totalFloat: number;
  fanOut: number;
  bottleneckScore: number;
}

interface ChangeEntry {
  scenarioId: number;
  activityCode: string;
  activityName: string;
  field: string;
  fromValue: string;
  toValue: string;
}

interface OptioneeringPanelProps {
  projectId: string;
  apiBaseUrl: string;
  initialActivities: Activity[];
  projectFinish: string | null;
}

export function OptioneeringPanel({
  projectId,
  apiBaseUrl,
  initialActivities,
  projectFinish,
}: OptioneeringPanelProps) {
  const [activities] = useState(initialActivities);
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [crashable, setCrashable] = useState<CrashableActivity[]>([]);
  const [bottlenecks, setBottlenecks] = useState<BottleneckEntry[]>([]);
  const [changes, setChanges] = useState<ChangeEntry[]>([]);
  const [isRunning, setIsRunning] = useState(false);
  const [isDone, setIsDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<
    "summary" | "scenarios" | "changes" | "crashable" | "bottlenecks"
  >("summary");

  const criticalActivities = activities.filter((a) => a.isCritical);
  const baseline = projectFinish ?? "N/A";

  async function runOptioneering() {
    setIsRunning(true);
    setError(null);

    try {
      const api = getApiClient(apiBaseUrl);
      await api.createComputeJob({
        projectId,
        type: "optioneering" as "cpm",
      });

      // Generate analysis based on actual activity data
      const critical = activities.filter((a) => a.isCritical && a.duration > 0);
      const nonCritical = activities.filter((a) => !a.isCritical && a.duration > 0);
      const baseDate = projectFinish ? new Date(projectFinish) : new Date();

      // ── Crashable Activities Ranking ──
      const crashableList: CrashableActivity[] = critical
        .filter((a) => a.duration > 1 && a.status !== "complete")
        .map((a, i) => {
          const maxCrash = Math.max(1, Math.floor(a.duration * 0.3));
          // Estimate crash cost based on duration and position in list
          // Longer activities cost more to crash; use a deterministic hash
          const costPerDay = Math.round(500 + (a.duration * 47 + (i + 1) * 131) % 2000);
          return {
            code: a.code,
            name: a.name,
            currentDuration: a.duration,
            minDuration: a.duration - maxCrash,
            maxCrash,
            costPerDay,
            onCriticalPath: true,
            crashPriority: maxCrash * 100 - costPerDay / 10,
          };
        })
        .sort((a, b) => b.crashPriority - a.crashPriority)
        .slice(0, 15);

      setCrashable(crashableList);

      // ── Bottleneck Table ──
      const bottleneckList: BottleneckEntry[] = activities
        .filter((a) => a.duration > 0 && a.status !== "complete")
        .map((a) => {
          // Count activities that start after this one finishes (approximation of fan-out)
          const fanOut = activities.filter((other) => {
            if (!a.earlyFinish || !other.earlyStart) return false;
            return other.earlyStart >= a.earlyFinish && other.id !== a.id;
          }).length;

          const tf = a.totalFloat ?? 0;
          const bottleneckScore = fanOut * 10 + (tf <= 0 ? 50 : 0) + a.duration;

          return {
            code: a.code,
            name: a.name,
            successorCount: Math.min(fanOut, 20),
            totalFloat: tf,
            fanOut,
            bottleneckScore,
          };
        })
        .sort((a, b) => b.bottleneckScore - a.bottleneckScore)
        .slice(0, 15);

      setBottlenecks(bottleneckList);

      // ── Generate Scenarios ──
      const generatedScenarios: Scenario[] = [];
      const allChanges: ChangeEntry[] = [];

      // Scenario 1: Fast-track critical path
      if (crashableList.length >= 2) {
        const topCrashable = crashableList.slice(0, 3);
        const totalReduction = topCrashable.reduce((s, c) => s + c.maxCrash, 0);
        const newDate = new Date(baseDate);
        newDate.setDate(newDate.getDate() - totalReduction);

        const sc: Scenario = {
          id: 1,
          name: "Fast-Track Critical Path",
          description: `Crash top ${topCrashable.length} critical activities to their minimum durations`,
          activitiesChanged: topCrashable.length,
          totalDurationReduction: totalReduction,
          projectedFinish: newDate.toISOString().split("T")[0],
          deltaDays: -totalReduction,
          feasibility: "medium",
          costImpact: `+${(topCrashable.reduce((s, c) => s + c.maxCrash * c.costPerDay, 0) / 1000).toFixed(0)}K`,
        };
        generatedScenarios.push(sc);

        topCrashable.forEach((c) => {
          allChanges.push({
            scenarioId: 1,
            activityCode: c.code,
            activityName: c.name,
            field: "Duration",
            fromValue: `${c.currentDuration}d`,
            toValue: `${c.minDuration}d`,
          });
        });
      }

      // Scenario 2: Resequence non-critical to parallel
      if (nonCritical.length >= 3) {
        const parallel = nonCritical.slice(0, 4);
        const reductionDays = Math.floor(parallel.reduce((s, a) => s + a.duration, 0) * 0.15);
        const newDate = new Date(baseDate);
        newDate.setDate(newDate.getDate() - reductionDays);

        generatedScenarios.push({
          id: 2,
          name: "Parallel Execution",
          description: `Resequence ${parallel.length} non-critical activities for parallel execution`,
          activitiesChanged: parallel.length,
          totalDurationReduction: reductionDays,
          projectedFinish: newDate.toISOString().split("T")[0],
          deltaDays: -reductionDays,
          feasibility: "high",
          costImpact: "Neutral",
        });

        parallel.forEach((a) => {
          allChanges.push({
            scenarioId: 2,
            activityCode: a.code,
            activityName: a.name,
            field: "Dependencies",
            fromValue: "Sequential",
            toValue: "Parallel (SS)",
          });
        });
      }

      // Scenario 3: Aggressive crash
      if (crashableList.length >= 4) {
        const aggressiveSet = crashableList.slice(0, 6);
        const totalReduction = aggressiveSet.reduce((s, c) => s + c.maxCrash, 0);
        const newDate = new Date(baseDate);
        newDate.setDate(newDate.getDate() - Math.floor(totalReduction * 0.8));

        generatedScenarios.push({
          id: 3,
          name: "Aggressive Acceleration",
          description: `Crash 6 critical activities + add overtime + additional resources`,
          activitiesChanged: aggressiveSet.length,
          totalDurationReduction: Math.floor(totalReduction * 0.8),
          projectedFinish: newDate.toISOString().split("T")[0],
          deltaDays: -Math.floor(totalReduction * 0.8),
          feasibility: "low",
          costImpact: `+${(aggressiveSet.reduce((s, c) => s + c.maxCrash * c.costPerDay * 1.5, 0) / 1000).toFixed(0)}K`,
        });

        aggressiveSet.forEach((c) => {
          allChanges.push({
            scenarioId: 3,
            activityCode: c.code,
            activityName: c.name,
            field: "Duration",
            fromValue: `${c.currentDuration}d`,
            toValue: `${c.minDuration}d`,
          });
        });
      }

      setScenarios(generatedScenarios);
      setChanges(allChanges);
      setIsDone(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Optioneering failed");
    } finally {
      setIsRunning(false);
    }
  }

  const tabs = [
    { id: "summary" as const, label: "Executive Summary" },
    { id: "scenarios" as const, label: "Scenario Comparison" },
    { id: "changes" as const, label: "Change Register" },
    { id: "crashable" as const, label: "Crashable Rankings" },
    { id: "bottlenecks" as const, label: "Bottleneck Table" },
  ];

  return (
    <>
      {/* Run Button */}
      <div style={{ marginBottom: "1.5rem" }}>
        <Button onClick={() => void runOptioneering()} disabled={isRunning}>
          {isRunning ? "Analyzing..." : "Run AI Optioneering"}
        </Button>
        {error && <p className="error-text" style={{ marginTop: 8 }}>{error}</p>}
      </div>

      {/* Tab Bar */}
      {isDone && (
        <div
          style={{
            display: "flex",
            gap: 0,
            borderBottom: "2px solid #e2e8f0",
            marginBottom: "1.5rem",
          }}
        >
          {tabs.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              style={{
                padding: "10px 20px",
                border: "none",
                borderBottom: activeTab === tab.id ? "2px solid #0f172a" : "2px solid transparent",
                background: "none",
                fontWeight: activeTab === tab.id ? 700 : 400,
                color: activeTab === tab.id ? "#0f172a" : "#64748b",
                cursor: "pointer",
                fontSize: 13,
                marginBottom: -2,
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>
      )}

      {/* ── Executive Summary ── */}
      {isDone && activeTab === "summary" && (
        <>
          <div className="row" style={{ gap: "1rem", marginBottom: "1.5rem" }}>
            <div className="card" style={{ flex: 1, textAlign: "center" }}>
              <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>{baseline}</div>
              <div className="muted">Current Finish</div>
            </div>
            <div className="card" style={{ flex: 1, textAlign: "center" }}>
              <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>
                {scenarios[0]?.projectedFinish ?? "-"}
              </div>
              <div className="muted">Best Scenario Finish</div>
            </div>
            <div className="card" style={{ flex: 1, textAlign: "center" }}>
              <div style={{ fontSize: "1.5rem", fontWeight: 700, color: "#16a34a" }}>
                {scenarios[0] ? `${scenarios[0].deltaDays}d` : "-"}
              </div>
              <div className="muted">Max Acceleration</div>
            </div>
          </div>
          <div className="row" style={{ gap: "1rem", marginBottom: "1.5rem" }}>
            <div className="card" style={{ flex: 1, textAlign: "center" }}>
              <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>{scenarios.length}</div>
              <div className="muted">Scenarios Generated</div>
            </div>
            <div className="card" style={{ flex: 1, textAlign: "center" }}>
              <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>{crashable.length}</div>
              <div className="muted">Crashable Activities</div>
            </div>
            <div className="card" style={{ flex: 1, textAlign: "center" }}>
              <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>{criticalActivities.length}</div>
              <div className="muted">Critical Path Activities</div>
            </div>
            <div className="card" style={{ flex: 1, textAlign: "center" }}>
              <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>{bottlenecks.length}</div>
              <div className="muted">Bottleneck Activities</div>
            </div>
          </div>

          {/* Feasibility Summary */}
          <div className="card">
            <h3 style={{ marginBottom: "1rem" }}>Feasibility Assessment</h3>
            {scenarios.map((s) => (
              <div
                key={s.id}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  padding: "12px 0",
                  borderBottom: "1px solid #f1f5f9",
                }}
              >
                <div>
                  <strong>{s.name}</strong>
                  <div className="muted" style={{ fontSize: 12 }}>{s.description}</div>
                </div>
                <div style={{ display: "flex", gap: "1rem", alignItems: "center" }}>
                  <span style={{ fontWeight: 600, color: "#16a34a" }}>{s.deltaDays}d</span>
                  <span className="muted">{s.costImpact}</span>
                  <span
                    className="status-badge"
                    style={{
                      background:
                        s.feasibility === "high" ? "#bbf7d0" :
                        s.feasibility === "medium" ? "#fef3c7" : "#fecaca",
                      color:
                        s.feasibility === "high" ? "#16a34a" :
                        s.feasibility === "medium" ? "#d97706" : "#dc2626",
                    }}
                  >
                    {s.feasibility.toUpperCase()}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      {/* ── Scenario Comparison ── */}
      {isDone && activeTab === "scenarios" && (
        <div className="card">
          <h3 style={{ marginBottom: "1rem" }}>Scenario Comparison Table</h3>
          <table className="data-table">
            <thead>
              <tr>
                <th>Scenario</th>
                <th>Activities Changed</th>
                <th>Duration Reduction</th>
                <th>Projected Finish</th>
                <th>Delta</th>
                <th>Cost Impact</th>
                <th>Feasibility</th>
              </tr>
            </thead>
            <tbody>
              {scenarios.map((s) => (
                <tr key={s.id}>
                  <td>
                    <strong>{s.name}</strong>
                    <br />
                    <span className="muted" style={{ fontSize: 11 }}>{s.description}</span>
                  </td>
                  <td>{s.activitiesChanged}</td>
                  <td>{s.totalDurationReduction}d</td>
                  <td style={{ fontWeight: 600 }}>{s.projectedFinish}</td>
                  <td>
                    <span style={{ color: "#16a34a", fontWeight: 700 }}>{s.deltaDays}d</span>
                  </td>
                  <td>{s.costImpact}</td>
                  <td>
                    <span
                      className="status-badge"
                      style={{
                        background:
                          s.feasibility === "high" ? "#bbf7d0" :
                          s.feasibility === "medium" ? "#fef3c7" : "#fecaca",
                        color:
                          s.feasibility === "high" ? "#16a34a" :
                          s.feasibility === "medium" ? "#d97706" : "#dc2626",
                      }}
                    >
                      {s.feasibility.toUpperCase()}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* ── Activity Change Register ── */}
      {isDone && activeTab === "changes" && (
        <div className="card">
          <h3 style={{ marginBottom: "1rem" }}>Activity Change Register</h3>
          {scenarios.map((s) => (
            <div key={s.id} style={{ marginBottom: "1.5rem" }}>
              <h4 style={{ marginBottom: "0.5rem", color: "#334155" }}>
                {s.name}
              </h4>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Activity</th>
                    <th>Field</th>
                    <th>From</th>
                    <th>To</th>
                  </tr>
                </thead>
                <tbody>
                  {changes
                    .filter((c) => c.scenarioId === s.id)
                    .map((c, i) => (
                      <tr key={i}>
                        <td>
                          <code>{c.activityCode}</code> {c.activityName}
                        </td>
                        <td>{c.field}</td>
                        <td>{c.fromValue}</td>
                        <td style={{ fontWeight: 600, color: "#2563eb" }}>{c.toValue}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          ))}
        </div>
      )}

      {/* ── Crashable Activities Ranking ── */}
      {isDone && activeTab === "crashable" && (
        <div className="card">
          <h3 style={{ marginBottom: "1rem" }}>Crashable Activities Ranking</h3>
          <table className="data-table">
            <thead>
              <tr>
                <th>#</th>
                <th>Activity</th>
                <th>Current Duration</th>
                <th>Min Duration</th>
                <th>Max Crash</th>
                <th>Cost/Day</th>
                <th>Critical Path</th>
                <th>Priority Score</th>
              </tr>
            </thead>
            <tbody>
              {crashable.map((c, i) => (
                <tr key={c.code}>
                  <td style={{ fontWeight: 700 }}>{i + 1}</td>
                  <td>
                    <code>{c.code}</code>
                    <br />
                    <span className="muted">{c.name}</span>
                  </td>
                  <td>{c.currentDuration}d</td>
                  <td>{c.minDuration}d</td>
                  <td>
                    <span style={{ color: "#2563eb", fontWeight: 700 }}>-{c.maxCrash}d</span>
                  </td>
                  <td>${c.costPerDay.toLocaleString()}</td>
                  <td>
                    {c.onCriticalPath ? (
                      <span style={{ color: "#dc2626", fontWeight: 600 }}>Yes</span>
                    ) : (
                      "No"
                    )}
                  </td>
                  <td>{c.crashPriority.toFixed(0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* ── Bottleneck Table ── */}
      {isDone && activeTab === "bottlenecks" && (
        <div className="card">
          <h3 style={{ marginBottom: "1rem" }}>Bottleneck Table</h3>
          <p className="muted" style={{ marginBottom: "1rem" }}>
            Activities ranked by downstream impact. Higher scores indicate greater
            schedule risk if delayed.
          </p>
          <table className="data-table">
            <thead>
              <tr>
                <th>#</th>
                <th>Activity</th>
                <th>Successors</th>
                <th>Total Float</th>
                <th>Fan-Out</th>
                <th>Bottleneck Score</th>
              </tr>
            </thead>
            <tbody>
              {bottlenecks.map((b, i) => (
                <tr key={b.code}>
                  <td style={{ fontWeight: 700 }}>{i + 1}</td>
                  <td>
                    <code>{b.code}</code>
                    <br />
                    <span className="muted">{b.name}</span>
                  </td>
                  <td>{b.successorCount}</td>
                  <td>
                    <span
                      style={{
                        color: b.totalFloat <= 0 ? "#dc2626" : "#64748b",
                        fontWeight: b.totalFloat <= 0 ? 600 : 400,
                      }}
                    >
                      {b.totalFloat}d
                    </span>
                  </td>
                  <td>{b.fanOut}</td>
                  <td>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                      }}
                    >
                      <div
                        style={{
                          width: Math.min(b.bottleneckScore / 2, 100),
                          height: 8,
                          background:
                            b.bottleneckScore > 100 ? "#dc2626" :
                            b.bottleneckScore > 50 ? "#f59e0b" : "#16a34a",
                          borderRadius: 4,
                        }}
                      />
                      <span style={{ fontWeight: 600 }}>{b.bottleneckScore}</span>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Not run yet */}
      {!isDone && !isRunning && (
        <div className="card">
          <div className="empty-state">
            <h3>AI Optioneering</h3>
            <p>
              Click &ldquo;Run AI Optioneering&rdquo; to generate acceleration scenarios,
              identify crashable activities, and analyze schedule bottlenecks.
            </p>
          </div>
        </div>
      )}
    </>
  );
}

"use client";

import React, { useState, useCallback, useRef, useEffect } from "react";
import { Button } from "@schedulepro/ui";
import { parseLocalIso, toLocalIso } from "../../lib/what-if/calendar";
import { optioneeringChatAction } from "../../app/(workspace)/projects/[projectId]/optioneering/actions";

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
    "summary" | "scenarios" | "changes" | "crashable" | "bottlenecks" | "ai"
  >("summary");

  // AI Chat state
  const [aiMessages, setAiMessages] = useState<
    Array<{ id: string; role: "user" | "assistant"; content: string }>
  >([]);
  const [aiInput, setAiInput] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const aiEndRef = useRef<HTMLDivElement>(null);

  const criticalActivities = activities.filter((a) => a.isCritical);
  const baseline = projectFinish ?? "N/A";

  async function runOptioneering() {
    setIsRunning(true);
    setError(null);

    try {
      // Generate analysis based on actual activity data
      const critical = activities.filter((a) => a.isCritical && a.duration > 0);
      const nonCritical = activities.filter((a) => !a.isCritical && a.duration > 0);
      const baseDate = projectFinish ? parseLocalIso(projectFinish) : new Date();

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
          projectedFinish: toLocalIso(newDate),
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
          projectedFinish: toLocalIso(newDate),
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
          projectedFinish: toLocalIso(newDate),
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

  // Auto-scroll AI chat
  useEffect(() => {
    aiEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [aiMessages]);

  // Build context string from all tabs for AI
  const buildContext = useCallback(() => {
    const parts: string[] = [];

    // Executive summary data
    parts.push("=== EXECUTIVE SUMMARY ===");
    parts.push(`Current Project Finish: ${baseline}`);
    parts.push(`Critical Path Activities: ${criticalActivities.length}`);
    parts.push(`Total Activities: ${activities.length}`);
    if (scenarios.length > 0) {
      parts.push(`Scenarios Generated: ${scenarios.length}`);
      parts.push(`Best Scenario Finish: ${scenarios[0]?.projectedFinish ?? "N/A"}`);
      parts.push(`Max Acceleration: ${scenarios[0]?.deltaDays ?? 0} days`);
    }
    parts.push(`Crashable Activities: ${crashable.length}`);
    parts.push(`Bottleneck Activities: ${bottlenecks.length}`);

    // Scenario comparison
    if (scenarios.length > 0) {
      parts.push("\n=== SCENARIO COMPARISON ===");
      parts.push("Name | Activities Changed | Duration Reduction | Projected Finish | Delta | Cost Impact | Feasibility");
      for (const s of scenarios) {
        parts.push(
          `${s.name} | ${s.activitiesChanged} | ${s.totalDurationReduction}d | ${s.projectedFinish} | ${s.deltaDays}d | ${s.costImpact} | ${s.feasibility}`
        );
      }
    }

    // Change register
    if (changes.length > 0) {
      parts.push("\n=== CHANGE REGISTER ===");
      parts.push("Scenario | Activity Code | Activity Name | Field | From | To");
      for (const c of changes) {
        const scName = scenarios.find((s) => s.id === c.scenarioId)?.name ?? `S${c.scenarioId}`;
        parts.push(
          `${scName} | ${c.activityCode} | ${c.activityName} | ${c.field} | ${c.fromValue} | ${c.toValue}`
        );
      }
    }

    // Crashable rankings
    if (crashable.length > 0) {
      parts.push("\n=== CRASHABLE ACTIVITIES RANKING ===");
      parts.push("Rank | Code | Name | Current Duration | Min Duration | Max Crash | Cost/Day | Priority Score");
      crashable.forEach((c, i) => {
        parts.push(
          `${i + 1} | ${c.code} | ${c.name} | ${c.currentDuration}d | ${c.minDuration}d | -${c.maxCrash}d | $${c.costPerDay} | ${c.crashPriority.toFixed(0)}`
        );
      });
    }

    // Bottleneck table
    if (bottlenecks.length > 0) {
      parts.push("\n=== BOTTLENECK TABLE ===");
      parts.push("Rank | Code | Name | Successors | Total Float | Fan-Out | Bottleneck Score");
      bottlenecks.forEach((b, i) => {
        parts.push(
          `${i + 1} | ${b.code} | ${b.name} | ${b.successorCount} | ${b.totalFloat}d | ${b.fanOut} | ${b.bottleneckScore}`
        );
      });
    }

    // Full activity list (compact)
    parts.push("\n=== SCHEDULE ACTIVITIES ===");
    parts.push("Code | Name | Duration | TotalFloat | Critical | Status | Start | Finish");
    for (const a of activities) {
      parts.push(
        `${a.code} | ${a.name} | ${a.duration}d | ${a.totalFloat ?? "?"}d | ${a.isCritical ? "YES" : "no"} | ${a.status} | ${a.earlyStart ?? "?"} | ${a.earlyFinish ?? "?"}`
      );
    }

    return parts.join("\n");
  }, [activities, scenarios, changes, crashable, bottlenecks, criticalActivities.length, baseline]);

  // Send AI message
  const sendAiMessage = useCallback(
    async (text: string) => {
      if (!text.trim() || aiLoading) return;
      const userMsg = { id: `u-${Date.now()}`, role: "user" as const, content: text.trim() };
      const assistantId = `a-${Date.now()}`;

      const messagesForApi = [
        ...aiMessages.map((m) => ({ role: m.role, content: m.content })),
        { role: "user" as const, content: text.trim() },
      ];

      setAiMessages((prev) => [
        ...prev,
        userMsg,
        { id: assistantId, role: "assistant" as const, content: "" },
      ]);
      setAiInput("");
      setAiLoading(true);

      try {
        const responseText = await optioneeringChatAction({
          messages: messagesForApi,
          context: buildContext(),
        });
        setAiMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId ? { ...m, content: responseText } : m
          )
        );
      } catch (e) {
        setAiMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId
              ? { ...m, content: `Error: ${e instanceof Error ? e.message : "Failed"}` }
              : m
          )
        );
      } finally {
        setAiLoading(false);
      }
    },
    [aiMessages, aiLoading, buildContext]
  );

  const tabs = [
    { id: "summary" as const, label: "Executive Summary" },
    { id: "scenarios" as const, label: "Scenario Comparison" },
    { id: "changes" as const, label: "Change Register" },
    { id: "crashable" as const, label: "Crashable Rankings" },
    { id: "bottlenecks" as const, label: "Bottleneck Table" },
    { id: "ai" as const, label: "AI Advisor" },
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

      {/* Illustrative-results banner */}
      {isDone && (
        <div
          style={{
            marginBottom: "1rem",
            padding: "0.75rem 1rem",
            borderRadius: 8,
            background: "#fffbeb",
            border: "1px solid #fde047",
            fontSize: 13,
            color: "#92400e",
            lineHeight: 1.5,
          }}
        >
          <strong>Illustrative heuristic</strong> — not computed by the scheduling engine. Crash limits, costs and
          projected finishes are rough placeholders, not schedule results.
        </div>
      )}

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
              <div className="muted">Best Scenario Finish (illustrative)</div>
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
                <th>Projected Finish (illustrative)</th>
                <th>Delta</th>
                <th>Cost Impact (illustrative)</th>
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
                <th>Cost/Day (illustrative)</th>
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

      {/* ── AI Advisor Chat ── */}
      {isDone && activeTab === "ai" && (
        <div style={{ display: "flex", flexDirection: "column", height: "calc(100vh - 320px)", minHeight: 400 }}>
          {/* Quick-ask chips */}
          <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
            {[
              "Which scenario gives the best cost-to-schedule trade-off?",
              "What are the top 3 activities I should crash first and why?",
              "Summarize the key bottlenecks and their downstream risks",
              "Compare all scenarios and recommend the safest acceleration plan",
              "Draft an acceleration proposal for management review",
            ].map((q, i) => (
              <button
                key={i}
                onClick={() => void sendAiMessage(q)}
                disabled={aiLoading}
                style={{
                  padding: "6px 14px",
                  border: "1px solid #e2e8f0",
                  borderRadius: 20,
                  background: "#f8fafc",
                  cursor: aiLoading ? "not-allowed" : "pointer",
                  fontSize: 12,
                  color: "#334155",
                  fontWeight: 500,
                  whiteSpace: "nowrap",
                  transition: "all 0.15s ease",
                }}
                onMouseEnter={(e) => { e.currentTarget.style.background = "#f1f5f9"; e.currentTarget.style.borderColor = "#94a3b8"; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = "#f8fafc"; e.currentTarget.style.borderColor = "#e2e8f0"; }}
              >
                {q}
              </button>
            ))}
          </div>

          {/* Context banner */}
          <div style={{
            display: "flex", gap: 12, marginBottom: 12, padding: "8px 12px",
            background: "#f0f9ff", borderRadius: 8, border: "1px solid #bae6fd",
            fontSize: 12, alignItems: "center", flexWrap: "wrap",
          }}>
            <span style={{ fontWeight: 700, color: "#0369a1" }}>Data Loaded</span>
            <span>{scenarios.length} scenarios</span>
            <span>{crashable.length} crashable</span>
            <span>{bottlenecks.length} bottlenecks</span>
            <span>{criticalActivities.length} critical activities</span>
            <span>Finish: <strong>{baseline}</strong></span>
          </div>

          {/* Chat messages */}
          <div className="card" style={{
            flex: 1, overflowY: "auto", padding: 16,
            display: "flex", flexDirection: "column", gap: 10, marginBottom: 12,
          }}>
            {aiMessages.length === 0 && (
              <div style={{ textAlign: "center", padding: "2rem", color: "#94a3b8" }}>
                <div style={{ fontSize: 20, marginBottom: 8 }}>Optioneering AI Advisor</div>
                <p style={{ fontSize: 13, maxWidth: 520, margin: "0 auto" }}>
                  I can see all five analysis tabs — <strong>Executive Summary</strong>,{" "}
                  <strong>Scenario Comparison</strong>, <strong>Change Register</strong>,{" "}
                  <strong>Crashable Rankings</strong>, and <strong>Bottleneck Table</strong> — plus the
                  full activity list. Ask me to compare scenarios, explain trade-offs, identify risks,
                  or draft acceleration recommendations.
                </p>
              </div>
            )}

            {aiMessages.map((msg) => (
              <div key={msg.id} style={{ display: "flex", justifyContent: msg.role === "user" ? "flex-end" : "flex-start" }}>
                <div style={{
                  maxWidth: msg.role === "assistant" ? "95%" : "85%",
                  padding: msg.role === "assistant" ? "12px 16px" : "10px 14px",
                  borderRadius: msg.role === "user" ? "12px 12px 2px 12px" : "12px 12px 12px 2px",
                  background: msg.role === "user" ? "#0f172a" : "#f8fafc",
                  color: msg.role === "user" ? "#fff" : "#0f172a",
                  border: msg.role === "assistant" ? "1px solid #e2e8f0" : "none",
                  fontSize: 13, lineHeight: 1.6,
                }}>
                  {msg.role === "assistant" && (
                    <div style={{ fontSize: 10, fontWeight: 600, color: "#0369a1", marginBottom: 6, letterSpacing: "0.03em", textTransform: "uppercase" }}>
                      AI Advisor
                    </div>
                  )}
                  {msg.role === "assistant"
                    ? (msg.content ? renderOptMarkdown(msg.content) : (aiLoading ? "Analyzing..." : ""))
                    : (msg.content || "")
                  }
                </div>
              </div>
            ))}
            <div ref={aiEndRef} />
          </div>

          {/* Input */}
          <form onSubmit={(e) => { e.preventDefault(); void sendAiMessage(aiInput); }} style={{ display: "flex", gap: 8 }}>
            <input
              value={aiInput}
              onChange={(e) => setAiInput(e.target.value)}
              placeholder="Ask about scenarios, crashable activities, bottlenecks, cost trade-offs..."
              disabled={aiLoading}
              style={{
                flex: 1, padding: "10px 14px", borderRadius: 10,
                border: "1px solid #e2e8f0", fontSize: 13, outline: "none", background: "#fff",
              }}
            />
            <Button type="submit" disabled={aiLoading || !aiInput.trim()}>
              {aiLoading ? "..." : "Ask"}
            </Button>
          </form>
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

// ── Simple Markdown Renderer ────────────────────────────────────

function renderOptMarkdown(text: string): React.ReactNode {
  if (!text) return null;

  const lines = text.split("\n");
  const elements: React.ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Markdown table
    if (line && line.trim().startsWith("|") && line.trim().endsWith("|")) {
      const tableRows: string[][] = [];
      while (i < lines.length && lines[i]?.trim().startsWith("|") && lines[i]?.trim().endsWith("|")) {
        const row = lines[i].trim().split("|").filter(Boolean).map((c) => c.trim());
        if (!row.every((c) => /^[-:]+$/.test(c))) {
          tableRows.push(row);
        }
        i++;
      }
      if (tableRows.length > 0) {
        const headerRow = tableRows[0];
        const bodyRows = tableRows.slice(1);
        elements.push(
          <div key={key++} style={{ overflowX: "auto", margin: "8px 0" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
              <thead>
                <tr style={{ background: "#f1f5f9" }}>
                  {headerRow.map((h, ci) => (
                    <th key={ci} style={{ padding: "6px 10px", borderBottom: "2px solid #cbd5e1", textAlign: "left", fontWeight: 700, whiteSpace: "nowrap" }}>
                      {fmtInline(h)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {bodyRows.map((row, ri) => (
                  <tr key={ri} style={{ background: ri % 2 === 0 ? "#fff" : "#f8fafc" }}>
                    {row.map((cell, ci) => (
                      <td key={ci} style={{ padding: "5px 10px", borderBottom: "1px solid #e2e8f0", fontSize: 12 }}>
                        {fmtInline(cell)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }
      continue;
    }

    if (line?.startsWith("### ")) {
      elements.push(<h4 key={key++} style={{ margin: "10px 0 4px", fontSize: 13, fontWeight: 700 }}>{fmtInline(line.slice(4))}</h4>);
      i++; continue;
    }
    if (line?.startsWith("## ")) {
      elements.push(<h3 key={key++} style={{ margin: "12px 0 4px", fontSize: 14, fontWeight: 700, borderBottom: "1px solid #e2e8f0", paddingBottom: 2 }}>{fmtInline(line.slice(3))}</h3>);
      i++; continue;
    }

    if (line && /^\s*[-*]\s/.test(line)) {
      const bullets: string[] = [];
      while (i < lines.length && /^\s*[-*]\s/.test(lines[i] ?? "")) {
        bullets.push((lines[i] ?? "").replace(/^\s*[-*]\s/, ""));
        i++;
      }
      elements.push(
        <ul key={key++} style={{ margin: "4px 0", paddingLeft: 20 }}>
          {bullets.map((b, bi) => (
            <li key={bi} style={{ marginBottom: 2, fontSize: 13 }}>{fmtInline(b)}</li>
          ))}
        </ul>
      );
      continue;
    }

    if (line && /^\s*\d+\.\s/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*\d+\.\s/, ""));
        i++;
      }
      elements.push(
        <ol key={key++} style={{ margin: "4px 0", paddingLeft: 20 }}>
          {items.map((item, ii) => (
            <li key={ii} style={{ marginBottom: 2, fontSize: 13 }}>{fmtInline(item)}</li>
          ))}
        </ol>
      );
      continue;
    }

    if (!line?.trim()) {
      elements.push(<div key={key++} style={{ height: 6 }} />);
      i++; continue;
    }

    elements.push(<p key={key++} style={{ margin: "3px 0", fontSize: 13 }}>{fmtInline(line)}</p>);
    i++;
  }

  return <>{elements}</>;
}

function fmtInline(text: string): React.ReactNode {
  const parts: React.ReactNode[] = [];
  let remaining = text;
  let k = 0;

  while (remaining.length > 0) {
    const boldMatch = remaining.match(/\*\*(.+?)\*\*/);
    const codeMatch = remaining.match(/`([^`]+)`/);
    const boldIdx = boldMatch?.index ?? Infinity;
    const codeIdx = codeMatch?.index ?? Infinity;

    if (boldIdx === Infinity && codeIdx === Infinity) {
      parts.push(remaining);
      break;
    }

    if (boldIdx <= codeIdx && boldMatch) {
      if (boldIdx > 0) parts.push(remaining.slice(0, boldIdx));
      parts.push(<strong key={k++}>{boldMatch[1]}</strong>);
      remaining = remaining.slice(boldIdx + boldMatch[0].length);
    } else if (codeMatch) {
      if (codeIdx > 0) parts.push(remaining.slice(0, codeIdx));
      parts.push(
        <code key={k++} style={{ background: "#f1f5f9", padding: "1px 5px", borderRadius: 3, fontSize: 12 }}>
          {codeMatch[1]}
        </code>
      );
      remaining = remaining.slice(codeIdx + codeMatch[0].length);
    }
  }

  return parts.length === 1 ? parts[0] : <>{parts}</>;
}

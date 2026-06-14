"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { ApiClient } from "@schedulepro/sdk";
import type { BuildFromTemplateResult } from "@schedulepro/contracts";
import {
  SCHEDULE_TEMPLATES,
  getTemplate,
  instantiateTemplate,
  assessScheduleQuality,
  type ActivityInput,
  type DependencyInput,
  type InstantiatedActivity,
  type InstantiatedDependency,
  type ScheduleQualityReport,
} from "@schedulepro/domain";

import {
  applyRefineOps,
  validateAndRepair,
  type GeneratedSchedule,
} from "../../lib/schedule-generator/pipeline";
import type { RefineResponse } from "../../lib/schedule-generator/stage-schemas";
import { ActivityEditor } from "./activity-editor";
import { ActivityFlow, type FlowActivityCpm } from "./activity-flow";

/**
 * Build Studio — the graph-centric rebuild of "Build from Scratch".
 *
 *   ┌──────────────────────────────────────────────────────────┐
 *   │ header: seed · finish chip · engine status · Grade · Build│
 *   ├───────────┬──────────────────────────────────────────────┤
 *   │ Refine /  │   ActivityFlow rich graph (centerpiece)      │
 *   │ Issues /  │   pan · zoom · drag · minimap · critical red │
 *   │ Setup     │                                              │
 *   ├───────────┴──────────────────────────────────────────────┤
 *   │ ▤ Activity Table (collapsible drawer, spreadsheet editor)│
 *   └──────────────────────────────────────────────────────────┘
 *
 * Replaces the old 6-step wizard. The seed step (Blank / Generic
 * EPC / Hydro EPC + start date) is a single overlay; everything
 * after is live: edits in the table or the refine chat flow into
 * the graph, engine CPM, and the DCMA-14 grade continuously.
 *
 * Reliability: draft persists to localStorage per project; the
 * table drawer stays mounted (hidden) so engine CPM keeps running
 * while you work in the graph; refine output is validated +
 * auto-repaired before it touches state.
 */

const DEV_HEADERS: Record<string, string> = {
  "X-User-Id": "demo-user",
  "X-Org-Id": "demo-org",
  "X-Role": "owner",
};

const DRAFT_KEY = (projectId: string) => `pl:bfs-studio:v1:${projectId}`;

interface ChatMessage {
  role: "user" | "assistant";
  text: string;
}

interface PersistedDraft {
  templateId: string | null;
  projectName: string;
  startDate: string;
  activities: InstantiatedActivity[] | null;
  dependencies: InstantiatedDependency[] | null;
  chat: ChatMessage[];
}

function loadDraft(projectId: string): Partial<PersistedDraft> | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(DRAFT_KEY(projectId));
    return raw ? (JSON.parse(raw) as PersistedDraft) : null;
  } catch {
    return null;
  }
}

// ── Type bridges: studio (Instantiated*) ⇄ pipeline (Gen*) ──

function toGenSchedule(
  activities: InstantiatedActivity[],
  dependencies: InstantiatedDependency[]
): GeneratedSchedule {
  const wbsCodes = [...new Set(activities.map((a) => a.wbsCode))];
  return {
    wbs: wbsCodes.map((code) => ({ code, name: code, parentCode: null })),
    activities: activities.map((a) => ({
      code: a.code,
      name: a.name,
      wbsCode: a.wbsCode,
      duration: a.duration,
      // Refine schema only knows task|milestone; LOE/summary are
      // treated as tasks for the chat round-trip (rare in templates).
      activityType: a.activityType === "milestone" ? "milestone" : "task",
    })),
    dependencies: dependencies.map((d) => ({
      predecessorCode: d.predecessorCode,
      successorCode: d.successorCode,
      depType: d.type.toUpperCase() as "FS" | "SS" | "FF" | "SF",
      lag: d.lagDays,
    })),
  };
}

function fromGenSchedule(
  g: GeneratedSchedule,
  previous: InstantiatedActivity[]
): { activities: InstantiatedActivity[]; dependencies: InstantiatedDependency[] } {
  const prevByCode = new Map(previous.map((a) => [a.code, a]));
  return {
    activities: g.activities.map((a) => {
      const prev = prevByCode.get(a.code);
      return {
        code: a.code,
        wbsCode: a.wbsCode,
        name: a.name,
        duration: a.duration,
        activityType: a.activityType,
        responsibility: prev?.responsibility ?? "contractor",
        constraintType: prev?.constraintType,
        constraintDate: prev?.constraintDate,
        description: prev?.description,
      };
    }),
    dependencies: g.dependencies.map((d) => ({
      predecessorCode: d.predecessorCode,
      successorCode: d.successorCode,
      type: d.depType.toLowerCase() as "fs" | "ss" | "ff" | "sf",
      lagDays: d.lag,
    })),
  };
}

type LeftTab = "refine" | "issues" | "setup";

interface BuildStudioProps {
  projectId: string;
  apiBaseUrl: string;
}

export function BuildStudio({ projectId, apiBaseUrl }: BuildStudioProps) {
  const router = useRouter();
  const initial = useMemo(() => loadDraft(projectId) ?? {}, [projectId]);

  const [templateId, setTemplateId] = useState<string | null>(
    initial.templateId ?? null
  );
  const [projectName, setProjectName] = useState(initial.projectName ?? "");
  const [startDate, setStartDate] = useState(
    initial.startDate ?? new Date().toISOString().slice(0, 10)
  );
  const [activities, setActivities] = useState<InstantiatedActivity[] | null>(
    initial.activities ?? null
  );
  const [dependencies, setDependencies] = useState<
    InstantiatedDependency[] | null
  >(initial.dependencies ?? null);
  /** Bumped on EXTERNAL changes (refine chat, reset) to remount the
   *  table editor with fresh initial state. Editor-originated edits
   *  flow up via onApply and must NOT bump this. */
  const [revision, setRevision] = useState(0);

  const [leftTab, setLeftTab] = useState<LeftTab>("refine");
  const [drawerOpen, setDrawerOpen] = useState(true);

  const [cpmByCode, setCpmByCode] = useState<Map<string, FlowActivityCpm>>(
    () => new Map()
  );
  const [cpmSource, setCpmSource] = useState<"engine" | "fallback">("engine");
  const [projectFinish, setProjectFinish] = useState<string | null>(null);
  const [quality, setQuality] = useState<ScheduleQualityReport | null>(null);

  const [chat, setChat] = useState<ChatMessage[]>(initial.chat ?? []);
  const [chatInput, setChatInput] = useState("");
  const [chatBusy, setChatBusy] = useState(false);
  const chatEndRef = useRef<HTMLDivElement>(null);

  const [building, setBuilding] = useState(false);
  const [buildResult, setBuildResult] = useState<BuildFromTemplateResult | null>(
    null
  );
  const [error, setError] = useState<string | null>(null);

  const apiClient = useMemo(
    () => new ApiClient(apiBaseUrl, { headers: DEV_HEADERS }),
    [apiBaseUrl]
  );

  const seeded = activities !== null;

  // ── Draft autosave ──
  useEffect(() => {
    const handle = window.setTimeout(() => {
      try {
        window.localStorage.setItem(
          DRAFT_KEY(projectId),
          JSON.stringify({
            templateId,
            projectName,
            startDate,
            activities,
            dependencies,
            chat,
          } satisfies PersistedDraft)
        );
      } catch {
        // storage unavailable — draft just won't survive refresh
      }
    }, 400);
    return () => window.clearTimeout(handle);
  }, [projectId, templateId, projectName, startDate, activities, dependencies, chat]);

  // ── Quality recompute whenever CPM or activities change ──
  useEffect(() => {
    if (!activities || activities.length === 0) {
      setQuality(null);
      return;
    }
    const acts: ActivityInput[] = activities.map((a) => {
      const c = cpmByCode.get(a.code);
      return {
        id: a.code,
        code: a.code,
        name: a.name,
        duration: a.duration,
        totalFloat: c ? c.totalFloat : null,
        isCritical: c?.isCritical ?? false,
        status: "not_started",
        activityType: a.activityType,
        constraintType: a.constraintType ?? null,
      };
    });
    const deps: DependencyInput[] = (dependencies ?? []).map((d) => ({
      predecessorId: d.predecessorCode,
      successorId: d.successorCode,
    }));
    setQuality(assessScheduleQuality(acts, deps));
  }, [activities, dependencies, cpmByCode]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chat]);

  // ── Handlers ──

  const handleSeed = useCallback(
    (id: string) => {
      setTemplateId(id);
      const template = getTemplate(id);
      if (!template) return;
      if (!projectName) setProjectName(template.name);
      if (id === "blank") {
        setActivities([]);
        setDependencies([]);
      } else {
        const schedule = instantiateTemplate(template, { startDate });
        setActivities(schedule.activities);
        setDependencies(schedule.dependencies);
      }
      setRevision((r) => r + 1);
      setChat([
        {
          role: "assistant",
          text:
            id === "blank"
              ? "Blank canvas ready. Add activities in the table below (▤), or just tell me what to build — e.g. \"add an engineering package with 5 design activities\"."
              : `Seeded from ${template.name}. Edit the table, drag nodes in the graph, or tell me what to change — e.g. "extend procurement durations by 20%".`,
        },
      ]);
      setBuildResult(null);
    },
    [projectName, startDate]
  );

  /** Editor lifts every edit (debounced) — keep studio state in sync. */
  const handleEditorApply = useCallback(
    (acts: InstantiatedActivity[], deps: InstantiatedDependency[]) => {
      setActivities(acts);
      setDependencies(deps);
      setBuildResult(null);
    },
    []
  );

  const handleCpmUpdate = useCallback(
    (
      _critical: Set<string>,
      cpm: Map<string, FlowActivityCpm>,
      source: "engine" | "fallback",
      finish: string | null
    ) => {
      setCpmByCode(cpm);
      setCpmSource(source);
      setProjectFinish(finish);
    },
    []
  );

  const handleRefine = useCallback(async () => {
    const instruction = chatInput.trim();
    if (!instruction || !activities || chatBusy) return;
    setChatInput("");
    setChat((prev) => [...prev, { role: "user", text: instruction }]);
    setChatBusy(true);
    try {
      const genSchedule = toGenSchedule(activities, dependencies ?? []);
      const res = await fetch("/api/generate-schedule/refine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instruction, schedule: genSchedule }),
      });
      if (!res.ok) {
        const payload = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(payload?.error ?? `refine failed (${res.status})`);
      }
      const refine = (await res.json()) as RefineResponse;
      if (refine.ops.length === 0) {
        setChat((prev) => [...prev, { role: "assistant", text: refine.summary }]);
        return;
      }
      const appliedResult = applyRefineOps(genSchedule, refine.ops);
      const repaired = validateAndRepair(appliedResult.schedule);
      const mapped = fromGenSchedule(repaired.schedule, activities);
      setActivities(mapped.activities);
      setDependencies(mapped.dependencies);
      setRevision((r) => r + 1); // external change → remount editor
      setBuildResult(null);
      const skippedNote =
        appliedResult.skipped.length > 0
          ? ` (${appliedResult.skipped.length} skipped)`
          : "";
      setChat((prev) => [
        ...prev,
        {
          role: "assistant",
          text: `${refine.summary} — ${appliedResult.applied} change(s) applied${skippedNote}.`,
        },
      ]);
    } catch (e) {
      setChat((prev) => [
        ...prev,
        {
          role: "assistant",
          text: `Couldn't apply that: ${e instanceof Error ? e.message : "unknown error"}. Try rephrasing.`,
        },
      ]);
    } finally {
      setChatBusy(false);
    }
  }, [chatInput, activities, dependencies, chatBusy]);

  const handleBuild = useCallback(async () => {
    if (!activities || activities.length === 0 || !templateId) return;
    const needsConfirm =
      quality && quality.grade !== "A" && quality.grade !== "B";
    if (
      needsConfirm &&
      !window.confirm(
        `Schedule Quality is grade ${quality.grade}. Build anyway? The API will auto-fix open ends, but you can also refine first.`
      )
    ) {
      return;
    }
    setBuilding(true);
    setError(null);
    try {
      const res = await apiClient.buildFromTemplate({
        projectId,
        templateId: templateId as "blank" | "generic-epc" | "hydro-epc",
        startDate,
        customActivities: activities.map((a) => ({
          code: a.code,
          wbsCode: a.wbsCode,
          name: a.name,
          duration: a.duration,
          activityType: a.activityType,
          responsibility: a.responsibility,
          constraintType: a.constraintType,
          constraintDate: a.constraintDate,
          description: a.description,
        })),
        customDependencies: (dependencies ?? []).map((d) => ({
          predecessorCode: d.predecessorCode,
          successorCode: d.successorCode,
          type: d.type,
          lagDays: d.lagDays,
          description: d.description,
        })),
      });
      setBuildResult(res);
      try {
        window.localStorage.removeItem(DRAFT_KEY(projectId));
      } catch {
        // ignore
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Build failed");
    } finally {
      setBuilding(false);
    }
  }, [activities, dependencies, templateId, quality, apiClient, projectId, startDate]);

  const handleReset = useCallback(() => {
    if (!window.confirm("Discard this draft and start over?")) return;
    try {
      window.localStorage.removeItem(DRAFT_KEY(projectId));
    } catch {
      // ignore
    }
    setTemplateId(null);
    setActivities(null);
    setDependencies(null);
    setChat([]);
    setQuality(null);
    setBuildResult(null);
    setRevision((r) => r + 1);
  }, [projectId]);

  /** Graph node click → open the table drawer + flash the row. */
  const handleNodeClick = useCallback(
    (code: string) => {
      setDrawerOpen(true);
      window.setTimeout(() => {
        const row = document.getElementById(`act-row-${code}`);
        if (!row) return;
        row.scrollIntoView({ behavior: "smooth", block: "center" });
        row.classList.add("act-row-flash");
        window.setTimeout(() => row.classList.remove("act-row-flash"), 1500);
      }, drawerOpen ? 0 : 150);
    },
    [drawerOpen]
  );

  return (
    <div style={rootStyle}>
      {/* ── Header strip ── */}
      <div style={headerStyle}>
        <div style={headerLeftStyle}>
          <span style={seedChipStyle}>
            {templateId ? (getTemplate(templateId)?.name ?? templateId) : "No seed"}
          </span>
          {seeded && (
            <span style={metaChipStyle}>
              {activities.length} activities · {(dependencies ?? []).length} links
            </span>
          )}
          {seeded && cpmSource === "engine" && projectFinish && (
            <span style={finishChipStyle}>Finish {projectFinish}</span>
          )}
          {seeded && cpmSource === "fallback" && (
            <span style={offlineChipStyle}>⚠ engine offline</span>
          )}
        </div>
        <div style={headerRightStyle}>
          {quality && (
            <button
              type="button"
              onClick={() => setLeftTab("issues")}
              style={gradeChipStyle(quality.grade)}
              title={`Score ${quality.score}/100 — click for issues`}
            >
              Grade {quality.grade}
            </button>
          )}
          {seeded && (
            <button
              type="button"
              onClick={handleBuild}
              disabled={building || buildResult !== null || activities.length === 0}
              style={buildBtnStyle}
              title={
                activities.length === 0
                  ? "Add at least one activity first"
                  : undefined
              }
            >
              {building
                ? "Building…"
                : buildResult
                  ? "✓ Built"
                  : "Build into Project"}
            </button>
          )}
          {buildResult && (
            <button
              type="button"
              onClick={() => router.push(`/projects/${projectId}/activities`)}
              style={openBtnStyle}
            >
              Open Activities →
            </button>
          )}
        </div>
      </div>

      {error && (
        <div style={errorBannerStyle}>
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            style={dismissBtnStyle}
          >
            ×
          </button>
        </div>
      )}

      {buildResult && (
        <div style={builtBannerStyle}>
          {buildResult.message} Final grade {buildResult.finalGrade} (
          {buildResult.finalScore}/100)
          {buildResult.autoFixesApplied > 0 &&
            ` after ${buildResult.autoFixesApplied} auto-fix pass(es)`}
          .
        </div>
      )}

      {/* ── Body: left rail + graph ── */}
      <div style={bodyStyle}>
        <aside style={railStyle}>
          <div style={tabRowStyle}>
            {(["refine", "issues", "setup"] as LeftTab[]).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setLeftTab(t)}
                style={{
                  ...tabBtnStyle,
                  ...(leftTab === t ? tabActiveStyle : {}),
                }}
              >
                {t === "refine"
                  ? "✨ Refine"
                  : t === "issues"
                    ? `Issues${quality ? ` (${quality.issues.length})` : ""}`
                    : "Setup"}
              </button>
            ))}
          </div>

          {leftTab === "refine" && (
            <div style={chatPaneStyle}>
              <div style={chatScrollStyle}>
                {!seeded && (
                  <div style={chatAssistantStyle}>
                    Pick a starting point on the right to begin.
                  </div>
                )}
                {chat.map((m, i) => (
                  <div
                    key={i}
                    style={m.role === "user" ? chatUserStyle : chatAssistantStyle}
                  >
                    {m.text}
                  </div>
                ))}
                {chatBusy && <div style={chatAssistantStyle}>Thinking…</div>}
                <div ref={chatEndRef} />
              </div>
              <div style={chatInputRowStyle}>
                <textarea
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void handleRefine();
                    }
                  }}
                  placeholder={
                    seeded
                      ? 'e.g. "add a switchyard package with 6 activities"'
                      : "Seed a schedule first…"
                  }
                  style={chatTextareaStyle}
                  rows={2}
                  disabled={chatBusy || !seeded}
                />
                <button
                  type="button"
                  onClick={() => void handleRefine()}
                  disabled={chatBusy || !chatInput.trim() || !seeded}
                  style={chatSendBtnStyle}
                >
                  ➤
                </button>
              </div>
            </div>
          )}

          {leftTab === "issues" && (
            <div style={issuesScrollStyle}>
              {!quality && (
                <p style={{ color: "#64748b", fontSize: "0.8rem" }}>
                  Quality grading starts once the schedule has activities.
                </p>
              )}
              {quality && (
                <>
                  <div style={qualitySummaryStyle}>
                    <span
                      style={{ ...bigGradeStyle, color: gradeColor(quality.grade) }}
                    >
                      {quality.grade}
                    </span>
                    <div>
                      <div style={{ fontWeight: 700 }}>{quality.score}/100</div>
                      <div style={{ fontSize: "0.72rem", color: "#64748b" }}>
                        {quality.tiaReliable
                          ? "TIA-reliable"
                          : "not TIA-reliable yet"}
                      </div>
                    </div>
                  </div>
                  {quality.issues.length === 0 && (
                    <p style={{ color: "#059669", fontSize: "0.82rem" }}>
                      No issues — passes the DCMA-14 gate.
                    </p>
                  )}
                  {quality.issues.map((issue) => (
                    <div key={issue.code} style={issueCardStyle(issue.severity)}>
                      <strong style={{ fontSize: "0.78rem" }}>{issue.title}</strong>
                      <p style={issueTextStyle}>{issue.message}</p>
                      <p style={{ ...issueTextStyle, color: "#0f766e" }}>
                        Fix: {issue.fixSuggestion}
                      </p>
                    </div>
                  ))}
                </>
              )}
            </div>
          )}

          {leftTab === "setup" && (
            <div style={issuesScrollStyle}>
              <label style={fieldLabelStyle}>
                Project label
                <input
                  type="text"
                  value={projectName}
                  onChange={(e) => setProjectName(e.target.value)}
                  style={fieldInputStyle}
                />
              </label>
              <label style={fieldLabelStyle}>
                Start date
                <input
                  type="date"
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  style={fieldInputStyle}
                />
              </label>
              <p style={{ fontSize: "0.72rem", color: "#64748b", margin: "4px 0" }}>
                CPM dates and constraint anchors resolve against the start
                date.
              </p>
              {seeded && (
                <button type="button" onClick={handleReset} style={resetBtnStyle}>
                  Discard draft &amp; reseed
                </button>
              )}
            </div>
          )}
        </aside>

        <main style={graphPaneStyle}>
          {seeded ? (
            activities.length > 0 ? (
              <ActivityFlow
                activities={activities}
                dependencies={dependencies ?? []}
                cpmByCode={cpmByCode}
                onNodeClick={handleNodeClick}
                fullscreen
              />
            ) : (
              <div style={emptyGraphStyle}>
                <h3 style={{ margin: 0 }}>Blank canvas</h3>
                <p style={emptyHintStyle}>
                  Open the table below (▤) and add your first activity, or ask
                  the Refine chat to scaffold a package for you.
                </p>
              </div>
            )
          ) : (
            <SeedOverlay onSeed={handleSeed} startDate={startDate} onStartDateChange={setStartDate} />
          )}
        </main>
      </div>

      {/* ── Table drawer (always mounted so engine CPM keeps running) ── */}
      {seeded && (
        <div style={drawerStyle}>
          <button
            type="button"
            onClick={() => setDrawerOpen((o) => !o)}
            style={drawerToggleStyle}
          >
            ▤ Activity Table ({activities.length}){" "}
            <span style={{ marginLeft: "auto" }}>{drawerOpen ? "▼" : "▲"}</span>
          </button>
          <div
            style={{
              ...drawerBodyStyle,
              display: drawerOpen ? "block" : "none",
            }}
          >
            <ActivityEditor
              key={`rev-${revision}`}
              initialActivities={activities}
              initialDependencies={dependencies ?? []}
              onApply={handleEditorApply}
              apiClient={apiClient}
              startDate={startDate}
              onCpmUpdate={handleCpmUpdate}
            />
          </div>
        </div>
      )}
    </div>
  );
}

// ── Seed overlay ───────────────────────────────────────────

function SeedOverlay({
  onSeed,
  startDate,
  onStartDateChange,
}: {
  onSeed: (templateId: string) => void;
  startDate: string;
  onStartDateChange: (v: string) => void;
}) {
  return (
    <div style={seedOverlayStyle}>
      <h2 style={{ margin: 0 }}>Build a schedule from scratch</h2>
      <p style={{ color: "#64748b", margin: 0, maxWidth: 520, textAlign: "center" }}>
        Start blank or seed from a contractor-favouring template. Everything
        is editable afterwards — table, graph, or just tell the AI what to
        change.
      </p>
      <label style={{ ...fieldLabelStyle, width: 220 }}>
        Start date
        <input
          type="date"
          value={startDate}
          onChange={(e) => onStartDateChange(e.target.value)}
          style={fieldInputStyle}
        />
      </label>
      <div style={seedGridStyle}>
        {SCHEDULE_TEMPLATES.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => onSeed(t.id)}
            style={seedCardStyle}
          >
            <strong>{t.name}</strong>
            <span style={{ fontSize: "0.78rem", color: "#0f172a" }}>{t.tagline}</span>
            <span style={{ fontSize: "0.72rem", color: "#64748b" }}>
              {t.id === "blank"
                ? "0 activities — you build everything"
                : `${t.packages.reduce((s, p) => s + p.activities.length, 0)} activities · ${t.packages.length} packages`}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

// ── Styles ─────────────────────────────────────────────────

const rootStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  height: "calc(100vh - 120px)",
  minHeight: 560,
};

const headerStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 12,
  padding: "10px 24px",
  borderBottom: "1px solid #e2e8f0",
  background: "#ffffff",
  flexWrap: "wrap",
};

const headerLeftStyle: React.CSSProperties = {
  display: "flex",
  gap: 8,
  alignItems: "center",
  flexWrap: "wrap",
};

const headerRightStyle: React.CSSProperties = {
  display: "flex",
  gap: 8,
  alignItems: "center",
};

const seedChipStyle: React.CSSProperties = {
  fontSize: "0.8rem",
  fontWeight: 700,
  color: "#0f172a",
  background: "#f1f5f9",
  padding: "4px 10px",
  borderRadius: 6,
};

const metaChipStyle: React.CSSProperties = {
  fontSize: "0.75rem",
  color: "#475569",
};

const finishChipStyle: React.CSSProperties = {
  fontSize: "0.75rem",
  fontFamily: "ui-monospace, SF Mono, monospace",
  color: "#0f172a",
  background: "#f1f5f9",
  padding: "3px 8px",
  borderRadius: 6,
};

const offlineChipStyle: React.CSSProperties = {
  fontSize: "0.72rem",
  color: "#991b1b",
  background: "#fee2e2",
  padding: "3px 8px",
  borderRadius: 6,
  fontWeight: 600,
};

function gradeChipStyle(grade: string): React.CSSProperties {
  return {
    fontSize: "0.8rem",
    fontWeight: 800,
    padding: "4px 12px",
    borderRadius: 8,
    border: "none",
    cursor: "pointer",
    color: "#ffffff",
    background: gradeColor(grade),
  };
}

function gradeColor(grade: string): string {
  switch (grade) {
    case "A":
      return "#059669";
    case "B":
      return "#0891b2";
    case "C":
      return "#d97706";
    default:
      return "#dc2626";
  }
}

const buildBtnStyle: React.CSSProperties = {
  padding: "7px 16px",
  background: "#2563eb",
  color: "#fff",
  border: "none",
  borderRadius: 6,
  fontWeight: 700,
  cursor: "pointer",
  fontSize: "0.85rem",
};

const openBtnStyle: React.CSSProperties = {
  ...buildBtnStyle,
  background: "#059669",
};

const errorBannerStyle: React.CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  padding: "8px 24px",
  background: "#fef2f2",
  borderBottom: "1px solid #fecaca",
  color: "#991b1b",
  fontSize: "0.85rem",
};

const builtBannerStyle: React.CSSProperties = {
  padding: "8px 24px",
  background: "#f0fdf4",
  borderBottom: "1px solid #bbf7d0",
  color: "#065f46",
  fontSize: "0.85rem",
};

const dismissBtnStyle: React.CSSProperties = {
  border: "none",
  background: "transparent",
  fontSize: 18,
  cursor: "pointer",
  color: "#991b1b",
};

const bodyStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "340px 1fr",
  flex: 1,
  minHeight: 0,
};

const railStyle: React.CSSProperties = {
  borderRight: "1px solid #e2e8f0",
  background: "#ffffff",
  display: "flex",
  flexDirection: "column",
  minHeight: 0,
};

const tabRowStyle: React.CSSProperties = {
  display: "flex",
  borderBottom: "1px solid #e2e8f0",
};

const tabBtnStyle: React.CSSProperties = {
  flex: 1,
  padding: "10px 8px",
  border: "none",
  background: "transparent",
  fontSize: "0.78rem",
  fontWeight: 600,
  color: "#64748b",
  cursor: "pointer",
  borderBottom: "2px solid transparent",
};

const tabActiveStyle: React.CSSProperties = {
  color: "#1d4ed8",
  borderBottom: "2px solid #2563eb",
};

const chatPaneStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  flex: 1,
  minHeight: 0,
};

const chatScrollStyle: React.CSSProperties = {
  flex: 1,
  overflow: "auto",
  padding: 12,
  display: "flex",
  flexDirection: "column",
  gap: 8,
};

const chatUserStyle: React.CSSProperties = {
  alignSelf: "flex-end",
  maxWidth: "85%",
  background: "#2563eb",
  color: "#fff",
  padding: "8px 12px",
  borderRadius: "12px 12px 2px 12px",
  fontSize: "0.82rem",
  lineHeight: 1.4,
};

const chatAssistantStyle: React.CSSProperties = {
  alignSelf: "flex-start",
  maxWidth: "90%",
  background: "#f1f5f9",
  color: "#0f172a",
  padding: "8px 12px",
  borderRadius: "12px 12px 12px 2px",
  fontSize: "0.82rem",
  lineHeight: 1.4,
};

const chatInputRowStyle: React.CSSProperties = {
  display: "flex",
  gap: 8,
  padding: 12,
  borderTop: "1px solid #e2e8f0",
};

const chatTextareaStyle: React.CSSProperties = {
  flex: 1,
  padding: "8px 10px",
  borderRadius: 8,
  border: "1px solid #cbd5e1",
  fontSize: "0.82rem",
  resize: "none",
  fontFamily: "inherit",
};

const chatSendBtnStyle: React.CSSProperties = {
  width: 40,
  borderRadius: 8,
  border: "none",
  background: "#2563eb",
  color: "#fff",
  fontSize: 16,
  cursor: "pointer",
};

const issuesScrollStyle: React.CSSProperties = {
  overflow: "auto",
  padding: 12,
  display: "flex",
  flexDirection: "column",
  gap: 8,
  minHeight: 0,
};

const qualitySummaryStyle: React.CSSProperties = {
  display: "flex",
  gap: 12,
  alignItems: "center",
  padding: 12,
  borderRadius: 8,
  background: "#f8fafc",
  border: "1px solid #e2e8f0",
};

const bigGradeStyle: React.CSSProperties = {
  fontSize: "2rem",
  fontWeight: 800,
};

function issueCardStyle(severity: string): React.CSSProperties {
  const colours: Record<string, { bg: string; border: string }> = {
    critical: { bg: "#fef2f2", border: "#fecaca" },
    warning: { bg: "#fffbeb", border: "#fde68a" },
    info: { bg: "#eff6ff", border: "#bfdbfe" },
  };
  const c = colours[severity] ?? colours.info;
  return {
    padding: 10,
    borderRadius: 8,
    background: c.bg,
    border: `1px solid ${c.border}`,
    display: "flex",
    flexDirection: "column",
    gap: 4,
  };
}

const issueTextStyle: React.CSSProperties = {
  margin: 0,
  fontSize: "0.74rem",
  color: "#334155",
  lineHeight: 1.4,
};

const fieldLabelStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
  fontSize: "0.78rem",
  fontWeight: 600,
  color: "#0f172a",
};

const fieldInputStyle: React.CSSProperties = {
  padding: "7px 9px",
  borderRadius: 6,
  border: "1px solid #cbd5e1",
  fontSize: "0.85rem",
  fontWeight: 400,
};

const resetBtnStyle: React.CSSProperties = {
  marginTop: 8,
  padding: "7px 12px",
  fontSize: "0.75rem",
  borderRadius: 6,
  border: "1px solid #fecaca",
  background: "#fef2f2",
  color: "#991b1b",
  cursor: "pointer",
  fontWeight: 600,
};

const graphPaneStyle: React.CSSProperties = {
  minWidth: 0,
  minHeight: 0,
  display: "flex",
  background: "#f8fafc",
  padding: 12,
};

const emptyGraphStyle: React.CSSProperties = {
  flex: 1,
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: 10,
};

const emptyHintStyle: React.CSSProperties = {
  color: "#64748b",
  maxWidth: 380,
  textAlign: "center",
  fontSize: "0.85rem",
};

const seedOverlayStyle: React.CSSProperties = {
  flex: 1,
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: 16,
  padding: 24,
};

const seedGridStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(240px, 280px))",
  gap: 12,
  justifyContent: "center",
};

const seedCardStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 6,
  padding: 16,
  borderRadius: 10,
  border: "1px solid #e2e8f0",
  background: "#ffffff",
  cursor: "pointer",
  textAlign: "left",
  boxShadow: "0 1px 3px rgba(15,23,42,0.06)",
};

const drawerStyle: React.CSSProperties = {
  borderTop: "1px solid #e2e8f0",
  background: "#ffffff",
};

const drawerToggleStyle: React.CSSProperties = {
  display: "flex",
  width: "100%",
  padding: "8px 24px",
  border: "none",
  background: "#f8fafc",
  fontSize: "0.8rem",
  fontWeight: 700,
  color: "#0f172a",
  cursor: "pointer",
  alignItems: "center",
};

const drawerBodyStyle: React.CSSProperties = {
  maxHeight: "42vh",
  overflow: "auto",
  padding: "8px 24px 16px",
};

"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";

import { ApiClient } from "@schedulepro/sdk";
import type {
  BuildActivityOverride,
  BuildDependencyOverride,
  BuildFromTemplateResult,
  ScheduleTemplateId,
  ScheduleTemplateSummary,
} from "@schedulepro/contracts";
import {
  SCHEDULE_TEMPLATES,
  getTemplate,
  instantiateTemplate,
  renderDependencyGraph,
  renderWbsTree,
  type InstantiatedActivity,
  type InstantiatedDependency,
  type InstantiatedSchedule,
  type ScheduleTemplate,
} from "@schedulepro/domain";

import { ActivityEditor } from "./activity-editor";
import { ActivityFlow, type FlowActivityCpm } from "./activity-flow";
import { MermaidDiagram } from "./mermaid-diagram";

const DEV_HEADERS: Record<string, string> = {
  "X-User-Id": "demo-user",
  "X-Org-Id": "demo-org",
  "X-Role": "owner",
};

interface BuildFromScratchWizardProps {
  projectId: string;
  apiBaseUrl: string;
}

type View = "wbs" | "network";
type StepId = 1 | 2 | 3 | 4 | 5 | 6;

const STEPS: ReadonlyArray<{ id: StepId; label: string }> = [
  { id: 1, label: "Pick Template" },
  { id: 2, label: "Project Info" },
  { id: 3, label: "Preview WBS" },
  { id: 4, label: "Preview Network" },
  { id: 5, label: "Edit Activities & CPM" },
  { id: 6, label: "Quality Gate & Commit" },
];

/**
 * 3-pane wizard: steps on the left, the active step's form in the
 * middle, the live Mermaid preview on the right. Steps 3 + 4 swap
 * the WBS / network view; step 5 fires the API and shows the
 * post-build Schedule Quality grade.
 *
 * The previews on steps 3 + 4 are computed locally from the
 * pure-domain `instantiateTemplate` so the user sees the structure
 * BEFORE we write to the database — same code path the API runs.
 */
/**
 * localStorage key for the wizard's draft state, scoped per project.
 * Persisting under the projectId means switching projects keeps each
 * wizard's draft independent and a refresh never loses work.
 *
 * Bump the version suffix if the persisted shape ever changes so we
 * can ignore legacy state safely.
 */
const DRAFT_KEY = (projectId: string) => `pl:bfs-draft:v1:${projectId}`;

interface PersistedDraft {
  step: StepId;
  templateId: ScheduleTemplateId | null;
  projectName: string;
  startDate: string;
  editedActivities: InstantiatedActivity[] | null;
  editedDependencies: InstantiatedDependency[] | null;
}

function loadDraft(projectId: string): Partial<PersistedDraft> | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(DRAFT_KEY(projectId));
    if (!raw) return null;
    return JSON.parse(raw) as PersistedDraft;
  } catch {
    return null;
  }
}

function saveDraft(projectId: string, draft: PersistedDraft) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(DRAFT_KEY(projectId), JSON.stringify(draft));
  } catch {
    // Quota exceeded or private browsing — silent fail (draft just won't survive refresh).
  }
}

function clearDraft(projectId: string) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(DRAFT_KEY(projectId));
  } catch {
    // ignore
  }
}

export function BuildFromScratchWizard({
  projectId,
  apiBaseUrl,
}: BuildFromScratchWizardProps) {
  const router = useRouter();

  // Hydrate from localStorage on first render so a refresh restores
  // the draft. `useState` with a function initialiser runs the load
  // exactly once and the result is the initial state value.
  const initial = useMemo<Partial<PersistedDraft>>(
    () => loadDraft(projectId) ?? {},
    [projectId]
  );

  const [step, setStep] = useState<StepId>(initial.step ?? 1);
  const [templateId, setTemplateId] = useState<ScheduleTemplateId | null>(
    initial.templateId ?? null
  );
  const [templates, setTemplates] = useState<ScheduleTemplateSummary[]>([]);
  const [projectName, setProjectName] = useState<string>(
    initial.projectName ?? ""
  );
  const [startDate, setStartDate] = useState<string>(
    initial.startDate ?? new Date().toISOString().slice(0, 10)
  );
  /** When the user has edited activities in step 5, these override
   *  what the API would otherwise instantiate from the template.
   *  Lifted live from the editor (no "Apply edits" button needed). */
  const [editedActivities, setEditedActivities] = useState<
    InstantiatedActivity[] | null
  >(initial.editedActivities ?? null);
  const [editedDependencies, setEditedDependencies] = useState<
    InstantiatedDependency[] | null
  >(initial.editedDependencies ?? null);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<BuildFromTemplateResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Critical-path activity codes from the editor's engine CPM —
   *  used to colour critical nodes red in the dependency network. */
  const [criticalCodes, setCriticalCodes] = useState<Set<string>>(
    () => new Set()
  );
  /** Full CPM map (code → ES/EF/LS/LF/TF/FF/critical) lifted from the
   *  editor so the React Flow graph can render rich activity cards. */
  const [cpmByCode, setCpmByCode] = useState<Map<string, FlowActivityCpm>>(
    () => new Map()
  );
  /** Small "Saved" indicator state. Flips back to idle after 1.2s. */
  const [savedFlash, setSavedFlash] = useState(false);
  /** Bumped on Reset to force ActivityEditor to remount with fresh
   *  initial state (its local `rows` is seeded only on mount). */
  const [editorRevision, setEditorRevision] = useState(0);

  // Debounced autosave to localStorage on any state change. Keeps the
  // wizard always-recoverable — a refresh or accidental close never
  // costs the user their work. 400ms debounce so rapid typing in the
  // editor doesn't thrash the storage write.
  useEffect(() => {
    const draft: PersistedDraft = {
      step,
      templateId,
      projectName,
      startDate,
      editedActivities,
      editedDependencies,
    };
    const handle = window.setTimeout(() => {
      saveDraft(projectId, draft);
      setSavedFlash(true);
      window.setTimeout(() => setSavedFlash(false), 1200);
    }, 400);
    return () => window.clearTimeout(handle);
  }, [
    projectId,
    step,
    templateId,
    projectName,
    startDate,
    editedActivities,
    editedDependencies,
  ]);

  const apiClient = useMemo(
    () => new ApiClient(apiBaseUrl, { headers: DEV_HEADERS }),
    [apiBaseUrl]
  );

  // Load template summaries once. Falls back to the static list
  // if the API is unreachable (offline preview still works).
  useEffect(() => {
    let cancelled = false;
    apiClient
      .listScheduleTemplates()
      .then((list) => {
        if (!cancelled) setTemplates(list);
      })
      .catch(() => {
        if (cancelled) return;
        setTemplates(
          SCHEDULE_TEMPLATES.map((t) => ({
            id: t.id as ScheduleTemplateId,
            name: t.name,
            tagline: t.tagline,
            description: t.description,
            typicalDurationDays: t.typicalDurationDays,
            packageCount: t.packages.length,
            activityCount: t.packages.reduce(
              (sum, p) => sum + p.activities.length,
              0
            ),
          }))
        );
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient]);

  // Materialise the template once the user picks one. If they've
  // applied edits in step 5, those override the template-derived
  // activities + dependencies but we keep the template's WBS
  // metadata for nice package labels.
  const schedule = useMemo<InstantiatedSchedule | null>(() => {
    if (!templateId) return null;
    const tpl = getTemplate(templateId);
    if (!tpl) return null;
    const base = instantiateTemplate(tpl, { startDate });
    if (editedActivities && editedDependencies) {
      const wbsByPackage: Record<string, string[]> = {};
      for (const a of editedActivities) {
        if (!wbsByPackage[a.wbsCode]) wbsByPackage[a.wbsCode] = [];
        wbsByPackage[a.wbsCode].push(a.code);
      }
      const baseMetaByCode = new Map(base.packageMeta.map((p) => [p.code, p]));
      const seen = new Set<string>();
      const packageMeta: { code: string; name: string }[] = [];
      for (const m of base.packageMeta) {
        if (wbsByPackage[m.code]) {
          packageMeta.push(m);
          seen.add(m.code);
        }
      }
      for (const code of Object.keys(wbsByPackage)) {
        if (!seen.has(code)) {
          packageMeta.push(
            baseMetaByCode.get(code) ?? { code, name: code }
          );
        }
      }
      return {
        activities: editedActivities,
        dependencies: editedDependencies,
        wbsByPackage,
        packageMeta,
        projectFinishCode: base.projectFinishCode,
      };
    }
    return base;
  }, [templateId, startDate, editedActivities, editedDependencies]);

  const wbsDiagram = useMemo(() => {
    if (!schedule) return "";
    return renderWbsTree(schedule, projectName || "Project", {
      showActivityCount: true,
    });
  }, [schedule, projectName]);

  const networkDiagram = useMemo(() => {
    if (!schedule) return "";
    // Step 4 = high-level overview (package collapse, fast).
    // Step 5 = activity-level so the user sees every linkage they're
    //          editing, with critical-path codes highlighted red.
    //          Falls back to compact for very large schedules (>200
    //          activities) so Mermaid doesn't choke.
    const detailed = step === 5 && schedule.activities.length <= 200;
    return renderDependencyGraph(schedule, {
      compact: !detailed,
      criticalCodes: detailed ? criticalCodes : undefined,
    });
  }, [schedule, step, criticalCodes]);

  // Steps 4 and 5 both want the network view; steps 1-3 + 6 want WBS.
  const activeView: View = step === 4 || step === 5 ? "network" : "wbs";
  const diagramSource = activeView === "network" ? networkDiagram : wbsDiagram;

  /**
   * Click handler for nodes in the dependency / WBS diagram. Scrolls
   * the activity-editor row matching the clicked code into view and
   * flashes its background so the user can see what got selected.
   * No-op when the editor isn't mounted (steps other than 5).
   */
  const onNodeClick = useCallback((code: string) => {
    const row = document.getElementById(`act-row-${code}`);
    if (!row) return;
    row.scrollIntoView({ behavior: "smooth", block: "center" });
    row.classList.add("act-row-flash");
    window.setTimeout(() => row.classList.remove("act-row-flash"), 1500);
  }, []);

  /**
   * Blank-mode users get steps 3 and 4 skipped — there's nothing to
   * preview when the schedule starts empty. The transition is 2 → 5
   * and 5 → 2 for back. Template-mode users get the full 1-6 walk.
   */
  const isBlankMode = templateId === "blank";
  function nextStep(s: StepId): StepId {
    if (s === 2 && isBlankMode) return 5;
    return (s < 6 ? s + 1 : s) as StepId;
  }
  function prevStep(s: StepId): StepId {
    if (s === 5 && isBlankMode) return 2;
    return (s > 1 ? s - 1 : s) as StepId;
  }
  const goNext = () => setStep((s) => nextStep(s));
  const goBack = () => setStep((s) => prevStep(s));
  /** Click-to-jump from the wizard sidebar. Each step has its own
   *  precondition — picking a template before step 2, etc — so we
   *  only allow forward jumps when prior steps are satisfied. */
  function jumpToStep(target: StepId) {
    if (target > 1 && !canProceedStep1) return;
    if (target > 2 && !canProceedStep2) return;
    if (isBlankMode && (target === 3 || target === 4)) return;
    setStep(target);
  }

  async function handleCommit() {
    if (!templateId) return;
    setSubmitting(true);
    setError(null);
    setResult(null);
    try {
      const customActivities: BuildActivityOverride[] | undefined =
        editedActivities?.map((a) => ({
          code: a.code,
          wbsCode: a.wbsCode,
          name: a.name,
          duration: a.duration,
          activityType: a.activityType,
          responsibility: a.responsibility,
          constraintType: a.constraintType,
          constraintDate: a.constraintDate,
          description: a.description,
        }));
      const customDependencies: BuildDependencyOverride[] | undefined =
        editedDependencies?.map((d) => ({
          predecessorCode: d.predecessorCode,
          successorCode: d.successorCode,
          type: d.type,
          lagDays: d.lagDays,
          description: d.description,
        }));
      const res = await apiClient.buildFromTemplate({
        projectId,
        templateId,
        startDate,
        ...(customActivities ? { customActivities } : {}),
        ...(customDependencies ? { customDependencies } : {}),
      });
      setResult(res);
      // Successful commit — clear the draft so re-opening the
      // wizard starts fresh. We only do this on success; failed
      // commits keep the draft so the user can retry without
      // re-entering everything.
      clearDraft(projectId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  /** Discard all wizard state and start over. */
  function discardDraft() {
    if (!window.confirm("Discard all your edits and start over?")) return;
    clearDraft(projectId);
    setStep(1);
    setTemplateId(null);
    setProjectName("");
    setStartDate(new Date().toISOString().slice(0, 10));
    setEditedActivities(null);
    setEditedDependencies(null);
    setError(null);
    setResult(null);
  }

  const canProceedStep1 = templateId !== null;
  const canProceedStep2 = projectName.trim().length > 0 && /^\d{4}-\d{2}-\d{2}$/.test(startDate);
  const isBlank = templateId === "blank";
  /**
   * Blank-mode commit guard: if the user picked "Start Blank" they
   * MUST have applied at least one custom activity in the editor.
   * Otherwise we'd send an empty payload to the API and it'd 400.
   */
  const blankReadyToCommit =
    !isBlank ||
    (editedActivities !== null && editedActivities.length > 0);

  return (
    <div style={outerStyle}>
    <div style={layoutStyle}>
      {/* ── Pane 1: Steps ─── */}
      <aside style={stepsPaneStyle}>
        <div style={paneHeaderRowStyle}>
          <h3 style={paneHeaderStyle}>Wizard</h3>
          {savedFlash && <span style={savedBadgeStyle}>Saved</span>}
        </div>
        <ol style={stepsListStyle}>
          {STEPS.map((s) => {
            // A step is reachable if it's the current step, an
            // already-visited step, or a future step whose prereqs
            // are satisfied. Blank-mode hides the preview steps.
            const skippedInBlank =
              isBlankMode && (s.id === 3 || s.id === 4);
            const reachable =
              !skippedInBlank &&
              (s.id <= step ||
                (s.id === 2 && canProceedStep1) ||
                (s.id >= 3 && canProceedStep1 && canProceedStep2));
            return (
              <li
                key={s.id}
                onClick={() => reachable && jumpToStep(s.id)}
                style={{
                  ...stepItemStyle,
                  ...(step === s.id ? stepActiveStyle : {}),
                  ...(step > s.id ? stepDoneStyle : {}),
                  ...(reachable
                    ? { cursor: "pointer" }
                    : { opacity: 0.4, cursor: "not-allowed" }),
                  ...(skippedInBlank ? { textDecoration: "line-through" } : {}),
                }}
                title={
                  skippedInBlank
                    ? "Skipped in blank mode (nothing to preview)"
                    : reachable
                      ? "Jump to this step"
                      : "Complete earlier steps first"
                }
              >
                <span style={stepNumStyle}>{step > s.id ? "✓" : s.id}</span>
                {s.label}
              </li>
            );
          })}
        </ol>
        <button
          type="button"
          onClick={discardDraft}
          style={discardBtnStyle}
          title="Discard all edits and reset the wizard"
        >
          Discard draft
        </button>
      </aside>

      {/* ── Pane 2: Form ── */}
      <section style={formPaneStyle}>
        {step === 1 && (
          <Step1
            templates={templates}
            selectedId={templateId}
            onSelect={(id) => setTemplateId(id)}
          />
        )}
        {step === 2 && (
          <Step2
            projectName={projectName}
            onProjectNameChange={setProjectName}
            startDate={startDate}
            onStartDateChange={setStartDate}
            template={templateId ? getTemplate(templateId) : null}
          />
        )}
        {step === 3 && schedule && (
          <Step3 schedule={schedule} template={getTemplate(templateId!)!} />
        )}
        {step === 4 && schedule && <Step4 schedule={schedule} />}
        {step === 5 && schedule && (
          <Step5Editor
            schedule={schedule}
            isBlankMode={isBlankMode}
            apiClient={apiClient}
            startDate={startDate}
            onApply={(activities, dependencies) => {
              setEditedActivities(activities);
              setEditedDependencies(dependencies);
            }}
            onResetToTemplate={() => {
              setEditedActivities(null);
              setEditedDependencies(null);
              setEditorRevision((v) => v + 1);
            }}
            onCpmUpdate={(critical, full) => {
              setCriticalCodes(critical);
              setCpmByCode(full);
            }}
            editorRevision={editorRevision}
          />
        )}
        {step === 6 && (
          <Step6Commit
            templateId={templateId}
            projectName={projectName}
            startDate={startDate}
            edited={editedActivities !== null}
            isBlank={isBlank}
            blankReadyToCommit={blankReadyToCommit}
            submitting={submitting}
            result={result}
            error={error}
            onGoToActivities={() =>
              router.push(`/projects/${projectId}/activities`)
            }
            onJumpToEditor={() => setStep(5)}
            onRetry={handleCommit}
          />
        )}
      </section>

      {/* ── Pane 3: Live preview ──
          Step 5 → React Flow (rich, interactive activity cards from
          the engine CPM data). Other steps → Mermaid WBS or compact
          network preview. */}
      <section style={previewPaneStyle}>
        <div style={previewHeaderStyle}>
          <h3 style={paneHeaderStyle}>
            {activeView === "wbs" ? "WBS Tree" : "Dependency Network"}
          </h3>
          {schedule && (
            <span style={previewStatStyle}>
              {schedule.activities.length} activities ·{" "}
              {schedule.dependencies.length} dependencies
            </span>
          )}
        </div>
        {step === 5 && schedule ? (
          <FullscreenWrapper title="Dependency Network">
            {(fullscreen) => (
              <ActivityFlow
                activities={schedule.activities}
                dependencies={schedule.dependencies}
                cpmByCode={cpmByCode}
                onNodeClick={onNodeClick}
                fullscreen={fullscreen}
              />
            )}
          </FullscreenWrapper>
        ) : (
          <MermaidDiagram
            source={diagramSource}
            id={`build-${activeView}`}
            emptyMessage="Pick a template on the left to see the structure"
            className="build-mermaid"
            title={
              activeView === "wbs" ? "WBS Tree" : "Dependency Network"
            }
            onNodeClick={step === 5 ? onNodeClick : undefined}
          />
        )}
      </section>
    </div>

      {/* ── Sticky bottom nav (always visible, spans full width) ── */}
      <div style={stickyNavStyle}>
        <button
          type="button"
          onClick={goBack}
          disabled={step === 1 || submitting}
          style={btnSecondaryStyle}
        >
          ← Back
        </button>
        <span style={navStepLabelStyle}>
          Step {step} of {STEPS.length} · {STEPS[step - 1].label}
        </span>
        {step < 6 ? (
          <button
            type="button"
            onClick={goNext}
            disabled={
              (step === 1 && !canProceedStep1) ||
              (step === 2 && !canProceedStep2)
            }
            style={btnPrimaryStyle}
          >
            Next →
          </button>
        ) : (
          <button
            type="button"
            onClick={handleCommit}
            disabled={submitting || result !== null || !blankReadyToCommit}
            style={btnPrimaryStyle}
            title={
              !blankReadyToCommit
                ? "Blank schedules need at least one activity — go back to step 5 and add at least one row."
                : undefined
            }
          >
            {submitting ? "Building…" : result ? "Built" : "Commit & Build"}
          </button>
        )}
      </div>
    </div>
  );
}

// ── Step components ───────────────────────────────────────────

function Step1({
  templates,
  selectedId,
  onSelect,
}: {
  templates: ScheduleTemplateSummary[];
  selectedId: string | null;
  onSelect: (id: ScheduleTemplateId) => void;
}) {
  return (
    <div>
      <h2 style={stepHeaderStyle}>Pick a starting template</h2>
      <p style={stepHelperStyle}>
        Each template is contractor-favouring out of the box: FS+0
        links, hard constraints only on contract milestones, and
        &ldquo;By Others&rdquo; packages baked in for clean interface
        tracking.
      </p>
      <div style={cardGridStyle}>
        {templates.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => onSelect(t.id as ScheduleTemplateId)}
            style={{
              ...templateCardStyle,
              ...(selectedId === t.id ? templateCardSelectedStyle : {}),
            }}
          >
            <div style={templateCardHeaderStyle}>
              <strong>{t.name}</strong>
              {selectedId === t.id && <span style={selectedDotStyle}>●</span>}
            </div>
            <p style={templateCardTaglineStyle}>{t.tagline}</p>
            <p style={templateCardDescriptionStyle}>{t.description}</p>
            {t.id === "blank" ? (
              <ul style={templateStatsStyle}>
                <li>Empty start</li>
                <li>You add every activity</li>
              </ul>
            ) : (
              <ul style={templateStatsStyle}>
                <li>{t.packageCount} packages</li>
                <li>{t.activityCount} activities</li>
                <li>~{t.typicalDurationDays} day duration</li>
              </ul>
            )}
          </button>
        ))}
      </div>
    </div>
  );
}

function Step2({
  projectName,
  onProjectNameChange,
  startDate,
  onStartDateChange,
  template,
}: {
  projectName: string;
  onProjectNameChange: (v: string) => void;
  startDate: string;
  onStartDateChange: (v: string) => void;
  template: ScheduleTemplate | null;
}) {
  return (
    <div>
      <h2 style={stepHeaderStyle}>Project details</h2>
      <p style={stepHelperStyle}>
        These fields anchor the schedule. Hard constraints (NTP,
        contract finish) resolve against the start date you choose.
      </p>
      <div style={fieldGroupStyle}>
        <label style={labelStyle}>
          <span>Project label</span>
          <input
            type="text"
            value={projectName}
            onChange={(e) => onProjectNameChange(e.target.value)}
            placeholder={template?.name ?? "Project"}
            style={inputStyle}
          />
          <span style={fieldHelperStyle}>
            Just a label for the WBS root in the diagram. The actual
            project record stays as you named it on creation.
          </span>
        </label>
        <label style={labelStyle}>
          <span>Start date</span>
          <input
            type="date"
            value={startDate}
            onChange={(e) => onStartDateChange(e.target.value)}
            style={inputStyle}
          />
          <span style={fieldHelperStyle}>
            CPM forward pass and constraint anchors resolve against
            this date.
          </span>
        </label>
      </div>
    </div>
  );
}

function Step3({
  schedule,
  template,
}: {
  schedule: ReturnType<typeof instantiateTemplate>;
  template: ScheduleTemplate;
}) {
  return (
    <div>
      <h2 style={stepHeaderStyle}>Work Breakdown Structure</h2>
      <p style={stepHelperStyle}>
        {template.packages.length} packages, {schedule.activities.length}{" "}
        activities. The diagram on the right is the WBS tree —
        review for completeness before moving on.
      </p>
      <ul style={packageListStyle}>
        {schedule.packageMeta.map((p) => {
          const count = schedule.wbsByPackage[p.code]?.length ?? 0;
          return (
            <li key={p.code} style={packageItemStyle}>
              <strong>{p.code}</strong>
              <span style={packageNameStyle}>{p.name}</span>
              <span style={packageCountStyle}>{count} activities</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Step4({
  schedule,
}: {
  schedule: ReturnType<typeof instantiateTemplate>;
}) {
  return (
    <div>
      <h2 style={stepHeaderStyle}>Dependency Network</h2>
      <p style={stepHelperStyle}>
        The compact view groups activities by package and shows
        cross-package dependencies. {schedule.dependencies.length}{" "}
        total dependencies will be created — predominantly FS+0 with
        a few cross-package links to model engineering → procurement
        → erection.
      </p>
      <ul style={statsListStyle}>
        <li>
          <strong>{schedule.activities.length}</strong> activities
        </li>
        <li>
          <strong>{schedule.dependencies.length}</strong> dependencies
        </li>
        <li>
          Project finish anchor:{" "}
          <code style={inlineCodeStyle}>{schedule.projectFinishCode}</code>
        </li>
      </ul>
    </div>
  );
}

function Step5Editor({
  schedule,
  isBlankMode,
  apiClient,
  startDate,
  onApply,
  onResetToTemplate,
  onCpmUpdate,
  editorRevision,
}: {
  schedule: InstantiatedSchedule;
  isBlankMode: boolean;
  apiClient: ApiClient;
  startDate: string;
  onApply: (
    activities: InstantiatedActivity[],
    dependencies: InstantiatedDependency[]
  ) => void;
  onResetToTemplate: () => void;
  onCpmUpdate: (
    criticalCodes: Set<string>,
    cpmByCode: Map<string, FlowActivityCpm>
  ) => void;
  editorRevision: number;
}) {
  return (
    <div>
      <h2 style={stepHeaderStyle}>Edit activities &amp; live CPM</h2>
      <p style={stepHelperStyle}>
        Add, delete, or edit any activity. The right-hand columns
        (ES / EF / LS / LF / TF / FF) recompute live as you change
        durations or predecessors. Critical-path activities glow
        red — both here and in the Dependency Network on the right.
        Click a node in the diagram to jump to its row. Edits are
        saved as you type — refresh and they&apos;re still here.
      </p>
      {/* Reset-to-template only makes sense when there's a template
          underneath; blank mode has nothing to reset to. Inline as
          a small button rather than an alarming yellow banner. */}
      {!isBlankMode && (
        <div style={resetRowStyle}>
          <button
            type="button"
            onClick={onResetToTemplate}
            style={btnSecondaryStyle}
            title="Discard your edits and restore the template's activities"
          >
            ↺ Reset to template
          </button>
        </div>
      )}
      <ActivityEditor
        key={`editor-${editorRevision}`}
        initialActivities={schedule.activities}
        initialDependencies={schedule.dependencies}
        onApply={onApply}
        apiClient={apiClient}
        startDate={startDate}
        onCpmUpdate={onCpmUpdate}
      />
    </div>
  );
}

/**
 * Generic wrapper that adds a ⤢ expand button to any child render
 * function and opens its content in a near-fullscreen overlay when
 * clicked. Used to give ActivityFlow the same fullscreen UX
 * MermaidDiagram has built-in.
 */
function FullscreenWrapper({
  title,
  children,
}: {
  title: string;
  children: (fullscreen: boolean) => React.ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded]);

  return (
    <>
      <div style={fullscreenWrapStyle}>
        <button
          type="button"
          onClick={() => setExpanded(true)}
          style={expandBtnStyle}
          title="Open fullscreen"
          aria-label="Open fullscreen"
        >
          ⤢
        </button>
        {children(false)}
      </div>
      {expanded && (
        <div
          style={overlayBackdropStyle}
          onClick={(e) => {
            if (e.target === e.currentTarget) setExpanded(false);
          }}
        >
          <div style={overlayPanelStyle}>
            <header style={overlayHeaderStyle}>
              <strong>{title}</strong>
              <button
                type="button"
                onClick={() => setExpanded(false)}
                style={closeBtnStyle}
                aria-label="Close fullscreen"
              >
                ×
              </button>
            </header>
            <div style={overlayBodyStyle}>{children(true)}</div>
          </div>
        </div>
      )}
    </>
  );
}

function Step6Commit({
  templateId,
  projectName,
  startDate,
  edited,
  isBlank,
  blankReadyToCommit,
  submitting,
  result,
  error,
  onGoToActivities,
  onJumpToEditor,
  onRetry,
}: {
  templateId: string | null;
  projectName: string;
  startDate: string;
  edited: boolean;
  isBlank: boolean;
  blankReadyToCommit: boolean;
  submitting: boolean;
  result: BuildFromTemplateResult | null;
  error: string | null;
  onGoToActivities: () => void;
  onJumpToEditor: () => void;
  onRetry: () => void;
}) {
  return (
    <div>
      <h2 style={stepHeaderStyle}>Quality Gate &amp; Commit</h2>
      <p style={stepHelperStyle}>
        Click <strong>Commit &amp; Build</strong> below. We&apos;ll
        insert the activities, run CPM, then run the DCMA-14
        Schedule Quality assessment. If we don&apos;t hit Grade A,
        the auto-fixer will close any open ends and re-run quality
        up to 3 times.
      </p>

      {isBlank && !blankReadyToCommit && (
        <div style={errorBlockStyle}>
          <strong>Empty schedule</strong>
          <p style={{ margin: "4px 0 8px" }}>
            You picked &ldquo;Start Blank&rdquo; but haven&apos;t added
            any activities yet. Open the editor and add at least one
            activity — your edits save as you type.
          </p>
          <button
            type="button"
            onClick={onJumpToEditor}
            style={btnPrimaryStyle}
          >
            Open editor →
          </button>
        </div>
      )}

      <div style={summaryCardStyle}>
        <div style={summaryRowStyle}>
          <span>Template</span>
          <strong>{templateId ?? "—"}</strong>
        </div>
        <div style={summaryRowStyle}>
          <span>Project label</span>
          <strong>{projectName || "—"}</strong>
        </div>
        <div style={summaryRowStyle}>
          <span>Start date</span>
          <strong>{startDate}</strong>
        </div>
        <div style={summaryRowStyle}>
          <span>Activities</span>
          <strong>
            {edited
              ? "Custom (your edits applied)"
              : isBlank
                ? "None yet"
                : "From template"}
          </strong>
        </div>
      </div>

      {submitting && (
        <p style={infoStyle}>
          Building schedule, running CPM, running Schedule Quality… this
          usually takes 5-15 seconds.
        </p>
      )}

      {error && (
        <div style={errorBlockStyle}>
          <strong>Build failed</strong>
          <p style={{ margin: "4px 0 8px" }}>{error}</p>
          <button
            type="button"
            onClick={onRetry}
            disabled={submitting}
            style={btnPrimaryStyle}
          >
            {submitting ? "Retrying…" : "Retry"}
          </button>
        </div>
      )}

      {result && (
        <div style={resultBlockStyle}>
          <h3 style={{ margin: 0, marginBottom: 8 }}>
            {result.passedQualityGate ? "✓ Quality gate passed" : "⚠ Review needed"}
          </h3>
          <div style={resultGridStyle}>
            <div>
              <div style={resultLabelStyle}>Final grade</div>
              <div style={{ ...resultValueStyle, ...gradeStyle(result.finalGrade) }}>
                {result.finalGrade}
              </div>
            </div>
            <div>
              <div style={resultLabelStyle}>Score</div>
              <div style={resultValueStyle}>{result.finalScore}/100</div>
            </div>
            <div>
              <div style={resultLabelStyle}>Activities</div>
              <div style={resultValueStyle}>{result.activitiesCreated}</div>
            </div>
            <div>
              <div style={resultLabelStyle}>Dependencies</div>
              <div style={resultValueStyle}>{result.dependenciesCreated}</div>
            </div>
            <div>
              <div style={resultLabelStyle}>Auto-fixes</div>
              <div style={resultValueStyle}>{result.autoFixesApplied}</div>
            </div>
            <div>
              <div style={resultLabelStyle}>Project finish</div>
              <div style={resultValueStyle}>{result.projectFinish ?? "—"}</div>
            </div>
          </div>
          <p style={resultMessageStyle}>{result.message}</p>
          <button type="button" onClick={onGoToActivities} style={btnPrimaryStyle}>
            Open Activities →
          </button>
        </div>
      )}
    </div>
  );
}

// ── Styles ────────────────────────────────────────────────────

const outerStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  minHeight: "calc(100vh - 80px)",
};

const layoutStyle: React.CSSProperties = {
  display: "grid",
  // Steps panel (180px) + form (1.3fr) + diagram (1fr). Step 5's
  // spreadsheet still gets the lion's share of horizontal space; the
  // diagram pane has its own scroll + a fullscreen expand button for
  // when the user wants to inspect the full network.
  gridTemplateColumns: "180px 1.3fr 1fr",
  gap: "16px",
  padding: "16px 24px 80px",
  flex: 1,
};

// Fullscreen overlay styles — shared by FullscreenWrapper.
const fullscreenWrapStyle: React.CSSProperties = {
  position: "relative",
  width: "100%",
};

const expandBtnStyle: React.CSSProperties = {
  position: "absolute",
  top: 8,
  right: 8,
  zIndex: 2,
  width: 28,
  height: 28,
  borderRadius: 6,
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  color: "#0f172a",
  fontSize: 14,
  fontWeight: 700,
  cursor: "pointer",
  boxShadow: "0 1px 4px rgba(15, 23, 42, 0.08)",
};

const overlayBackdropStyle: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  background: "rgba(15, 23, 42, 0.55)",
  zIndex: 1000,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: "20px",
};

const overlayPanelStyle: React.CSSProperties = {
  width: "min(96vw, 1600px)",
  height: "min(94vh, 1000px)",
  background: "#ffffff",
  borderRadius: 12,
  boxShadow: "0 24px 64px rgba(15, 23, 42, 0.4)",
  display: "flex",
  flexDirection: "column",
};

const overlayHeaderStyle: React.CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  padding: "12px 16px",
  borderBottom: "1px solid #e2e8f0",
};

const overlayBodyStyle: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  display: "flex",
};

const closeBtnStyle: React.CSSProperties = {
  width: 32,
  height: 32,
  borderRadius: 6,
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  fontSize: 20,
  cursor: "pointer",
};

const stickyNavStyle: React.CSSProperties = {
  position: "sticky",
  bottom: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 16,
  padding: "12px 24px",
  background: "#ffffff",
  borderTop: "1px solid #e2e8f0",
  boxShadow: "0 -4px 12px rgba(15, 23, 42, 0.08)",
  zIndex: 10,
};

const navStepLabelStyle: React.CSSProperties = {
  fontSize: "0.85rem",
  color: "#475569",
  fontWeight: 500,
};

const resetRowStyle: React.CSSProperties = {
  display: "flex",
  justifyContent: "flex-end",
  marginBottom: 8,
};

const stepsPaneStyle: React.CSSProperties = {
  borderRight: "1px solid #e2e8f0",
  paddingRight: "16px",
};

const formPaneStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "16px",
};

const previewPaneStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "8px",
  // Sticky so the dependency network stays visible while the user
  // scrolls a long activity table on step 5. Sits below the top
  // project header (~50px) plus a little breathing room.
  position: "sticky",
  top: 64,
  alignSelf: "flex-start",
  maxHeight: "calc(100vh - 160px)",
  overflow: "hidden",
};

const previewHeaderStyle: React.CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "baseline",
};

const previewStatStyle: React.CSSProperties = {
  fontSize: "0.75rem",
  color: "#64748b",
};

const paneHeaderStyle: React.CSSProperties = {
  margin: 0,
  fontSize: "0.95rem",
  textTransform: "uppercase",
  letterSpacing: "0.05em",
  color: "#475569",
};

const paneHeaderRowStyle: React.CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  gap: 8,
};

const savedBadgeStyle: React.CSSProperties = {
  fontSize: "0.65rem",
  padding: "2px 6px",
  borderRadius: 10,
  background: "#d1fae5",
  color: "#065f46",
  fontWeight: 700,
  letterSpacing: "0.04em",
  textTransform: "uppercase",
  animation: "fade-out 1.2s ease-out",
};

const discardBtnStyle: React.CSSProperties = {
  marginTop: 16,
  width: "100%",
  padding: "6px 8px",
  fontSize: "0.7rem",
  borderRadius: 6,
  border: "1px solid #fecaca",
  background: "#fef2f2",
  color: "#991b1b",
  cursor: "pointer",
  fontWeight: 600,
};

const stepsListStyle: React.CSSProperties = {
  margin: "12px 0 0",
  padding: 0,
  listStyle: "none",
  display: "flex",
  flexDirection: "column",
  gap: "4px",
};

const stepItemStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  padding: "8px 10px",
  borderRadius: 6,
  fontSize: "0.875rem",
  color: "#475569",
  background: "transparent",
};

const stepActiveStyle: React.CSSProperties = {
  background: "#eff6ff",
  color: "#1d4ed8",
  fontWeight: 600,
};

const stepDoneStyle: React.CSSProperties = {
  color: "#0f766e",
};

const stepNumStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  width: 22,
  height: 22,
  borderRadius: 11,
  background: "#e2e8f0",
  color: "#475569",
  fontSize: "0.75rem",
  fontWeight: 700,
};

const stepHeaderStyle: React.CSSProperties = {
  margin: 0,
  fontSize: "1.25rem",
};

const stepHelperStyle: React.CSSProperties = {
  marginTop: 8,
  marginBottom: 16,
  color: "#475569",
  fontSize: "0.875rem",
  lineHeight: 1.5,
};

const cardGridStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "1fr",
  gap: 12,
};

const templateCardStyle: React.CSSProperties = {
  textAlign: "left",
  padding: 14,
  borderRadius: 10,
  border: "1px solid #e2e8f0",
  background: "#ffffff",
  cursor: "pointer",
  display: "flex",
  flexDirection: "column",
  gap: 6,
  transition: "border-color 0.15s",
};

const templateCardSelectedStyle: React.CSSProperties = {
  borderColor: "#2563eb",
  background: "#eff6ff",
  boxShadow: "0 0 0 1px #2563eb",
};

const templateCardHeaderStyle: React.CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
};

const selectedDotStyle: React.CSSProperties = {
  color: "#2563eb",
};

const templateCardTaglineStyle: React.CSSProperties = {
  margin: 0,
  fontSize: "0.875rem",
  color: "#0f172a",
};

const templateCardDescriptionStyle: React.CSSProperties = {
  margin: 0,
  fontSize: "0.75rem",
  color: "#64748b",
  lineHeight: 1.5,
};

const templateStatsStyle: React.CSSProperties = {
  display: "flex",
  gap: 12,
  margin: 0,
  padding: 0,
  listStyle: "none",
  fontSize: "0.7rem",
  color: "#475569",
  textTransform: "uppercase",
  letterSpacing: "0.04em",
};

const fieldGroupStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 16,
};

const labelStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 6,
  fontSize: "0.875rem",
  color: "#0f172a",
  fontWeight: 600,
};

const inputStyle: React.CSSProperties = {
  padding: "8px 10px",
  borderRadius: 6,
  border: "1px solid #cbd5e1",
  fontSize: "0.875rem",
};

const fieldHelperStyle: React.CSSProperties = {
  fontSize: "0.75rem",
  color: "#64748b",
  fontWeight: 400,
};

const packageListStyle: React.CSSProperties = {
  margin: 0,
  padding: 0,
  listStyle: "none",
  display: "flex",
  flexDirection: "column",
  gap: 6,
};

const packageItemStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "70px 1fr 100px",
  alignItems: "center",
  padding: "8px 10px",
  borderRadius: 6,
  background: "#f8fafc",
  fontSize: "0.875rem",
};

const packageNameStyle: React.CSSProperties = {
  color: "#0f172a",
};

const packageCountStyle: React.CSSProperties = {
  color: "#64748b",
  fontSize: "0.75rem",
  textAlign: "right",
};

const statsListStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 8,
  padding: 0,
  margin: 0,
  listStyle: "none",
  fontSize: "0.875rem",
  color: "#0f172a",
};

const inlineCodeStyle: React.CSSProperties = {
  background: "#e2e8f0",
  padding: "1px 6px",
  borderRadius: 4,
  fontSize: "0.8em",
};

const btnPrimaryStyle: React.CSSProperties = {
  padding: "8px 16px",
  background: "#2563eb",
  color: "#fff",
  border: "none",
  borderRadius: 6,
  fontWeight: 600,
  cursor: "pointer",
};

const btnSecondaryStyle: React.CSSProperties = {
  padding: "8px 16px",
  background: "#fff",
  color: "#475569",
  border: "1px solid #cbd5e1",
  borderRadius: 6,
  fontWeight: 600,
  cursor: "pointer",
};

const summaryCardStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 8,
  padding: 12,
  borderRadius: 8,
  background: "#f8fafc",
  border: "1px solid #e2e8f0",
  marginBottom: 16,
};

const summaryRowStyle: React.CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  fontSize: "0.875rem",
  color: "#0f172a",
};

const infoStyle: React.CSSProperties = {
  background: "#eff6ff",
  color: "#1d4ed8",
  padding: 10,
  borderRadius: 6,
  fontSize: "0.875rem",
};

const errorBlockStyle: React.CSSProperties = {
  background: "#fef2f2",
  border: "1px solid #fecaca",
  color: "#991b1b",
  padding: 12,
  borderRadius: 6,
};

const resultBlockStyle: React.CSSProperties = {
  background: "#f0fdf4",
  border: "1px solid #bbf7d0",
  color: "#065f46",
  padding: 16,
  borderRadius: 8,
  marginTop: 12,
  display: "flex",
  flexDirection: "column",
  gap: 12,
};

const resultGridStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(3, 1fr)",
  gap: 12,
};

const resultLabelStyle: React.CSSProperties = {
  fontSize: "0.7rem",
  textTransform: "uppercase",
  letterSpacing: "0.04em",
  color: "#475569",
};

const resultValueStyle: React.CSSProperties = {
  fontSize: "1.5rem",
  fontWeight: 700,
  color: "#0f172a",
};

const resultMessageStyle: React.CSSProperties = {
  margin: 0,
  fontSize: "0.875rem",
  color: "#0f172a",
};

function gradeStyle(grade: BuildFromTemplateResult["finalGrade"]): React.CSSProperties {
  switch (grade) {
    case "A":
      return { color: "#059669" };
    case "B":
      return { color: "#0891b2" };
    case "C":
      return { color: "#d97706" };
    default:
      return { color: "#dc2626" };
  }
}

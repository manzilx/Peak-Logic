"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";

import { ApiClient } from "@schedulepro/sdk";
import type {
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
  type ScheduleTemplate,
} from "@schedulepro/domain";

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

const STEPS = [
  { id: 1, label: "Pick Template" },
  { id: 2, label: "Project Info" },
  { id: 3, label: "Preview WBS" },
  { id: 4, label: "Preview Network" },
  { id: 5, label: "Quality Gate & Commit" },
] as const;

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
export function BuildFromScratchWizard({
  projectId,
  apiBaseUrl,
}: BuildFromScratchWizardProps) {
  const router = useRouter();

  const [step, setStep] = useState<1 | 2 | 3 | 4 | 5>(1);
  const [templateId, setTemplateId] = useState<ScheduleTemplateId | null>(
    null
  );
  const [templates, setTemplates] = useState<ScheduleTemplateSummary[]>([]);
  const [projectName, setProjectName] = useState("");
  const [startDate, setStartDate] = useState(() => {
    const t = new Date();
    return t.toISOString().slice(0, 10);
  });
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<BuildFromTemplateResult | null>(null);
  const [error, setError] = useState<string | null>(null);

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

  // Materialise the template once whenever the user picks/changes it.
  // The Mermaid renderers are pure — fast enough to recompute on every
  // start-date change too.
  const schedule = useMemo(() => {
    if (!templateId) return null;
    const tpl = getTemplate(templateId);
    if (!tpl) return null;
    return instantiateTemplate(tpl, { startDate });
  }, [templateId, startDate]);

  const wbsDiagram = useMemo(() => {
    if (!schedule) return "";
    return renderWbsTree(schedule, projectName || "Project", {
      showActivityCount: true,
    });
  }, [schedule, projectName]);

  const networkDiagram = useMemo(() => {
    if (!schedule) return "";
    return renderDependencyGraph(schedule, { compact: true });
  }, [schedule]);

  const activeView: View = step === 4 ? "network" : "wbs";
  const diagramSource = activeView === "network" ? networkDiagram : wbsDiagram;

  const goNext = () => setStep((s) => (s < 5 ? ((s + 1) as 1 | 2 | 3 | 4 | 5) : s));
  const goBack = () => setStep((s) => (s > 1 ? ((s - 1) as 1 | 2 | 3 | 4 | 5) : s));

  async function handleCommit() {
    if (!templateId) return;
    setSubmitting(true);
    setError(null);
    setResult(null);
    try {
      const res = await apiClient.buildFromTemplate({
        projectId,
        templateId,
        startDate,
      });
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  const canProceedStep1 = templateId !== null;
  const canProceedStep2 = projectName.trim().length > 0 && /^\d{4}-\d{2}-\d{2}$/.test(startDate);

  return (
    <div style={layoutStyle}>
      {/* ── Pane 1: Steps ─── */}
      <aside style={stepsPaneStyle}>
        <h3 style={paneHeaderStyle}>Wizard</h3>
        <ol style={stepsListStyle}>
          {STEPS.map((s) => (
            <li
              key={s.id}
              style={{
                ...stepItemStyle,
                ...(step === s.id ? stepActiveStyle : {}),
                ...(step > s.id ? stepDoneStyle : {}),
              }}
            >
              <span style={stepNumStyle}>{step > s.id ? "✓" : s.id}</span>
              {s.label}
            </li>
          ))}
        </ol>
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
        {step === 4 && schedule && (
          <Step4 schedule={schedule} />
        )}
        {step === 5 && (
          <Step5
            templateId={templateId}
            projectName={projectName}
            startDate={startDate}
            submitting={submitting}
            result={result}
            error={error}
            onGoToActivities={() =>
              router.push(`/projects/${projectId}/activities`)
            }
          />
        )}

        <div style={navStyle}>
          <button
            type="button"
            onClick={goBack}
            disabled={step === 1 || submitting}
            style={btnSecondaryStyle}
          >
            Back
          </button>
          {step < 5 ? (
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
              disabled={submitting || result !== null}
              style={btnPrimaryStyle}
            >
              {submitting ? "Building…" : result ? "Built" : "Commit & Build"}
            </button>
          )}
        </div>
      </section>

      {/* ── Pane 3: Live Mermaid preview ── */}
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
        <MermaidDiagram
          source={diagramSource}
          id={`build-${activeView}`}
          emptyMessage="Pick a template on the left to see the structure"
          className="build-mermaid"
        />
      </section>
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
            <ul style={templateStatsStyle}>
              <li>{t.packageCount} packages</li>
              <li>{t.activityCount} activities</li>
              <li>~{t.typicalDurationDays} day duration</li>
            </ul>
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

function Step5({
  templateId,
  projectName,
  startDate,
  submitting,
  result,
  error,
  onGoToActivities,
}: {
  templateId: string | null;
  projectName: string;
  startDate: string;
  submitting: boolean;
  result: BuildFromTemplateResult | null;
  error: string | null;
  onGoToActivities: () => void;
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
          <p>{error}</p>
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

const layoutStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "200px 1fr 1fr",
  gap: "16px",
  padding: "16px 24px 24px",
  minHeight: "calc(100vh - 140px)",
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

const navStyle: React.CSSProperties = {
  marginTop: "auto",
  paddingTop: 16,
  display: "flex",
  justifyContent: "space-between",
  borderTop: "1px solid #e2e8f0",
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

import { getApiClient, getBrowserApiBaseUrl } from "../../../../../lib/api/client";
import { WhatIfPanel } from "../../../../../components/analysis/what-if-panel";
import { ProjectSwitcher } from "../../../../../components/layout/project-switcher";

interface Props {
  params: Promise<{ projectId: string }>;
}

export default async function WhatIfPage({ params }: Props) {
  const { projectId } = await params;
  const api = getApiClient();

  let activities: Array<{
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
  }> = [];
  let allProjects: Array<{ id: string; name: string }> = [];
  let error: string | null = null;

  try {
    const [projects, actResult] = await Promise.all([
      api.getProjects(),
      api.listActivities(projectId, { pageSize: 2000 }),
    ]);
    allProjects = projects.map((p) => ({ id: p.id, name: p.name }));

    activities = actResult.data.map((a) => {
      const raw = a as Record<string, unknown>;
      return {
        id: a.id,
        code: (raw.code as string) ?? "",
        name: a.name,
        duration: (raw.duration as number) ?? 0,
        totalFloat: (raw.totalFloat as number | null) ?? null,
        isCritical: (raw.isCritical as boolean) ?? false,
        status: (raw.status as string) ?? "not_started",
        earlyStart: (raw.earlyStart as string | null) ?? null,
        earlyFinish: (raw.earlyFinish as string | null) ?? null,
        plannedStart:
          (raw.plannedStart as string | null) ??
          (raw.earlyStart as string | null) ??
          null,
        plannedFinish: (raw.plannedFinish as string | null) ?? null,
        actualStart: (raw.actualStart as string | null) ?? null,
        actualFinish: (raw.actualFinish as string | null) ?? null,
        percentComplete: (raw.percentComplete as number) ?? 0,
      };
    });
  } catch (e) {
    error = e instanceof Error ? e.message : "Failed to load data";
  }

  return (
    <>
      <ProjectSwitcher currentProjectId={projectId} allProjects={allProjects} />
      <div className="page-header">
        <h1>What-If Scenario</h1>
        <span className="muted">{activities.length} activities</span>
      </div>

      {error ? (
        <div className="card">
          <p className="error-text">{error}</p>
        </div>
      ) : (
        <WhatIfPanel
          projectId={projectId}
          apiBaseUrl={getBrowserApiBaseUrl()}
          initialActivities={activities}
        />
      )}
    </>
  );
}

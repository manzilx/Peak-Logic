import { getApiClient, getBrowserApiBaseUrl } from "../../../../../lib/api/client";
import { WhatIfPanel } from "../../../../../components/analysis/what-if-panel";
import { ProjectSwitcher } from "../../../../../components/layout/project-switcher";
import {
  DEFAULT_CALENDAR,
  type WorkCalendar,
} from "../../../../../lib/what-if/calendar";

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
    percentComplete: number;
  }> = [];
  let dependencies: Array<{
    id: string;
    predecessorId: string;
    successorId: string;
    type: string;
    lagDays: number;
  }> = [];
  let projectFinish: string | null = null;
  let allProjects: Array<{ id: string; name: string }> = [];
  let calendar: WorkCalendar = DEFAULT_CALENDAR;
  let error: string | null = null;

  try {
    const projects = await api.getProjects();
    allProjects = projects.map((p) => ({ id: p.id, name: p.name }));
    const [actResult, jobs, deps, calendars] = await Promise.all([
      api.listActivities(projectId, { pageSize: 2000 }),
      api.listComputeJobs(projectId),
      api.listDependencies(projectId),
      api.listCalendars(projectId).catch(() => []),
    ]);

    if (calendars.length > 0) {
      const chosen = calendars.find((c) => c.isDefault) ?? calendars[0];
      let exceptions: Array<{ date: string; isWorking: boolean }> = [];
      try {
        const raw = await api.listCalendarExceptions(chosen.id);
        exceptions = raw.map((e) => ({
          date: e.date,
          isWorking: e.isWorking,
        }));
      } catch {
        // non-fatal
      }
      calendar = {
        name: chosen.name,
        workDays: chosen.workDays,
        hoursPerDay: chosen.hoursPerDay,
        exceptions,
      };
    }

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
        percentComplete: (raw.percentComplete as number) ?? 0,
      };
    });

    dependencies = deps.map((d) => {
      const raw = d as Record<string, unknown>;
      return {
        id: raw.id as string,
        predecessorId: raw.predecessorId as string,
        successorId: raw.successorId as string,
        type: (raw.type as string) ?? "fs",
        lagDays: (raw.lagDays as number) ?? 0,
      };
    });

    // Get project finish from latest completed CPM job
    const latestCpm = jobs.find(
      (j) => {
        const raw = j as Record<string, unknown>;
        return (raw.type as string)?.toLowerCase() === "cpm" &&
               (raw.status as string)?.toLowerCase() === "completed";
      }
    );
    if (latestCpm) {
      const result = (latestCpm as Record<string, unknown>).result as Record<string, unknown> | null;
      projectFinish = (result?.projectFinish as string) ?? null;
    }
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
          initialDependencies={dependencies}
          projectFinish={projectFinish}
          calendar={calendar}
        />
      )}
    </>
  );
}

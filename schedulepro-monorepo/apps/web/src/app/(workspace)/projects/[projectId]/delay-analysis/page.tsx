import type { ScheduleQualityReport } from "@schedulepro/contracts";

import { getApiClient, getBrowserApiBaseUrl } from "../../../../../lib/api/client";
import { DelayAnalysisPanel } from "../../../../../components/analysis/delay-analysis-panel";
import { ProjectSwitcher } from "../../../../../components/layout/project-switcher";
import {
  DEFAULT_CALENDAR,
  type WorkCalendar,
} from "../../../../../lib/what-if/calendar";

interface Props {
  params: Promise<{ projectId: string }>;
}

export default async function DelayAnalysisPage({ params }: Props) {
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
    plannedStart: string | null;
    earlyStart: string | null;
    earlyFinish: string | null;
    actualStart: string | null;
    actualFinish: string | null;
    percentComplete: number;
  }> = [];
  let dependencies: Array<{
    id: string;
    predecessorId: string;
    successorId: string;
    type: string;
    lagDays: number;
  }> = [];
  let delayEvents: Array<{
    id: string;
    name: string;
    description: string;
    delayType: string;
    responsibility: string;
    category: string;
    startDate: string;
    durationDays: number;
    status: string;
    affectedActivityIds?: string[];
  }> = [];
  let allProjects: Array<{ id: string; name: string }> = [];
  let calendar: WorkCalendar = DEFAULT_CALENDAR;
  let qualityReport: ScheduleQualityReport | null = null;
  let error: string | null = null;

  try {
    const [projects, actResult, events, deps, calendars, quality] =
      await Promise.all([
        api.getProjects(),
        api.listActivities(projectId, { pageSize: 2000 }),
        api.listDelayEvents(projectId),
        api.listDependencies(projectId),
        api.listCalendars(projectId).catch(() => []),
        // Quality is best-effort: if the project predates the feature or
        // the worker assessment failed we still want the page to render
        // and the panel will show a "Run assessment" CTA.
        api.getScheduleQuality(projectId).catch(() => null),
      ]);
    allProjects = projects.map((p) => ({ id: p.id, name: p.name }));
    qualityReport = quality;

    // Pick the default calendar (or the first one) and load its exceptions.
    // Falls back to DEFAULT_CALENDAR (Mon–Fri, 8h, no holidays) if the
    // project has no calendars configured.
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
        plannedStart:
          (raw.plannedStart as string | null) ??
          (raw.earlyStart as string | null) ??
          null,
        earlyStart: (raw.earlyStart as string | null) ?? null,
        earlyFinish: (raw.earlyFinish as string | null) ?? null,
        actualStart: (raw.actualStart as string | null) ?? null,
        actualFinish: (raw.actualFinish as string | null) ?? null,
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

    delayEvents = events.map((e) => {
      const raw = e as Record<string, unknown>;
      return {
        id: (raw.id as string) ?? "",
        name: (raw.name as string) ?? "",
        description: (raw.description as string) ?? "",
        delayType: (raw.delayType as string) ?? "duration_extension",
        responsibility: (raw.responsibility as string) ?? "employer",
        category: (raw.category as string) ?? "other",
        startDate: (raw.startDate as string) ?? "",
        durationDays: (raw.durationDays as number) ?? 0,
        status: (raw.status as string) ?? "draft",
        affectedActivityIds: (raw.affectedActivityIds as string[]) ?? [],
      };
    });
  } catch (e) {
    error = e instanceof Error ? e.message : "Failed to load data";
  }

  return (
    <>
      <ProjectSwitcher currentProjectId={projectId} allProjects={allProjects} />
      <div className="page-header">
        <h1>Delay Analysis — SCL Protocol TIA</h1>
        <span className="muted">
          {activities.length} activities, {delayEvents.length} delay events
        </span>
      </div>

      {error ? (
        <div className="card">
          <p className="error-text">{error}</p>
        </div>
      ) : (
        <DelayAnalysisPanel
          projectId={projectId}
          apiBaseUrl={getBrowserApiBaseUrl()}
          initialActivities={activities}
          initialDependencies={dependencies}
          initialDelayEvents={delayEvents}
          initialQualityReport={qualityReport}
          calendar={calendar}
        />
      )}
    </>
  );
}

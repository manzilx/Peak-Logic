import type {
  ComputeJob,
  CreateComputeJob,
  ProjectSummary,
  Activity,
  CreateActivity,
  UpdateActivity,
  WbsNode,
  Calendar,
  CalendarException,
  CreateCalendar,
  UpdateCalendar,
  Dependency,
  CreateDependency,
  Resource,
  CreateResource,
  Baseline,
  CreateBaseline,
  UpdateBaseline,
  BaselineComparison,
  DelayEvent,
  CreateDelayEvent,
  SuggestDelayActivitiesRequest,
  SuggestDelayActivitiesResponse,
  ImportJob,
  CreateImportJob,
  ExportJob,
  CreateExportJob,
  ScheduleQualityReport,
  ScheduleQualityHistoryEntry,
  RunScheduleQuality,
  AutoFixScheduleQuality,
  AutoFixResult,
  BuildFromTemplateRequest,
  BuildFromTemplateResult,
  ScheduleTemplateSummary,
  RunInlineCpmRequest,
  RunInlineCpmResponse
} from "@schedulepro/contracts";

export interface ApiClientOptions {
  headers?: Record<string, string>;
}

export class ApiClient {
  private readonly headers: Record<string, string>;

  constructor(
    private readonly baseUrl: string,
    options?: ApiClientOptions
  ) {
    this.headers = options?.headers ?? {};
  }

  // ── Helpers ───────────────────────────────────

  /**
   * Build an Error message for a failed response. NestJS errors return a
   * JSON body like
   *   { statusCode: 400, message: "Blank schedule requires…", error: "Bad Request" }
   * Surface that message so the UI can render the actual reason instead of
   * a generic "failed with 400". Falls back to the method/path/status line
   * when there is no JSON body (e.g. a proxy 502 with an HTML body).
   */
  private async failureMessage(
    response: Response,
    method: string,
    path: string
  ): Promise<string> {
    const detail = await response
      .clone()
      .json()
      .then((b: { message?: string | string[]; error?: string }) => {
        if (Array.isArray(b.message)) return b.message.join("; ");
        return b.message ?? b.error;
      })
      .catch(() => null);
    return detail
      ? `${detail} (${response.status})`
      : `${method} ${path} failed with ${response.status}`;
  }

  private async get<T>(path: string): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      cache: "no-store",
      headers: { ...this.headers }
    });
    if (!response.ok) {
      throw new Error(await this.failureMessage(response, "GET", path));
    }
    return (await response.json()) as T;
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...this.headers },
      body: JSON.stringify(body)
    });
    if (!response.ok) {
      throw new Error(await this.failureMessage(response, "POST", path));
    }
    return (await response.json()) as T;
  }

  private async patch<T>(path: string, body: unknown): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...this.headers },
      body: JSON.stringify(body)
    });
    if (!response.ok) {
      throw new Error(await this.failureMessage(response, "PATCH", path));
    }
    return (await response.json()) as T;
  }

  private async del(path: string): Promise<void> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: "DELETE",
      headers: { ...this.headers }
    });
    if (!response.ok) {
      throw new Error(await this.failureMessage(response, "DELETE", path));
    }
  }

  // ── Projects ──────────────────────────────────

  async getProjects(): Promise<ProjectSummary[]> {
    return this.get("/projects");
  }

  async getProject(id: string): Promise<ProjectSummary> {
    return this.get(`/projects/${id}`);
  }

  async deleteProject(id: string): Promise<void> {
    return this.del(`/projects/${id}`);
  }

  // ── Compute Jobs ──────────────────────────────

  async listComputeJobs(projectId?: string): Promise<ComputeJob[]> {
    const query = projectId
      ? `?projectId=${encodeURIComponent(projectId)}`
      : "";
    return this.get(`/compute-jobs${query}`);
  }

  async createComputeJob(input: CreateComputeJob): Promise<ComputeJob> {
    return this.post("/compute-jobs", input);
  }

  // ── Activities ────────────────────────────────

  async listActivities(
    projectId: string,
    params?: { page?: number; pageSize?: number; status?: string; isCritical?: boolean; search?: string }
  ): Promise<{ data: Activity[]; total: number; page: number; pageSize: number }> {
    const qs = new URLSearchParams({ projectId });
    if (params?.page) qs.set("page", String(params.page));
    if (params?.pageSize) qs.set("pageSize", String(params.pageSize));
    if (params?.status) qs.set("status", params.status);
    if (params?.isCritical !== undefined) qs.set("isCritical", String(params.isCritical));
    if (params?.search) qs.set("search", params.search);
    const result = await this.get<{ items: Activity[]; total: number; page: number; pageSize: number }>(`/activities?${qs}`);
    return { data: result.items, total: result.total, page: result.page, pageSize: result.pageSize };
  }

  async getActivity(id: string): Promise<Activity> {
    return this.get(`/activities/${id}`);
  }

  async createActivity(input: CreateActivity): Promise<Activity> {
    return this.post("/activities", input);
  }

  async updateActivity(id: string, input: UpdateActivity): Promise<Activity> {
    return this.patch(`/activities/${id}`, input);
  }

  async deleteActivity(id: string): Promise<void> {
    return this.del(`/activities/${id}`);
  }

  async bulkImportActivities(body: {
    projectId: string;
    wbs: Array<{ code: string; name: string; parentCode?: string | null }>;
    activities: Array<{ code: string; name: string; wbsCode: string; duration: number; activityType?: string }>;
    dependencies: Array<{ predecessorCode: string; successorCode: string; type?: string; lag?: number }>;
  }): Promise<{ wbsCreated: number; activitiesCreated: number; dependenciesCreated: number }> {
    return this.post("/activities/bulk-import", body);
  }

  async getActivityStats(projectId: string) {
    return this.get<{
      totalActivities: number;
      criticalCount: number;
      nearCriticalCount: number;
      completeCount: number;
      inProgressCount: number;
      notStartedCount: number;
      percentComplete: number;
      projectFinish: string | null;
    }>(`/activities/stats?projectId=${projectId}`);
  }

  // ── WBS ───────────────────────────────────────

  async getWbsTree(projectId: string): Promise<unknown[]> {
    return this.get(`/wbs/tree?projectId=${encodeURIComponent(projectId)}`);
  }

  async listWbsNodes(projectId: string): Promise<WbsNode[]> {
    return this.get(`/wbs?projectId=${encodeURIComponent(projectId)}`);
  }

  // ── Calendars ─────────────────────────────────

  async listCalendars(projectId: string): Promise<Calendar[]> {
    return this.get(`/calendars?projectId=${encodeURIComponent(projectId)}`);
  }

  async createCalendar(input: CreateCalendar): Promise<Calendar> {
    return this.post("/calendars", input);
  }

  async updateCalendar(id: string, input: UpdateCalendar): Promise<Calendar> {
    return this.patch(`/calendars/${encodeURIComponent(id)}`, input);
  }

  async listCalendarExceptions(calendarId: string): Promise<CalendarException[]> {
    return this.get(`/calendars/${encodeURIComponent(calendarId)}/exceptions`);
  }

  // ── Dependencies ──────────────────────────────

  async listDependencies(projectId: string): Promise<Dependency[]> {
    return this.get(`/dependencies?projectId=${encodeURIComponent(projectId)}`);
  }

  async createDependency(input: CreateDependency): Promise<Dependency> {
    return this.post("/dependencies", input);
  }

  // ── Resources ─────────────────────────────────

  async listResources(projectId: string): Promise<Resource[]> {
    return this.get(`/resources?projectId=${encodeURIComponent(projectId)}`);
  }

  async listResourcesWithAssignments(projectId: string): Promise<unknown[]> {
    return this.get(`/resources/with-assignments?projectId=${encodeURIComponent(projectId)}`);
  }

  async createResource(input: CreateResource): Promise<Resource> {
    return this.post("/resources", input);
  }

  // ── Baselines ─────────────────────────────────

  async listBaselines(projectId: string): Promise<Baseline[]> {
    return this.get(`/baselines?projectId=${encodeURIComponent(projectId)}`);
  }

  async createBaseline(input: CreateBaseline): Promise<Baseline> {
    return this.post("/baselines", input);
  }

  async updateBaseline(id: string, input: UpdateBaseline): Promise<Baseline> {
    return this.patch(`/baselines/${id}`, input);
  }

  async setActiveBaseline(id: string, projectId: string): Promise<{ success: boolean }> {
    return this.post(`/baselines/${id}/set-active`, { projectId });
  }

  async compareBaseline(id: string): Promise<BaselineComparison[]> {
    return this.get(`/baselines/${id}/compare`);
  }

  async compareTwoBaselines(baselineAId: string, baselineBId: string): Promise<BaselineComparison[]> {
    return this.get(`/baselines/compare?baselineA=${encodeURIComponent(baselineAId)}&baselineB=${encodeURIComponent(baselineBId)}`);
  }

  // ── Delay Events ──────────────────────────────

  async listDelayEvents(projectId: string): Promise<DelayEvent[]> {
    return this.get(`/delay-events?projectId=${encodeURIComponent(projectId)}`);
  }

  async createDelayEvent(input: CreateDelayEvent): Promise<DelayEvent> {
    return this.post("/delay-events", input);
  }

  async updateDelayEvent(id: string, input: Partial<CreateDelayEvent>): Promise<DelayEvent> {
    return this.patch(`/delay-events/${id}`, input);
  }

  async deleteDelayEvent(id: string): Promise<void> {
    return this.del(`/delay-events/${id}`);
  }

  /**
   * Deterministic "what activities are actually exposed to this delay
   * window" suggestion. Backs the auto-pick button in the delay-event
   * form picker so users don't need to manually identify which
   * activities will produce non-zero EOT.
   */
  async suggestDelayActivities(
    body: SuggestDelayActivitiesRequest
  ): Promise<SuggestDelayActivitiesResponse> {
    return this.post("/delay-events/suggest-activities", body);
  }

  // ── Imports ───────────────────────────────────

  async listImportJobs(
    projectId: string,
    opts?: { page?: number; pageSize?: number }
  ): Promise<ImportJob[]> {
    const params = new URLSearchParams({ projectId });
    if (opts?.page) params.set("page", String(opts.page));
    if (opts?.pageSize) params.set("pageSize", String(opts.pageSize));
    return this.get(`/imports?${params.toString()}`);
  }

  async getImportJob(id: string): Promise<ImportJob> {
    return this.get(`/imports/${id}`);
  }

  async createImportJob(input: CreateImportJob): Promise<ImportJob> {
    return this.post("/imports", input);
  }

  async deleteImportJob(id: string): Promise<void> {
    return this.del(`/imports/${id}`);
  }

  // ── Exports ───────────────────────────────────

  async listExportJobs(projectId: string): Promise<ExportJob[]> {
    return this.get(`/exports?projectId=${encodeURIComponent(projectId)}`);
  }

  async getExportJob(id: string): Promise<ExportJob> {
    return this.get(`/exports/${id}`);
  }

  async createExportJob(input: CreateExportJob): Promise<ExportJob> {
    return this.post("/exports", input);
  }

  // ── Schedule Quality ──────────────────────────

  /**
   * Latest DCMA-14 inspired quality report for a project, or `null` if
   * none has been computed yet (e.g. project created before the feature
   * shipped, or import-time assessment failed).
   */
  async getScheduleQuality(
    projectId: string
  ): Promise<ScheduleQualityReport | null> {
    return this.get(`/projects/${encodeURIComponent(projectId)}/quality`);
  }

  async getScheduleQualityHistory(
    projectId: string,
    limit?: number
  ): Promise<ScheduleQualityHistoryEntry[]> {
    const q = limit ? `?limit=${limit}` : "";
    return this.get(
      `/projects/${encodeURIComponent(projectId)}/quality/history${q}`
    );
  }

  async runScheduleQuality(
    projectId: string,
    body: RunScheduleQuality = { triggeredBy: "manual" }
  ): Promise<ScheduleQualityReport> {
    return this.post(
      `/projects/${encodeURIComponent(projectId)}/quality/run`,
      body
    );
  }

  async autoFixScheduleQuality(
    projectId: string,
    body: AutoFixScheduleQuality
  ): Promise<AutoFixResult> {
    return this.post(
      `/projects/${encodeURIComponent(projectId)}/quality/auto-fix`,
      body
    );
  }

  // ── Build from Scratch ────────────────────────

  async listScheduleTemplates(): Promise<ScheduleTemplateSummary[]> {
    return this.get(`/schedule-templates`);
  }

  async buildFromTemplate(
    body: BuildFromTemplateRequest
  ): Promise<BuildFromTemplateResult> {
    return this.post(`/projects/build-from-template`, body);
  }

  // ── Stateless / inline CPM ────────────────────

  /**
   * Run CPM on the supplied activities + dependencies without
   * persisting them. Used by the wizard's editor for live ES/EF/
   * LS/LF/TF/FF preview straight from the Python engine.
   *
   * `signal` is forwarded to fetch so the caller can cancel
   * stale requests when the user keeps typing.
   */
  async runInlineCpm(
    body: RunInlineCpmRequest,
    signal?: AbortSignal
  ): Promise<RunInlineCpmResponse> {
    const response = await fetch(`${this.baseUrl}/cpm/run-inline`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...this.headers },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      throw new Error(`POST /cpm/run-inline failed with ${response.status}`);
    }
    return (await response.json()) as RunInlineCpmResponse;
  }
}

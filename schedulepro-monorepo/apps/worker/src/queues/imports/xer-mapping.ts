/**
 * Primavera P6 XER text -> import plan (project, calendars, activities,
 * relationships) plus the counters behind `XerImportSummary`.
 *
 * Durations are sized by each activity calendar's hours/day, status comes
 * from actual dates, constraints are imported and parallel relationships
 * (same pair, different type) are kept. Dates are ISO "YYYY-MM-DD" with no
 * time or timezone. Pure module: no Prisma or Nest imports.
 */
import type { XerImportSummary } from "@schedulepro/contracts";
import {
  resolveXerCalendars,
  roundHalfUpDays,
  type ResolvedXerCalendar,
  type XerRow
} from "./xer-calendar";

export interface XerTables {
  [t: string]: { fields: string[]; rows: XerRow[] };
}

type ActivityType = "TASK" | "MILESTONE" | "LOE" | "SUMMARY";
type ActivityStatus = "NOT_STARTED" | "IN_PROGRESS" | "COMPLETE";
type DependencyType = "FS" | "SS" | "FF" | "SF";
type ConstraintType = "ALAP" | "SNET" | "SNLT" | "FNET" | "FNLT" | "MSO" | "MFO";

export interface XerImportPlan {
  project: {
    xerProjId: string;
    name: string;
    startDate: string | null;
    finishDate: string | null;
    dataDate: string | null;
    derivedDataDate: string | null;
    p6Finish: string | null;
  };
  calendars: Array<ResolvedXerCalendar & { isDefault: boolean; activityCount: number }>;
  activities: Array<{
    xerTaskId: string;
    code: string;
    name: string;
    xerWbsId: string | null;
    xerCalendarId: string;
    activityType: ActivityType;
    duration: number;
    status: ActivityStatus;
    percentComplete: number;
    plannedStart: string | null;
    plannedFinish: string | null;
    actualStart: string | null;
    actualFinish: string | null;
    constraintType: ConstraintType | null;
    constraintDate: string | null;
  }>;
  dependencies: Array<{
    xerPredTaskId: string;
    xerSuccTaskId: string;
    type: DependencyType;
    lagDays: number;
  }>;
  stats: {
    durations: XerImportSummary["durations"];
    relationships: XerImportSummary["relationships"];
    progress: XerImportSummary["progress"];
    constraints: XerImportSummary["constraints"];
    p6CriticalCount: number;
  };
  warnings: string[];
  unsupported: string[];
}

type PlanActivity = XerImportPlan["activities"][number];
type PlanCalendar = XerImportPlan["calendars"][number];

const DAY_MS = 86400000;
const ASSUMED_CALENDAR_ID = "__assumed__";
const DEFAULT_LAG_CALENDAR = "rcal_Predecessor";

// Legacy rule (fixed hours/day on no calendar), kept only for the comparison stat.
const legacyDurationDays = (hours: number): number => Math.round(hours / 8.5);

export function parseXerTables(text: string): XerTables {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);

  // XER format: %T <tablename>, %F <fields...>, %R <values...>
  const tables: XerTables = {};
  let currentTable = "";
  let currentFields: string[] = [];

  for (const line of lines) {
    const parts = line.split("\t");
    if (parts[0] === "%T") {
      currentTable = parts[1] ?? "";
      currentFields = [];
      tables[currentTable] = { fields: [], rows: [] };
    } else if (parts[0] === "%F" && currentTable) {
      currentFields = parts.slice(1);
      tables[currentTable].fields = currentFields;
    } else if (parts[0] === "%R" && currentTable && currentFields.length > 0) {
      const values = parts.slice(1);
      const row: XerRow = {};
      for (let i = 0; i < currentFields.length; i++) {
        row[currentFields[i]] = values[i] ?? "";
      }
      tables[currentTable].rows.push(row);
    }
  }
  return tables;
}

/** "2026-04-01 08:00" -> "2026-04-01"; empty or malformed -> null. */
function parseXerDate(s: string | undefined): string | null {
  if (!s) return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(s.trim());
  if (!match) return null;
  const d = new Date(`${match[1]}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === match[1] ? match[1] : null;
}

function parseHours(s: string | undefined): number | null {
  if (s === undefined || s.trim() === "") return null;
  const n = Number(s.trim());
  return Number.isFinite(n) ? n : null;
}

function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * DAY_MS).toISOString().slice(0, 10);
}

function diffDaysIso(later: string, earlier: string): number {
  const toMs = (iso: string) => {
    const [y, m, d] = iso.split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((toMs(later) - toMs(earlier)) / DAY_MS);
}

function maxDate(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a > b ? a : b;
}

function minDate(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a < b ? a : b;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

// ── Map XER status codes to our status enum ──
const mapStatus = (code: string): ActivityStatus => {
  switch (code) {
    case "TK_Complete": return "COMPLETE";
    case "TK_Active": return "IN_PROGRESS";
    default: return "NOT_STARTED";
  }
};

// ── Map XER task types to Prisma ActivityType enum ──
const mapActivityType = (tt: string): ActivityType => {
  switch (tt) {
    case "TT_Mile": return "MILESTONE";
    case "TT_FinMile": return "MILESTONE";
    case "TT_LOE": return "LOE";
    case "TT_WBS": return "SUMMARY";
    default: return "TASK";
  }
};

// ── Map XER dependency types ──
const mapDepType = (pt: string): DependencyType => {
  switch (pt) {
    case "PR_FS": return "FS";
    case "PR_SS": return "SS";
    case "PR_FF": return "FF";
    case "PR_SF": return "SF";
    default: return "FS";
  }
};

// ── Map XER constraint codes to Prisma ConstraintType enum ──
const mapConstraintType = (code: string): ConstraintType | undefined => {
  switch (code) {
    case "CS_MSOA": return "SNET";
    case "CS_MSOB": return "SNLT";
    case "CS_MSO": return "MSO";
    case "CS_MANDSTART": return "MSO";
    case "CS_MEOA": return "FNET";
    case "CS_MEOB": return "FNLT";
    case "CS_MEO": return "MFO";
    case "CS_MANDFIN": return "MFO";
    case "CS_ALAP": return "ALAP";
    default: return undefined;
  }
};

export function buildXerImportPlan(tables: XerTables): XerImportPlan {
  const taskTable = tables["TASK"];
  if (!taskTable || taskTable.rows.length === 0) {
    throw new Error("XER file does not contain a TASK table or has no tasks");
  }
  const projectTable = tables["PROJECT"];
  if (!projectTable || projectTable.rows.length === 0) {
    throw new Error("XER file does not contain a PROJECT table or has no projects");
  }

  const warnings: string[] = [];
  const unsupported: string[] = [];

  // ── Project selection ──
  const taskHasProjId = taskTable.fields.includes("proj_id");
  const hasTasks = (proj: XerRow): boolean =>
    taskHasProjId ? taskTable.rows.some((t) => t.proj_id === proj.proj_id) : true;
  const p6Project =
    projectTable.rows.find((r) => r.export_flag === "Y" && hasTasks(r)) ??
    projectTable.rows.find(hasTasks);
  if (!p6Project) {
    const fallback = projectTable.rows.find((r) => r.export_flag === "Y") ?? projectTable.rows[0];
    throw new Error(`XER project "${fallback.proj_short_name || "Imported Project"}" has no activities in this file`);
  }
  const xerProjId = (p6Project.proj_id ?? "").trim();
  const projectName = p6Project.proj_short_name || "Imported Project";
  if (projectTable.rows.length > 1) {
    warnings.push(
      `XER file contains ${projectTable.rows.length} projects; only "${projectName}" (${xerProjId}) was imported.`
    );
  }
  const tasks = taskHasProjId
    ? taskTable.rows.filter((t) => t.proj_id === p6Project.proj_id)
    : taskTable.rows;

  // ── Calendars ──
  const calendarRows = tables["CALENDAR"]?.rows ?? [];
  const projectClndrId = (p6Project.clndr_id ?? "").trim();
  const neededIds: string[] = [];
  const usage = new Map<string, number>();
  for (const t of tasks) {
    const id = (t.clndr_id ?? "").trim();
    if (!id) continue;
    if (!usage.has(id)) neededIds.push(id);
    usage.set(id, (usage.get(id) ?? 0) + 1);
  }
  if (projectClndrId && !neededIds.includes(projectClndrId)) neededIds.push(projectClndrId);

  let resolved = resolveXerCalendars(calendarRows, neededIds);
  let defaultId: string | null = null;
  if (resolved.has(projectClndrId)) {
    defaultId = projectClndrId;
  } else {
    let bestCount = 0;
    for (const id of neededIds) {
      const n = usage.get(id) ?? 0;
      if (resolved.has(id) && n > bestCount) {
        defaultId = id;
        bestCount = n;
      }
    }
  }
  if (defaultId === null) {
    const flagged = calendarRows
      .filter((r) => r.default_flag === "Y")
      .map((r) => (r.clndr_id ?? "").trim())
      .filter((id) => id);
    for (const id of flagged) {
      const extra = resolveXerCalendars(calendarRows, [id]);
      const cal = extra.get(id);
      if (cal) {
        resolved = new Map([...resolved, [id, cal]]);
        defaultId = id;
        break;
      }
    }
  }
  if (defaultId === null) {
    const assumed: ResolvedXerCalendar = {
      xerId: ASSUMED_CALENDAR_ID,
      name: "Imported default (assumed Mon–Fri, 8 h)",
      workDays: 31,
      hoursPerDay: 8,
      p6DayHrCnt: null,
      workDaysPerWeek: 5,
      exceptions: [],
      source: "assumed",
      warnings: [],
      unsupported: []
    };
    resolved = new Map([[ASSUMED_CALENDAR_ID, assumed]]);
    defaultId = ASSUMED_CALENDAR_ID;
    warnings.push(
      "No usable calendar found in the XER file; assumed Mon–Fri, 8 h/day for every activity — verify in Settings."
    );
  }
  const defaultCalendar = resolved.get(defaultId)!;

  for (const cal of resolved.values()) {
    warnings.push(...cal.warnings);
    unsupported.push(...cal.unsupported);
  }

  // ── Activities ──
  const activities: PlanActivity[] = [];
  const activityCalendar = new Map<string, ResolvedXerCalendar>();
  const seenCodes = new Set<string>();
  const durations = {
    activities: 0,
    changedVsLegacyRule: 0,
    fractionalRounded: 0,
    legacyTotalDays: 0,
    importedTotalDays: 0
  };
  const progress = {
    complete: 0,
    inProgress: 0,
    notStarted: 0,
    statusCorrectedFromDates: 0,
    remainingExceedsOriginal: 0
  };
  const constraints = {
    imported: 0,
    honoured: 0,
    notModelled: {} as Record<string, number>,
    secondaryIgnored: 0
  };
  let p6CriticalCount = 0;
  let unknownCalendarCount = 0;
  const duplicateCodes: string[] = [];
  let finishBeforeStart = 0;
  let strayFinish = 0;
  let constraintWithoutDate = 0;
  const unknownConstraintCodes = new Map<string, number>();
  const remainingExceedsCodes: string[] = [];
  const notStartedRemainDiffers: string[] = [];
  let suspendResume = 0;
  let expectedFinish = 0;
  let externalDates = 0;
  let loeCount = 0;
  let summaryCount = 0;
  let taskMinStart: string | null = null;
  let p6TaskFinish: string | null = null;

  for (const task of tasks) {
    const xerTaskId = task.task_id;

    let code = task.task_code || `T-${xerTaskId}`;
    if (seenCodes.has(code)) {
      duplicateCodes.push(code);
      code = `${code}#${xerTaskId}`;
    }
    seenCodes.add(code);

    const rawClndrId = (task.clndr_id ?? "").trim();
    let calendar = resolved.get(rawClndrId);
    if (!calendar) {
      calendar = defaultCalendar;
      if (defaultCalendar.xerId !== ASSUMED_CALENDAR_ID) unknownCalendarCount++;
    }
    activityCalendar.set(xerTaskId, calendar);
    const hpd = calendar.hoursPerDay;

    const activityType = mapActivityType(task.task_type);
    if (activityType === "LOE") loeCount++;
    if (activityType === "SUMMARY") summaryCount++;

    // ── Duration ──
    const hours = parseHours(task.target_drtn_hr_cnt) ?? 0;
    let duration = 0;
    if (activityType !== "MILESTONE") {
      duration = roundHalfUpDays(hours / hpd);
      if (hours > 0) duration = Math.max(1, duration);
      if (!Number.isInteger(hours / hpd)) durations.fractionalRounded++;
    }
    const legacy = legacyDurationDays(hours);
    durations.activities++;
    durations.legacyTotalDays += legacy;
    durations.importedTotalDays += duration;
    if (legacy !== duration) durations.changedVsLegacyRule++;

    // ── Actuals and status: dates win, never invent a date ──
    let actualStart = parseXerDate(task.act_start_date);
    let actualFinish = parseXerDate(task.act_end_date);
    if (duration === 0 && (actualStart === null) !== (actualFinish === null)) {
      // An instant has one date.
      actualStart = actualStart ?? actualFinish;
      actualFinish = actualFinish ?? actualStart;
    }
    if (actualStart !== null && actualFinish !== null && actualFinish < actualStart) {
      actualFinish = actualStart;
      finishBeforeStart++;
    }

    let status: ActivityStatus;
    let percentComplete: number;
    if (actualStart !== null && actualFinish !== null) {
      status = "COMPLETE";
      percentComplete = 100;
    } else if (actualStart !== null) {
      status = "IN_PROGRESS";
      percentComplete = 0;
      if (duration > 0) {
        const remHours = parseHours(task.remain_drtn_hr_cnt);
        if (remHours === null) {
          const phys = parseHours(task.phys_complete_pct) ?? 0;
          percentComplete = Math.min(99, Math.max(0, phys));
        } else {
          const remDays = roundHalfUpDays(remHours / hpd);
          if (remDays > duration) {
            progress.remainingExceedsOriginal++;
            remainingExceedsCodes.push(code);
          } else {
            const rem = Math.min(duration, Math.max(1, remDays));
            percentComplete = ((duration - rem) / duration) * 100;
          }
        }
      }
    } else {
      status = "NOT_STARTED";
      percentComplete = 0;
      if (activityType !== "MILESTONE") {
        const remHours = parseHours(task.remain_drtn_hr_cnt);
        if (remHours !== null && roundHalfUpDays(remHours / hpd) !== duration) {
          notStartedRemainDiffers.push(code);
        }
      }
      if (actualFinish !== null) {
        actualFinish = null;
        strayFinish++;
      }
    }
    if (status !== mapStatus(task.status_code)) progress.statusCorrectedFromDates++;
    if (status === "COMPLETE") progress.complete++;
    else if (status === "IN_PROGRESS") progress.inProgress++;
    else progress.notStarted++;

    // ── Constraints ──
    let constraintType: ConstraintType | null = null;
    let constraintDate: string | null = null;
    const cstrCode = (task.cstr_type ?? "").trim();
    if (cstrCode) {
      const mapped = mapConstraintType(cstrCode);
      const date = parseXerDate(task.cstr_date);
      if (mapped === undefined) {
        unknownConstraintCodes.set(cstrCode, (unknownConstraintCodes.get(cstrCode) ?? 0) + 1);
      } else if (mapped !== "ALAP" && date === null) {
        constraintWithoutDate++;
      } else {
        constraintType = mapped;
        constraintDate = mapped === "ALAP" ? null : date;
      }
    }
    if (constraintType !== null) {
      constraints.imported++;
      const moot =
        status === "COMPLETE" ||
        (status !== "NOT_STARTED" &&
          (constraintType === "SNET" || constraintType === "MSO" || constraintType === "SNLT"));
      const note = (key: string) => {
        constraints.notModelled[key] = (constraints.notModelled[key] ?? 0) + 1;
      };
      if (moot) {
        note("already started or complete (no effect)");
      } else {
        if ((constraintType === "SNET" || constraintType === "MSO") && actualStart === null) {
          constraints.honoured++;
        } else {
          note(constraintType);
        }
        if (constraintType === "MSO") note("MSO (not-later-than half)");
      }
    }
    if ((task.cstr_type2 ?? "").trim() !== "") constraints.secondaryIgnored++;

    // ── P6 critical (non-complete with total float <= 0) ──
    const totalFloat = parseHours(task.total_float_hr_cnt);
    if (status !== "COMPLETE" && totalFloat !== null && totalFloat <= 0) p6CriticalCount++;

    // ── Unsupported P6 fields ──
    if (parseXerDate(task.suspend_date) !== null || parseXerDate(task.resume_date) !== null) {
      suspendResume++;
    }
    if (parseXerDate(task.expect_end_date) !== null) expectedFinish++;
    if (
      parseXerDate(task.external_early_start_date) !== null ||
      parseXerDate(task.external_late_end_date) !== null
    ) {
      externalDates++;
    }

    // ── Project date inputs from raw task rows ──
    for (const s of [task.target_start_date, task.early_start_date, task.act_start_date]) {
      taskMinStart = minDate(taskMinStart, parseXerDate(s));
    }
    p6TaskFinish = maxDate(
      p6TaskFinish,
      parseXerDate(task.act_end_date) ?? parseXerDate(task.early_end_date)
    );

    activities.push({
      xerTaskId,
      code,
      name: task.task_name || "",
      xerWbsId: task.wbs_id ? task.wbs_id : null,
      xerCalendarId: calendar.xerId,
      activityType,
      duration,
      status,
      percentComplete,
      plannedStart: parseXerDate(task.target_start_date) ?? parseXerDate(task.early_start_date),
      plannedFinish: parseXerDate(task.target_end_date) ?? parseXerDate(task.early_end_date),
      actualStart,
      actualFinish,
      constraintType,
      constraintDate
    });
  }

  if (unknownCalendarCount > 0) {
    warnings.push(
      `${plural(unknownCalendarCount, "activity", "activities")} had a missing or unknown calendar; assigned the default calendar "${defaultCalendar.name}".`
    );
  }
  if (duplicateCodes.length > 0) {
    warnings.push(
      `${plural(duplicateCodes.length, "activity code")} duplicated (${duplicateCodes.slice(0, 5).join(", ")}${duplicateCodes.length > 5 ? ", …" : ""}); later rows were renamed "<code>#<task_id>".`
    );
  }
  const examples = (codes: string[]) => `${codes.slice(0, 5).join(", ")}${codes.length > 5 ? ", …" : ""}`;
  if (remainingExceedsCodes.length > 0) {
    warnings.push(
      `${plural(remainingExceedsCodes.length, "in-progress activity", "in-progress activities")} ${remainingExceedsCodes.length === 1 ? "has" : "have"} a P6 remaining duration longer than ${remainingExceedsCodes.length === 1 ? "its" : "their"} original duration (${examples(remainingExceedsCodes)}); the engine schedules the original duration as remaining, so expect an earlier finish than P6.`
    );
  }
  if (notStartedRemainDiffers.length > 0) {
    warnings.push(
      `${plural(notStartedRemainDiffers.length, "not-started activity", "not-started activities")} ${notStartedRemainDiffers.length === 1 ? "has" : "have"} a P6 remaining duration that differs from ${notStartedRemainDiffers.length === 1 ? "its" : "their"} original duration (${examples(notStartedRemainDiffers)}); the original duration is used.`
    );
  }
  if (finishBeforeStart > 0) {
    warnings.push(
      `${plural(finishBeforeStart, "activity", "activities")} had an actual finish before the actual start; actual finish set to the actual start.`
    );
  }
  if (strayFinish > 0) {
    warnings.push(
      `${plural(strayFinish, "activity", "activities")} had an actual finish but no actual start; the actual finish was dropped.`
    );
  }
  if (constraintWithoutDate > 0) {
    warnings.push(
      `${plural(constraintWithoutDate, "constraint")} had no constraint date and ${constraintWithoutDate === 1 ? "was" : "were"} not imported.`
    );
  }
  for (const [cstrCode, n] of unknownConstraintCodes) {
    warnings.push(`${plural(n, "activity", "activities")} had unknown constraint type "${cstrCode}"; not imported.`);
  }

  // ── Relationships ──
  const schedRows = tables["SCHEDOPTIONS"]?.rows ?? [];
  const schedOptions = tables["SCHEDOPTIONS"]?.fields.includes("proj_id")
    ? (schedRows.find((r) => r.proj_id === p6Project.proj_id) ?? schedRows[0])
    : schedRows[0];
  const lagCalendar = (schedOptions?.sched_calendar_on_relationship_lag ?? "").trim() || DEFAULT_LAG_CALENDAR;
  const relationships = {
    imported: 0,
    dropped: 0,
    duplicatesCollapsed: 0,
    lagsApproximated: 0,
    lagCalendar
  };
  const depsByKey = new Map<string, XerImportPlan["dependencies"][number]>();
  for (const rel of tables["TASKPRED"]?.rows ?? []) {
    const xerSuccTaskId = rel.task_id;
    const xerPredTaskId = rel.pred_task_id;
    const succCal = activityCalendar.get(xerSuccTaskId);
    const predCal = activityCalendar.get(xerPredTaskId);
    if (!succCal || !predCal || xerSuccTaskId === xerPredTaskId) {
      relationships.dropped++;
      continue;
    }
    const type = mapDepType(rel.pred_type);

    let hpdLag: number;
    let wpwLag: number;
    if (lagCalendar === "rcal_Successor") {
      hpdLag = succCal.hoursPerDay;
      wpwLag = succCal.workDaysPerWeek;
    } else if (lagCalendar === "rcal_ProjDefault") {
      hpdLag = defaultCalendar.hoursPerDay;
      wpwLag = defaultCalendar.workDaysPerWeek;
    } else if (lagCalendar === "rcal_24Hour") {
      hpdLag = 24;
      wpwLag = 7;
    } else {
      hpdLag = predCal.hoursPerDay;
      wpwLag = predCal.workDaysPerWeek;
    }
    const lagHours = parseHours(rel.lag_hr_cnt) ?? 0;
    let raw = lagHours / hpdLag;
    if (wpwLag !== succCal.workDaysPerWeek) {
      raw *= succCal.workDaysPerWeek / wpwLag;
      if (lagHours !== 0) relationships.lagsApproximated++;
    }
    const lagDays = roundHalfUpDays(raw);

    const key = `${xerPredTaskId}|${xerSuccTaskId}|${type}`;
    if (depsByKey.has(key)) relationships.duplicatesCollapsed++;
    depsByKey.set(key, { xerPredTaskId, xerSuccTaskId, type, lagDays });
  }
  const dependencies = [...depsByKey.values()];
  relationships.imported = dependencies.length;

  // ── Unsupported ──
  if (suspendResume > 0) {
    unsupported.push(`Suspend/resume dates on ${plural(suspendResume, "activity", "activities")} (ignored)`);
  }
  if (expectedFinish > 0) {
    unsupported.push(`Expected finish dates on ${plural(expectedFinish, "activity", "activities")} (ignored)`);
  }
  if (externalDates > 0) {
    unsupported.push(`External early start / late finish dates on ${plural(externalDates, "activity", "activities")} (ignored)`);
  }
  if (schedOptions && schedOptions.sched_retained_logic !== "Y") {
    unsupported.push("Progress override scheduling (1 project): the engine always uses retained logic");
  }
  if (loeCount > 0) {
    unsupported.push(`Level of effort: ${plural(loeCount, "activity", "activities")} scheduled as ordinary tasks`);
  }
  if (summaryCount > 0) {
    unsupported.push(`WBS summary: ${plural(summaryCount, "activity", "activities")} scheduled as ordinary tasks`);
  }

  // ── Project dates ──
  let latestActualFinish: string | null = null;
  let latestActualStart: string | null = null;
  for (const a of activities) {
    latestActualFinish = maxDate(latestActualFinish, a.actualFinish);
    latestActualStart = maxDate(latestActualStart, a.actualStart);
  }
  // Mirrors services/scheduler-engine/app/services/project_loader.py
  // (cpm_data_date): max(latest actualFinish + 1 day, latest actualStart).
  const derivedDataDate = maxDate(
    latestActualFinish === null ? null : addDaysIso(latestActualFinish, 1),
    latestActualStart
  );

  const calendars: PlanCalendar[] = [...resolved.values()].map((cal) => ({
    ...cal,
    isDefault: cal.xerId === defaultId,
    activityCount: activities.filter((a) => a.xerCalendarId === cal.xerId).length
  }));

  return {
    project: {
      xerProjId,
      name: projectName,
      startDate: parseXerDate(p6Project.plan_start_date) ?? taskMinStart,
      finishDate: parseXerDate(p6Project.scd_end_date) ?? parseXerDate(p6Project.plan_end_date),
      dataDate: parseXerDate(p6Project.last_recalc_date) ?? parseXerDate(p6Project.data_date),
      derivedDataDate,
      p6Finish: p6TaskFinish ?? parseXerDate(p6Project.scd_end_date)
    },
    calendars,
    activities,
    dependencies,
    stats: { durations, relationships, progress, constraints, p6CriticalCount },
    warnings,
    unsupported
  };
}

export function buildXerImportSummary(
  plan: XerImportPlan,
  engine: { projectId: string; projectName: string; projectFinish: string | null; criticalCount: number }
): XerImportSummary {
  const p6Finish = plan.project.p6Finish;
  return {
    kind: "xer",
    version: 1,
    project: { id: engine.projectId, name: engine.projectName },
    calendars: plan.calendars.map((cal) => ({
      name: cal.name,
      workDays: cal.workDays,
      hoursPerDay: cal.hoursPerDay,
      isDefault: cal.isDefault,
      activityCount: cal.activityCount,
      holidayCount: cal.exceptions.filter((e) => !e.isWorking).length,
      workingExceptionCount: cal.exceptions.filter((e) => e.isWorking).length,
      source: cal.source
    })),
    durations: { ...plan.stats.durations },
    relationships: { ...plan.stats.relationships },
    progress: { ...plan.stats.progress },
    constraints: {
      ...plan.stats.constraints,
      notModelled: { ...plan.stats.constraints.notModelled }
    },
    finish: {
      p6: p6Finish,
      engine: engine.projectFinish,
      deltaCalendarDays:
        p6Finish !== null && engine.projectFinish !== null
          ? diffDaysIso(engine.projectFinish, p6Finish)
          : null
    },
    dataDate: { p6: plan.project.dataDate, engineDerived: plan.project.derivedDataDate },
    critical: { p6: plan.stats.p6CriticalCount, engine: engine.criticalCount },
    unsupported: [...plan.unsupported],
    warnings: [...plan.warnings]
  };
}

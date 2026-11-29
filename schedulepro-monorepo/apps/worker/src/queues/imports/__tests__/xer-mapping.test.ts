import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { XerImportSummarySchema } from "@schedulepro/contracts";
import {
  buildXerImportPlan,
  buildXerImportSummary,
  parseXerTables,
  type XerImportPlan
} from "../xer-mapping";

const period = (i: number, s: string, f: string) => `(0||${i}(s|${s}|f|${f})())`;
const day = (n: number, ...p: string[]) => `(0||${n}()(${p.join("")}))`;
const exc = (i: number, serial: number, ...p: string[]) => `(0||${i}(d|${serial})(${p.join("")}))`;
const blob = (days: string[], excs: string[]) =>
  `(0||CalendarData()((0||DaysOfWeek()(${days.join("")}))(0||VIEW(ShowTotal|Y)())(0||Exceptions()(${excs.join("")}))))`;

const BLOB_A = blob(
  [
    day(1),
    ...[2, 3, 4, 5, 6].map((n) => day(n, period(0, "08:00", "12:00"), period(1, "13:00", "17:00"))),
    day(7)
  ],
  [exc(0, 46048)]
);
const BLOB_B = blob([day(1), ...[2, 3, 4, 5, 6, 7].map((n) => day(n, period(0, "07:00", "17:00")))], []);

const T = (name: string) => ["%T", name].join("\t");
const F = (...fields: string[]) => ["%F", ...fields].join("\t");
const R = (...values: string[]) => ["%R", ...values].join("\t");

const TASK_FIELDS = [
  "task_id", "proj_id", "clndr_id", "phys_complete_pct", "complete_pct_type", "task_type",
  "status_code", "task_code", "total_float_hr_cnt", "remain_drtn_hr_cnt", "target_drtn_hr_cnt",
  "cstr_type", "cstr_date", "act_start_date", "act_end_date", "early_end_date"
];

function task(v: Partial<Record<(typeof TASK_FIELDS)[number], string>>): string {
  return R(...TASK_FIELDS.map((f) => v[f] ?? ""));
}

const PROJECT_LINES = [
  T("PROJECT"),
  F("proj_id", "proj_short_name", "clndr_id", "plan_start_date", "scd_end_date", "last_recalc_date"),
  R("1", "TESTPRJ", "20", "2026-01-05 08:00", "2026-03-31 16:00", "2026-02-02 08:00")
];

const CALENDAR_LINES = [
  T("CALENDAR"),
  F("clndr_id", "default_flag", "clndr_name", "proj_id", "base_clndr_id", "clndr_type", "day_hr_cnt", "week_hr_cnt", "clndr_data"),
  R("10", "Y", "Global 5x8", "", "", "CA_Base", "8", "40", BLOB_A),
  R("20", "N", "Site 6x10", "1", "10", "CA_Project", "10", "60", BLOB_B)
];

const SCHEDOPTIONS_LINES = (lagCal = "rcal_Predecessor") => [
  T("SCHEDOPTIONS"),
  F("schedoptions_id", "proj_id", "sched_retained_logic", "sched_calendar_on_relationship_lag"),
  R("1", "1", "Y", lagCal)
];

const TASK_LINES = [
  T("TASK"),
  F(...TASK_FIELDS),
  task({ task_id: "100", proj_id: "1", clndr_id: "10", task_type: "TT_Mile", status_code: "TK_Complete", task_code: "M1", target_drtn_hr_cnt: "0", remain_drtn_hr_cnt: "0", act_start_date: "2026-01-05 08:00", act_end_date: "2026-01-05 08:00" }),
  task({ task_id: "101", proj_id: "1", clndr_id: "10", task_type: "TT_Task", status_code: "TK_Complete", task_code: "A1", target_drtn_hr_cnt: "80", remain_drtn_hr_cnt: "0", act_start_date: "2026-01-05 08:00", act_end_date: "2026-01-16 17:00" }),
  task({ task_id: "102", proj_id: "1", clndr_id: "10", task_type: "TT_Task", status_code: "TK_Active", task_code: "A2", target_drtn_hr_cnt: "176", remain_drtn_hr_cnt: "56", phys_complete_pct: "68", act_start_date: "2026-01-19 08:00", total_float_hr_cnt: "0" }),
  task({ task_id: "103", proj_id: "1", clndr_id: "20", task_type: "TT_Task", status_code: "TK_NotStart", task_code: "A3", target_drtn_hr_cnt: "100", remain_drtn_hr_cnt: "100", cstr_type: "CS_MSOA", cstr_date: "2026-03-02 07:00", total_float_hr_cnt: "40" }),
  task({ task_id: "104", proj_id: "1", clndr_id: "20", task_type: "TT_Task", status_code: "TK_NotStart", task_code: "A4", target_drtn_hr_cnt: "4", remain_drtn_hr_cnt: "4", total_float_hr_cnt: "0" }),
  task({ task_id: "105", proj_id: "1", clndr_id: "10", task_type: "TT_Task", status_code: "TK_Complete", task_code: "A5", target_drtn_hr_cnt: "40", remain_drtn_hr_cnt: "0", act_start_date: "2026-01-19 08:00", total_float_hr_cnt: "0" }),
  task({ task_id: "106", proj_id: "1", clndr_id: "10", task_type: "TT_FinMile", status_code: "TK_NotStart", task_code: "M2", target_drtn_hr_cnt: "0", cstr_type: "CS_MEOB", cstr_date: "2026-03-31 17:00", early_end_date: "2026-03-31 17:00", total_float_hr_cnt: "0" }),
  task({ task_id: "107", proj_id: "1", clndr_id: "99", task_type: "TT_Task", status_code: "TK_NotStart", task_code: "A6", target_drtn_hr_cnt: "16", remain_drtn_hr_cnt: "16", total_float_hr_cnt: "80" })
];

const TASKPRED_LINES = [
  T("TASKPRED"),
  F("task_pred_id", "task_id", "pred_task_id", "pred_type", "lag_hr_cnt"),
  R("1", "101", "100", "PR_FS", "0"),
  R("2", "102", "101", "PR_FS", "40"),
  R("3", "103", "102", "PR_SS", "16"),
  R("4", "103", "102", "PR_FF", "0"),
  R("5", "104", "103", "PR_FS", "-20"),
  R("6", "106", "104", "PR_FS", "0"),
  R("7", "106", "999", "PR_FS", "0")
];

const FIXTURE = [
  "ERMHDR\t20.12",
  ...PROJECT_LINES,
  ...CALENDAR_LINES,
  ...SCHEDOPTIONS_LINES(),
  ...TASK_LINES,
  ...TASKPRED_LINES,
  "%E"
].join("\n");

const plan = buildXerImportPlan(parseXerTables(FIXTURE));
const byCode = (p: XerImportPlan, code: string) => {
  const a = p.activities.find((x) => x.code === code);
  assert.ok(a, `activity ${code}`);
  return a;
};

describe("parseXerTables", () => {
  it("pads short rows with empty strings", () => {
    const tables = parseXerTables([T("X"), F("a", "b", "c"), R("1")].join("\n"));
    assert.deepEqual(tables.X.rows, [{ a: "1", b: "", c: "" }]);
  });

  it("parses BOM and CRLF input identically", () => {
    const crlf = "﻿" + FIXTURE.split("\n").join("\r\n");
    assert.deepEqual(parseXerTables(crlf), parseXerTables(FIXTURE));
  });
});

describe("buildXerImportPlan — fixture", () => {
  it("resolves calendars and picks the project calendar as default", () => {
    assert.equal(plan.calendars.length, 2);
    const c10 = plan.calendars.find((c) => c.xerId === "10")!;
    const c20 = plan.calendars.find((c) => c.xerId === "20")!;
    assert.equal(c10.workDays, 31);
    assert.equal(c10.hoursPerDay, 8);
    assert.deepEqual(c10.exceptions, [{ date: "2026-01-26", isWorking: false }]);
    assert.equal(c10.isDefault, false);
    assert.equal(c10.activityCount, 5);
    assert.equal(c20.workDays, 63);
    assert.equal(c20.hoursPerDay, 10);
    assert.deepEqual(c20.exceptions, [{ date: "2026-01-26", isWorking: false }]);
    assert.equal(c20.isDefault, true);
    assert.equal(c20.activityCount, 3);
    assert.equal(plan.calendars.filter((c) => c.isDefault).length, 1);
  });

  it("assigns the default calendar to an unknown calendar id with one warning", () => {
    assert.equal(byCode(plan, "A6").xerCalendarId, "20");
    const w = plan.warnings.filter((x) => /unknown calendar/.test(x));
    assert.equal(w.length, 1);
    assert.match(w[0], /^1 activity /);
  });

  it("maps durations, status and percent", () => {
    const expected: Array<[string, number, string, number]> = [
      ["M1", 0, "COMPLETE", 100],
      ["A1", 10, "COMPLETE", 100],
      ["A3", 10, "NOT_STARTED", 0],
      ["A4", 1, "NOT_STARTED", 0],
      ["A5", 5, "IN_PROGRESS", 80],
      ["M2", 0, "NOT_STARTED", 0],
      ["A6", 2, "NOT_STARTED", 0]
    ];
    for (const [code, duration, status, pct] of expected) {
      const a = byCode(plan, code);
      assert.equal(a.duration, duration, `${code} duration`);
      assert.equal(a.status, status, `${code} status`);
      assert.equal(a.percentComplete, pct, `${code} percent`);
    }
    const a2 = byCode(plan, "A2");
    assert.equal(a2.duration, 22);
    assert.equal(a2.status, "IN_PROGRESS");
    assert.ok(Math.abs(a2.percentComplete - 68.18) <= 0.01, `A2 percent ${a2.percentComplete}`);
    assert.equal(22 - Math.floor((22 * a2.percentComplete) / 100 + 1e-9), 7);
    assert.equal(byCode(plan, "A5").actualFinish, null);
    assert.equal(byCode(plan, "A5").actualStart, "2026-01-19");
  });

  it("imports constraints", () => {
    const a3 = byCode(plan, "A3");
    assert.equal(a3.constraintType, "SNET");
    assert.equal(a3.constraintDate, "2026-03-02");
    const m2 = byCode(plan, "M2");
    assert.equal(m2.constraintType, "FNLT");
    assert.equal(m2.constraintDate, "2026-03-31");
    assert.equal(byCode(plan, "A1").constraintType, null);
  });

  it("counts stats", () => {
    assert.deepEqual(plan.stats.durations, {
      activities: 8,
      changedVsLegacyRule: 4,
      fractionalRounded: 2,
      legacyTotalDays: 49,
      importedTotalDays: 50
    });
    assert.deepEqual(plan.stats.progress, {
      complete: 2,
      inProgress: 2,
      notStarted: 4,
      statusCorrectedFromDates: 1,
      remainingExceedsOriginal: 0
    });
    assert.deepEqual(plan.stats.constraints, {
      imported: 2,
      honoured: 1,
      notModelled: { FNLT: 1 },
      secondaryIgnored: 0
    });
  });

  it("counts p6CriticalCount as 4", () => {
    assert.equal(plan.stats.p6CriticalCount, 4);
  });

  it("keeps parallel relationships and converts lags", () => {
    assert.equal(plan.dependencies.length, 6);
    assert.equal(plan.stats.relationships.imported, 6);
    assert.equal(plan.stats.relationships.dropped, 1);
    assert.equal(plan.stats.relationships.lagCalendar, "rcal_Predecessor");
    assert.deepEqual(plan.dependencies.map((d) => d.lagDays), [0, 5, 2, 0, -2, 0]);
    const pair = plan.dependencies.filter((d) => d.xerPredTaskId === "102" && d.xerSuccTaskId === "103");
    assert.deepEqual(pair.map((d) => d.type), ["SS", "FF"]);
  });

  it("counts lagsApproximated as 1", () => {
    assert.equal(plan.stats.relationships.lagsApproximated, 1);
  });

  it("derives project dates", () => {
    assert.equal(plan.project.xerProjId, "1");
    assert.equal(plan.project.name, "TESTPRJ");
    assert.equal(plan.project.startDate, "2026-01-05");
    assert.equal(plan.project.finishDate, "2026-03-31");
    assert.equal(plan.project.dataDate, "2026-02-02");
    assert.equal(plan.project.derivedDataDate, "2026-01-19");
    assert.equal(plan.project.p6Finish, "2026-03-31");
  });
});

describe("buildXerImportPlan — edge cases", () => {
  const minimal = (lines: { calendars?: string[]; sched?: string[]; tasks: string[]; preds: string[] }) =>
    buildXerImportPlan(
      parseXerTables(
        [
          ...PROJECT_LINES,
          ...(lines.calendars ?? CALENDAR_LINES),
          ...(lines.sched ?? []),
          T("TASK"),
          F(...TASK_FIELDS),
          ...lines.tasks,
          T("TASKPRED"),
          F("task_pred_id", "task_id", "pred_task_id", "pred_type", "lag_hr_cnt"),
          ...lines.preds
        ].join("\n")
      )
    );

  it("converts a 24-hour lag into a Mon–Fri successor", () => {
    const p = minimal({
      sched: SCHEDOPTIONS_LINES("rcal_24Hour"),
      tasks: [
        task({ task_id: "1", proj_id: "1", clndr_id: "10", task_code: "P", target_drtn_hr_cnt: "8" }),
        task({ task_id: "2", proj_id: "1", clndr_id: "10", task_code: "S", target_drtn_hr_cnt: "8" })
      ],
      preds: [R("1", "2", "1", "PR_FS", "168")]
    });
    assert.equal(p.dependencies[0].lagDays, 5);
    assert.equal(p.stats.relationships.lagsApproximated, 1);
    assert.equal(p.stats.relationships.lagCalendar, "rcal_24Hour");
  });

  it("collapses a duplicate pair and type, last wins", () => {
    const p = minimal({
      tasks: [
        task({ task_id: "1", proj_id: "1", clndr_id: "10", task_code: "P", target_drtn_hr_cnt: "8" }),
        task({ task_id: "2", proj_id: "1", clndr_id: "10", task_code: "S", target_drtn_hr_cnt: "8" })
      ],
      preds: [R("1", "2", "1", "PR_FS", "8"), R("2", "2", "1", "PR_FS", "16")]
    });
    assert.equal(p.dependencies.length, 1);
    assert.equal(p.dependencies[0].lagDays, 2);
    assert.equal(p.stats.relationships.duplicatesCollapsed, 1);
  });

  it("synthesises one assumed calendar when there is no CALENDAR table", () => {
    const p = minimal({
      calendars: [],
      tasks: [task({ task_id: "1", proj_id: "1", clndr_id: "10", task_code: "P", target_drtn_hr_cnt: "16" })],
      preds: []
    });
    assert.equal(p.calendars.length, 1);
    assert.equal(p.calendars[0].xerId, "__assumed__");
    assert.equal(p.calendars[0].source, "assumed");
    assert.equal(p.calendars[0].isDefault, true);
    assert.equal(p.calendars[0].workDays, 31);
    assert.equal(p.activities[0].xerCalendarId, "__assumed__");
    assert.equal(p.activities[0].duration, 2);
    assert.equal(p.warnings.filter((w) => /assumed/.test(w)).length, 1);
  });

  it("renames duplicate codes without dropping a task", () => {
    const p = minimal({
      tasks: [
        task({ task_id: "1", proj_id: "1", clndr_id: "10", task_code: "X", target_drtn_hr_cnt: "8" }),
        task({ task_id: "2", proj_id: "1", clndr_id: "10", task_code: "X", target_drtn_hr_cnt: "8" })
      ],
      preds: []
    });
    assert.deepEqual(p.activities.map((a) => a.code), ["X", "X#2"]);
    assert.equal(p.warnings.filter((w) => /duplicated/.test(w)).length, 1);
  });

  it("throws when PROJECT is missing", () => {
    const text = [T("TASK"), F(...TASK_FIELDS), task({ task_id: "1", task_code: "A" })].join("\n");
    assert.throws(() => buildXerImportPlan(parseXerTables(text)), /PROJECT/);
  });

  it("throws when TASK is missing", () => {
    assert.throws(
      () => buildXerImportPlan(parseXerTables(PROJECT_LINES.join("\n"))),
      /XER file does not contain a TASK table or has no tasks/
    );
  });
});

describe("buildXerImportSummary", () => {
  it("compares finishes and passes the contract schema", () => {
    const summary = buildXerImportSummary(plan, {
      projectId: "p1",
      projectName: "TESTPRJ",
      projectFinish: "2026-04-03",
      criticalCount: 3
    });
    assert.equal(summary.finish.deltaCalendarDays, 3);
    assert.deepEqual(summary.critical, { p6: 4, engine: 3 });
    assert.deepEqual(summary.dataDate, { p6: "2026-02-02", engineDerived: "2026-01-19" });
    const c20 = summary.calendars.find((c) => c.name === "Site 6x10")!;
    assert.equal(c20.holidayCount, 1);
    assert.equal(c20.workingExceptionCount, 0);
    assert.doesNotThrow(() => XerImportSummarySchema.parse(summary));
  });
});

describe("buildXerImportPlan — review fixes", () => {
  const build = (projects: string[][], tasks: string[], extraTables: string[] = []) =>
    buildXerImportPlan(
      parseXerTables(
        [
          T("PROJECT"),
          F("proj_id", "proj_short_name", "export_flag"),
          ...projects.map((p) => R(...p)),
          ...CALENDAR_LINES,
          ...extraTables,
          T("TASK"),
          F(...TASK_FIELDS),
          ...tasks
        ].join("\n")
      )
    );
  const one = (v: Partial<Record<(typeof TASK_FIELDS)[number], string>>) =>
    build([["1", "P", "Y"]], [task({ task_id: "1", proj_id: "1", clndr_id: "10", task_code: "X", ...v })]);

  it("selects the first project that has tasks", () => {
    const p = build(
      [["1", "A", "Y"], ["2", "B", "N"]],
      [task({ task_id: "1", proj_id: "2", clndr_id: "10", task_code: "X", target_drtn_hr_cnt: "8" })]
    );
    assert.equal(p.project.xerProjId, "2");
    assert.equal(p.project.name, "B");
    assert.ok(p.warnings.some((w) => /contains 2 projects/.test(w)));
  });

  it("throws when the only project has no tasks", () => {
    assert.throws(
      () =>
        build(
          [["1", "Empty", "Y"]],
          [task({ task_id: "1", proj_id: "9", clndr_id: "10", task_code: "X" })]
        ),
      /XER project "Empty" has no activities in this file/
    );
  });

  it("treats TT_FinMile with only act_end_date as complete", () => {
    const p = one({ task_type: "TT_FinMile", target_drtn_hr_cnt: "0", act_end_date: "2026-02-03 17:00" });
    const a = p.activities[0];
    assert.equal(a.status, "COMPLETE");
    assert.equal(a.actualStart, "2026-02-03");
    assert.equal(a.actualFinish, "2026-02-03");
  });

  it("warns when in-progress remaining exceeds original", () => {
    const p = one({ task_type: "TT_Task", target_drtn_hr_cnt: "40", remain_drtn_hr_cnt: "80", act_start_date: "2026-01-05 08:00" });
    assert.equal(p.activities[0].percentComplete, 0);
    assert.equal(p.stats.progress.remainingExceedsOriginal, 1);
    assert.equal(p.warnings.filter((w) => /remaining duration longer than/.test(w)).length, 1);
  });

  it("warns when not-started remaining differs from original", () => {
    const p = one({ task_type: "TT_Task", target_drtn_hr_cnt: "80", remain_drtn_hr_cnt: "40" });
    assert.equal(p.warnings.filter((w) => /not-started activity .*remaining duration that differs/.test(w)).length, 1);
  });

  it("treats a started activity's SNET as having no effect", () => {
    const p = one({
      task_type: "TT_Task",
      target_drtn_hr_cnt: "80",
      remain_drtn_hr_cnt: "40",
      act_start_date: "2026-01-05 08:00",
      cstr_type: "CS_MSOA",
      cstr_date: "2026-01-05 08:00"
    });
    assert.equal(p.stats.constraints.imported, 1);
    assert.equal(p.stats.constraints.honoured, 0);
    assert.deepEqual(p.stats.constraints.notModelled, { "already started or complete (no effect)": 1 });
    assert.equal(p.activities[0].constraintType, "SNET");
  });

  it("treats an impossible date as empty", () => {
    const p = one({ task_type: "TT_Task", target_drtn_hr_cnt: "80", act_start_date: "2026-02-30 08:00" });
    assert.equal(p.activities[0].actualStart, null);
    assert.equal(p.activities[0].status, "NOT_STARTED");
  });
});

describe("buildXerImportPlan — generated-file layout", () => {
  const GENERATED_FIELDS = {
    PROJECT: ["proj_id", "proj_short_name", "plan_start_date", "plan_end_date", "data_date", "last_recalc_date", "scd_end_date", "sum_data_date"],
    CALENDAR: ["clndr_id", "clndr_name", "default_flag", "proj_id", "day_hr_cnt", "week_hr_cnt", "month_hr_cnt", "year_hr_cnt"],
    TASK: ["task_id", "proj_id", "wbs_id", "clndr_id", "phys_complete_pct", "task_code", "task_name", "task_type", "duration_type", "status_code", "target_drtn_hr_cnt", "remain_drtn_hr_cnt", "total_float_hr_cnt", "early_start_date", "early_end_date", "late_start_date", "late_end_date", "act_start_date", "act_end_date", "restart_date", "reend_date"],
    TASKPRED: ["task_pred_id", "task_id", "pred_task_id", "proj_id", "pred_proj_id", "pred_type", "lag_hr_cnt"]
  };
  const rowOf = (fields: string[], v: Record<string, string>) => R(...fields.map((f) => v[f] ?? ""));

  const text = [
    T("PROJECT"),
    F(...GENERATED_FIELDS.PROJECT),
    rowOf(GENERATED_FIELDS.PROJECT, { proj_id: "1", proj_short_name: "GEN", plan_start_date: "2026-01-05 08:00", scd_end_date: "2026-06-30 16:00" }),
    T("CALENDAR"),
    F(...GENERATED_FIELDS.CALENDAR),
    rowOf(GENERATED_FIELDS.CALENDAR, { clndr_id: "5", clndr_name: "Gen 6x8", default_flag: "Y", proj_id: "1", day_hr_cnt: "8", week_hr_cnt: "48" }),
    T("TASK"),
    F(...GENERATED_FIELDS.TASK),
    rowOf(GENERATED_FIELDS.TASK, { task_id: "1", proj_id: "1", clndr_id: "5", task_code: "G1", task_type: "TT_Task", status_code: "TK_NotStart", target_drtn_hr_cnt: "80", remain_drtn_hr_cnt: "80", early_start_date: "2026-01-12 08:00", early_end_date: "2026-01-23 16:00" }),
    rowOf(GENERATED_FIELDS.TASK, { task_id: "2", proj_id: "1", clndr_id: "5", task_code: "G2", task_type: "TT_Task", status_code: "TK_Active", target_drtn_hr_cnt: "200", remain_drtn_hr_cnt: "15", act_start_date: "2026-01-05 08:00" }),
    T("TASKPRED"),
    F(...GENERATED_FIELDS.TASKPRED),
    rowOf(GENERATED_FIELDS.TASKPRED, { task_pred_id: "1", task_id: "1", pred_task_id: "2", proj_id: "1", pred_proj_id: "1", pred_type: "PR_FS", lag_hr_cnt: "0" })
  ].join("\n");
  const p = buildXerImportPlan(parseXerTables(text));

  it("infers one calendar from hour counts", () => {
    assert.equal(p.calendars.length, 1);
    assert.equal(p.calendars[0].source, "hours_inferred");
    assert.equal(p.calendars[0].workDays, 63);
    assert.equal(p.calendars[0].hoursPerDay, 8);
    assert.equal(p.calendars[0].isDefault, true);
  });

  it("imports no constraints and plans from early dates", () => {
    assert.equal(p.stats.constraints.imported, 0);
    assert.equal(byCode(p, "G1").plannedStart, "2026-01-12");
  });

  it("derives percent from remaining hours", () => {
    const a = byCode(p, "G2");
    assert.equal(a.duration, 25);
    assert.equal(a.status, "IN_PROGRESS");
    assert.equal(a.actualFinish, null);
    assert.equal(a.percentComplete, 92);
  });
});

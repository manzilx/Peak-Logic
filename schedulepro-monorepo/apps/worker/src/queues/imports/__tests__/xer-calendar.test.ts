import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import {
  excelSerialToIsoDate,
  parseClndrData,
  resolveXerCalendars,
  roundHalfUpDays,
  type ResolvedXerCalendar,
  type XerRow
} from "../xer-calendar";

const period = (i: number, s: string, f: string) => `(0||${i}(s|${s}|f|${f})())`;
const day = (n: number, ...p: string[]) => `(0||${n}()(${p.join("")}))`;
const exc = (i: number, serial: number, ...p: string[]) => `(0||${i}(d|${serial})(${p.join("")}))`;
const blob = (days: string[], excs: string[]) =>
  `(0||CalendarData()((0||DaysOfWeek()(${days.join("")}))(0||VIEW(ShowTotal|Y)())(0||Exceptions()(${excs.join("")}))))`;

const REAL_SHAPE =
  "(0||CalendarData()((0||DaysOfWeek()((0||1()())(0||2()((0||0(f|16:00|s|08:00)())))(0||3()((0||0(f|16:00|s|08:00)())))(0||4()((0||0(f|16:00|s|08:00)())))(0||5()((0||0(f|16:00|s|08:00)())))(0||6()((0||0(f|16:00|s|08:00)())))(0||7()())))(0||Exceptions()((0||0(d|41275)())(0||1(d|40179)())))))";

const allResolved: ResolvedXerCalendar[] = [];

function row(id: string, extra: Partial<XerRow> = {}): XerRow {
  return {
    clndr_id: id,
    clndr_name: `Cal ${id}`,
    base_clndr_id: "",
    clndr_type: "CA_Base",
    day_hr_cnt: "",
    week_hr_cnt: "",
    default_flag: "N",
    proj_id: "",
    clndr_data: "",
    ...extra
  };
}

function resolveOne(rows: XerRow[], id: string): ResolvedXerCalendar {
  const cal = resolveXerCalendars(rows, [id]).get(id);
  assert.ok(cal, `calendar ${id} resolved`);
  allResolved.push(cal);
  return cal;
}

function weekBlob(hoursByDay: Record<number, [string, string] | undefined>, excs: string[] = []) {
  const days: string[] = [];
  for (let n = 1; n <= 7; n++) {
    const p = hoursByDay[n];
    days.push(p ? day(n, period(0, p[0], p[1])) : day(n));
  }
  return blob(days, excs);
}

const MON_FRI_8: Record<number, [string, string]> = {
  2: ["08:00", "16:00"],
  3: ["08:00", "16:00"],
  4: ["08:00", "16:00"],
  5: ["08:00", "16:00"],
  6: ["08:00", "16:00"]
};

describe("roundHalfUpDays", () => {
  it("rounds half away from zero and tolerates float noise", () => {
    assert.equal(roundHalfUpDays(2.5), 3);
    assert.equal(roundHalfUpDays(-2.5), -3);
    assert.equal(roundHalfUpDays(2.4999999999), 3);
    assert.equal(roundHalfUpDays(2.4), 2);
    assert.equal(roundHalfUpDays(0), 0);
  });
});

describe("excelSerialToIsoDate", () => {
  it("converts P6 serials to UTC ISO dates", () => {
    assert.equal(excelSerialToIsoDate(41275), "2013-01-01");
    assert.equal(excelSerialToIsoDate(40179), "2010-01-01");
    assert.equal(excelSerialToIsoDate(46023), "2026-01-01");
  });

  it("returns null for non-integer serials", () => {
    assert.equal(excelSerialToIsoDate(1.5), null);
  });
});

describe("parseClndrData / resolveXerCalendars", () => {
  it("Mon–Fri split shift with whole and partial exceptions", () => {
    const split = [period(0, "08:00", "12:00"), period(1, "13:00", "17:00")];
    const b = blob(
      [day(1), day(2, ...split), day(3, ...split), day(4, ...split), day(5, ...split), day(6, ...split), day(7)],
      [exc(0, 46023), exc(1, 46025, period(0, "08:00", "16:00")), exc(2, 46027, period(0, "08:00", "10:00"))]
    );
    const parsed = parseClndrData(b);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.weekdayHours, [0, 8, 8, 8, 8, 8, 0]);

    const cal = resolveOne([row("1", { clndr_data: b })], "1");
    assert.equal(cal.workDays, 31);
    assert.equal(cal.hoursPerDay, 8);
    assert.equal(cal.source, "clndr_data");
    assert.equal(cal.workDaysPerWeek, 5);
    assert.deepEqual(cal.exceptions, [
      { date: "2026-01-01", isWorking: false },
      { date: "2026-01-03", isWorking: true },
      { date: "2026-01-05", isWorking: false }
    ]);
    assert.ok(cal.unsupported.some((w) => /partial/i.test(w) && w.includes("2026-01-05")));
    assert.equal(cal.warnings.some((w) => /partial/i.test(w)), false);
  });

  it("real-shape blob with f before s", () => {
    const cal = resolveOne([row("1", { clndr_data: REAL_SHAPE })], "1");
    assert.equal(cal.workDays, 31);
    assert.equal(cal.hoursPerDay, 8);
    assert.deepEqual(cal.exceptions, [
      { date: "2010-01-01", isWorking: false },
      { date: "2013-01-01", isWorking: false }
    ]);
  });

  it("tolerates 0x7F and whitespace between records", () => {
    const noisy = REAL_SHAPE.split(")").join(")\x7f\x7f\r\n  ");
    assert.equal(parseClndrData(noisy).ok, true);
    const plain = resolveOne([row("1", { clndr_data: REAL_SHAPE })], "1");
    const cal = resolveOne([row("1", { clndr_data: noisy })], "1");
    assert.deepEqual(cal, plain);
  });

  it("Mon–Sat with a half-day Saturday", () => {
    const b = weekBlob({ ...MON_FRI_8, 7: ["08:00", "12:00"] });
    const cal = resolveOne([row("1", { clndr_data: b })], "1");
    assert.equal(cal.workDays, 63);
    assert.equal(cal.hoursPerDay, 8);
    assert.ok(cal.unsupported.some((w) => /partial/i.test(w) && w.includes("Saturday")));
    assert.equal(cal.warnings.some((w) => /partial/i.test(w)), false);
  });

  it("24-hour seven-day calendar", () => {
    const all: Record<number, [string, string]> = {};
    for (let n = 1; n <= 7; n++) all[n] = ["00:00", "00:00"];
    const cal = resolveOne([row("1", { clndr_data: weekBlob(all) })], "1");
    assert.equal(cal.workDays, 127);
    assert.equal(cal.hoursPerDay, 24);
  });

  it("falls back to hour counts when clndr_data is missing", () => {
    const cases: Array<[string, string, number, number, string]> = [
      ["8", "48", 63, 8, "hours_inferred"],
      ["8", "40", 31, 8, "hours_inferred"],
      ["8", "56", 127, 8, "hours_inferred"],
      ["", "", 31, 8, "assumed"]
    ];
    for (const [dayHr, weekHr, mask, hpd, source] of cases) {
      const cal = resolveOne([row("1", { day_hr_cnt: dayHr, week_hr_cnt: weekHr })], "1");
      assert.equal(cal.workDays, mask, `${dayHr}/${weekHr}`);
      assert.equal(cal.hoursPerDay, hpd);
      assert.equal(cal.source, source);
      assert.ok(cal.warnings.some((w) => w.includes("no working-time data")));
    }
  });

  it("malformed blobs do not throw and fall back", () => {
    for (const bad of ["(0||CalendarData()((0||DaysOfWeek()(", "garbage"]) {
      const parsed = parseClndrData(bad);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.weekdayHours, null);
      assert.equal(parsed.exceptions.size, 0);

      const cal = resolveOne([row("1", { clndr_data: bad, day_hr_cnt: "8", week_hr_cnt: "48" })], "1");
      assert.equal(cal.workDays, 63);
      assert.equal(cal.source, "hours_inferred");
      assert.ok(cal.warnings.some((w) => w.includes("no working-time data")));

      const assumed = resolveOne([row("1", { clndr_data: bad })], "1");
      assert.equal(assumed.workDays, 31);
      assert.equal(assumed.hoursPerDay, 8);
      assert.equal(assumed.source, "assumed");
    }
  });

  it("inherits base exceptions; own week and own exceptions win", () => {
    const tenHour: Record<number, [string, string]> = {};
    for (let n = 2; n <= 7; n++) tenHour[n] = ["07:00", "17:00"];
    const rows = [
      row("1", { clndr_data: weekBlob(MON_FRI_8, [exc(0, 46023)]) }),
      row("2", { base_clndr_id: "1", clndr_data: weekBlob(tenHour, [exc(0, 46048)]) }),
      row("3", {
        base_clndr_id: "1",
        clndr_data: weekBlob(tenHour, [exc(0, 46023, period(0, "07:00", "17:00"))])
      })
    ];
    const child = resolveOne(rows, "2");
    assert.equal(child.workDays, 63);
    assert.equal(child.hoursPerDay, 10);
    assert.deepEqual(child.exceptions, [
      { date: "2026-01-01", isWorking: false },
      { date: "2026-01-26", isWorking: false }
    ]);

    const second = resolveOne(rows, "3");
    assert.deepEqual(second.exceptions, [{ date: "2026-01-01", isWorking: true }]);
  });

  it("inherits the week from the base when the child has none", () => {
    const rows = [
      row("1", { clndr_data: weekBlob(MON_FRI_8) }),
      row("2", { base_clndr_id: "1", clndr_data: "(0||CalendarData()((0||Exceptions()())))" })
    ];
    const cal = resolveOne(rows, "2");
    assert.equal(cal.workDays, 31);
    assert.equal(cal.source, "clndr_data");
  });

  it("treats week_hr_cnt = 0 as missing", () => {
    const cal = resolveOne([row("1", { day_hr_cnt: "8", week_hr_cnt: "0" })], "1");
    assert.equal(cal.workDays, 31);
    assert.equal(cal.workDaysPerWeek, 5);
    assert.equal(cal.source, "assumed");
  });

  it("warns and uses the base week when a child's own blob is malformed", () => {
    const rows = [
      row("1", { clndr_data: weekBlob(MON_FRI_8) }),
      row("2", { base_clndr_id: "1", clndr_data: "garbage" })
    ];
    const cal = resolveOne(rows, "2");
    assert.equal(cal.workDays, 31);
    assert.equal(cal.source, "clndr_data");
    assert.ok(cal.warnings.some((w) => w.includes("working-time data could not be read") && /base/.test(w)));
  });

  it("base cycle terminates", () => {
    const rows = [
      row("1", { base_clndr_id: "2", clndr_data: "(0||CalendarData()())" }),
      row("2", { base_clndr_id: "1", clndr_data: "(0||CalendarData()())" })
    ];
    const resolved = resolveXerCalendars(rows, ["1", "2"]);
    assert.equal(resolved.size, 2);
    for (const cal of resolved.values()) {
      allResolved.push(cal);
      assert.equal(cal.workDays, 31);
    }
  });

  it("omits needed ids that are not in rows", () => {
    const resolved = resolveXerCalendars([row("1")], ["1", "99"]);
    assert.equal(resolved.has("99"), false);
    assert.equal(resolved.size, 1);
  });

  it("every resolved calendar has workDays > 0 (runs last)", () => {
    assert.ok(allResolved.length > 0);
    for (const cal of allResolved) assert.ok(cal.workDays > 0, `${cal.xerId} workDays > 0`);
  });
});

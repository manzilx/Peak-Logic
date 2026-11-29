/**
 * Characterization tests for the working-day calendar utilities.
 *
 * These functions are the arithmetic foundation under the what-if
 * simulator and the in-browser CPM preview, and are written to mirror the
 * backend engine's working-day math (see calendar.ts header), but were
 * untested. This suite locks in the core, unambiguous behaviours:
 * bitmask→working-days, weekend/holiday/extra-work-day classification,
 * addWorkingDays (forward / backward / zero-snap / holiday skip /
 * degenerate fallback), signed workingDaysBetween, and snapToWorkingDay.
 *
 * It deliberately does NOT assert the holiday-vs-extra precedence for a
 * date present in BOTH exception lists — that single conflict case is the
 * subject of a separate change, and every assertion here uses
 * non-overlapping exceptions so it is independent of it.
 *
 * 2026-01-05 is a Monday; 2026-01-10 a Saturday.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import {
  compileCalendar,
  isWorkingDay,
  addWorkingDays,
  workingDaysBetween,
  snapToWorkingDay,
  toLocalIso,
  parseLocalIso,
  addWorkingDaysIso,
  type WorkCalendar,
} from "../calendar";

const MON_FRI: WorkCalendar = {
  name: "Mon-Fri",
  workDays: 31, // Mon(1)+Tue(2)+Wed(4)+Thu(8)+Fri(16)
  hoursPerDay: 8,
  exceptions: [],
};

function d(iso: string): Date {
  return new Date(`${iso}T00:00:00`);
}
function isoOf(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

describe("compileCalendar", () => {
  it("expands the bitmask and splits exceptions", () => {
    const cc = compileCalendar({
      ...MON_FRI,
      exceptions: [
        { date: "2026-01-07", isWorking: false }, // holiday
        { date: "2026-01-10", isWorking: true }, // extra work (a Saturday)
      ],
    });
    assert.deepEqual([...cc.workingDows].sort(), [0, 1, 2, 3, 4]); // Mon–Fri
    assert.ok(cc.holidays.has("2026-01-07"));
    assert.ok(cc.extraWorkDays.has("2026-01-10"));
  });
});

describe("isWorkingDay", () => {
  const cc = compileCalendar(MON_FRI);
  it("weekday is working, weekend is not", () => {
    assert.equal(isWorkingDay(d("2026-01-05"), cc), true); // Mon
    assert.equal(isWorkingDay(d("2026-01-10"), cc), false); // Sat
  });
  it("a holiday overrides a working weekday", () => {
    const ccH = compileCalendar({
      ...MON_FRI,
      exceptions: [{ date: "2026-01-07", isWorking: false }],
    });
    assert.equal(isWorkingDay(d("2026-01-07"), ccH), false); // Wed holiday
  });
  it("an extra-work day overrides a non-working weekend", () => {
    const ccE = compileCalendar({
      ...MON_FRI,
      exceptions: [{ date: "2026-01-10", isWorking: true }],
    });
    assert.equal(isWorkingDay(d("2026-01-10"), ccE), true); // Sat made working
  });
});

describe("addWorkingDays", () => {
  const cc = compileCalendar(MON_FRI);
  it("advances within the week", () => {
    assert.equal(isoOf(addWorkingDays(d("2026-01-05"), 4, cc)), "2026-01-09"); // Mon+4 → Fri
  });
  it("skips the weekend when advancing past Friday", () => {
    assert.equal(isoOf(addWorkingDays(d("2026-01-05"), 5, cc)), "2026-01-12"); // → next Mon
  });
  it("n=0 snaps a non-working day forward to the next working day", () => {
    assert.equal(isoOf(addWorkingDays(d("2026-01-10"), 0, cc)), "2026-01-12"); // Sat → Mon
  });
  it("steps backward through working days", () => {
    assert.equal(isoOf(addWorkingDays(d("2026-01-09"), -4, cc)), "2026-01-05"); // Fri-4 → Mon
  });
  it("skips a holiday in the span", () => {
    const ccH = compileCalendar({
      ...MON_FRI,
      exceptions: [{ date: "2026-01-07", isWorking: false }],
    });
    // Without the holiday Mon+4 = Fri 01-09; the Wed holiday pushes it to Mon 01-12.
    assert.equal(isoOf(addWorkingDays(d("2026-01-05"), 4, ccH)), "2026-01-12");
  });
  it("falls back to calendar days for a degenerate (no working days) calendar", () => {
    const ccNone = compileCalendar({
      name: "none",
      workDays: 0,
      hoursPerDay: 8,
      exceptions: [],
    });
    assert.equal(isoOf(addWorkingDays(d("2026-01-05"), 3, ccNone)), "2026-01-08");
  });
});

describe("workingDaysBetween", () => {
  const cc = compileCalendar(MON_FRI);
  it("counts working-day steps, exclusive of the start", () => {
    assert.equal(workingDaysBetween(d("2026-01-05"), d("2026-01-09"), cc), 4); // Mon→Fri
  });
  it("is signed (negative when the end precedes the start)", () => {
    assert.equal(workingDaysBetween(d("2026-01-09"), d("2026-01-05"), cc), -4);
  });
  it("is zero for the same day", () => {
    assert.equal(workingDaysBetween(d("2026-01-05"), d("2026-01-05"), cc), 0);
  });
});

describe("snapToWorkingDay", () => {
  const cc = compileCalendar(MON_FRI);
  it("moves a weekend date to the next working day", () => {
    assert.equal(isoOf(snapToWorkingDay(d("2026-01-10"), cc)), "2026-01-12"); // Sat → Mon
  });
  it("leaves a working day unchanged", () => {
    assert.equal(isoOf(snapToWorkingDay(d("2026-01-05"), cc)), "2026-01-05");
  });
});

describe("addWorkingDaysIso / toLocalIso / parseLocalIso", () => {
  const MON_SAT: WorkCalendar = {
    name: "Mon-Sat",
    workDays: 63,
    hoursPerDay: 8,
    exceptions: [],
  };
  it("adds working days on a Mon–Sat calendar (start day not counted)", () => {
    const cc = compileCalendar(MON_SAT);
    assert.equal(addWorkingDaysIso("2026-01-05", 10, cc), "2026-01-16");
  });
  it("skips a holiday inside the span", () => {
    const cc = compileCalendar({
      ...MON_SAT,
      exceptions: [{ date: "2026-01-08", isWorking: false }],
    });
    assert.equal(addWorkingDaysIso("2026-01-05", 10, cc), "2026-01-17");
  });
  it("defaults to the Mon–Sat DEFAULT_CALENDAR", () => {
    assert.equal(addWorkingDaysIso("2026-01-05", 10), "2026-01-16");
  });
  it("round-trips toLocalIso(parseLocalIso(x))", () => {
    for (const x of ["2026-01-05", "2026-03-08", "2026-12-31", "2024-02-29"]) {
      assert.equal(toLocalIso(parseLocalIso(x)), x);
    }
  });
  it("uses the date part of a full ISO timestamp", () => {
    assert.equal(toLocalIso(parseLocalIso("2026-01-05T23:59:59.000Z")), "2026-01-05");
    const cc = compileCalendar(MON_SAT);
    assert.equal(addWorkingDaysIso("2026-01-05T23:59:59.000Z", 10, cc), "2026-01-16");
  });
});

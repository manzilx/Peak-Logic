/**
 * Working-day calendar utilities for the web app's own date math (the Delay
 * Analysis event form's delay-window ends, local-date parsing for the Critical
 * Path Impact chart). Mirrors the engine's working-day logic so those dates
 * agree with it on non-7-day calendars. This is not a scheduler: every
 * schedule figure comes from the engine.
 *
 * Day-of-week convention matches Prisma + Python backend:
 *   Mon=0, Tue=1, Wed=2, Thu=3, Fri=4, Sat=5, Sun=6
 *
 * workDays bitmask convention (matches schema.prisma):
 *   Mon=1, Tue=2, Wed=4, Thu=8, Fri=16, Sat=32, Sun=64
 *   Default 63 = Mon–Sat.
 */

export interface WorkCalendarException {
  /** ISO date string YYYY-MM-DD */
  date: string;
  /** true = extra working day, false = holiday / non-working */
  isWorking: boolean;
}

export interface WorkCalendar {
  /** Display name */
  name: string;
  /** Bitmask: Mon=1…Sun=64. 63 = Mon–Sat */
  workDays: number;
  /** Work hours per working day (used for hours ↔ days conversions) */
  hoursPerDay: number;
  /** Exceptions override the bitmask for specific dates */
  exceptions: WorkCalendarException[];
}

const MS_PER_DAY = 86400000;

/** Default Mon–Sat, 8.5h/day, no holidays — same default as Prisma schema. */
export const DEFAULT_CALENDAR: WorkCalendar = {
  name: "Standard",
  workDays: 63, // Mon–Sat (1+2+4+8+16+32)
  hoursPerDay: 8.5,
  exceptions: [],
};

/** Bitmask → Set<dow> (Mon=0 … Sun=6) */
function bitmaskToDowSet(mask: number): Set<number> {
  const set = new Set<number>();
  // bit 0 = Mon(1), bit 1 = Tue(2), … bit 6 = Sun(64)
  for (let i = 0; i < 7; i++) {
    if (mask & (1 << i)) set.add(i);
  }
  return set;
}

/** Convert JS Date.getDay() (Sun=0..Sat=6) → our DOW (Mon=0..Sun=6) */
function dowOf(d: Date): number {
  const js = d.getDay(); // 0=Sun .. 6=Sat
  return (js + 6) % 7; // 0=Mon .. 6=Sun
}

/** ISO date (YYYY-MM-DD) for a local Date */
function isoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Exported name for {@link isoDate}: YYYY-MM-DD from LOCAL y/m/d (never toISOString). */
export const toLocalIso = isoDate;

/** Local-midnight Date from the first 10 chars (YYYY-MM-DD) of an ISO string. */
export function parseLocalIso(iso: string): Date {
  const y = Number(iso.slice(0, 4));
  const m = Number(iso.slice(5, 7));
  const day = Number(iso.slice(8, 10));
  return new Date(y, m - 1, day);
}

/**
 * Pre-compiled calendar for fast lookups during CPM. Keeps a bitmask set
 * and two Maps (holidays, extra work days) derived from exceptions.
 */
export interface CompiledCalendar {
  workingDows: Set<number>;
  holidays: Set<string>; // ISO dates that are non-working despite bitmask
  extraWorkDays: Set<string>; // ISO dates that are working despite bitmask
  hoursPerDay: number;
}

export function compileCalendar(cal: WorkCalendar): CompiledCalendar {
  const workingDows = bitmaskToDowSet(cal.workDays);
  const holidays = new Set<string>();
  const extraWorkDays = new Set<string>();
  for (const ex of cal.exceptions) {
    if (ex.isWorking) extraWorkDays.add(ex.date);
    else holidays.add(ex.date);
  }
  return {
    workingDows,
    holidays,
    extraWorkDays,
    hoursPerDay: cal.hoursPerDay,
  };
}

export function isWorkingDay(d: Date, cc: CompiledCalendar): boolean {
  const iso = isoDate(d);
  // Precedence must match the authoritative Python engine
  // (postgres_cpm_service / inmemory_cpm `_is_working_day`): an explicit
  // extra-work-day wins over a holiday on the same date, which in turn
  // overrides the weekly bitmask. Checking holidays first (the prior
  // order) disagreed with the backend whenever a date landed in both
  // exception sets — which compileCalendar can produce from duplicate or
  // conflicting exceptions — silently breaking the preview/commit parity
  // this module exists to guarantee.
  if (cc.extraWorkDays.has(iso)) return true;
  if (cc.holidays.has(iso)) return false;
  return cc.workingDows.has(dowOf(d));
}

/**
 * Add `n` working days to `d`. Returns a new Date.
 * - n = 0  → same day if working, otherwise nearest next working day
 * - n > 0  → advances through working days
 * - n < 0  → steps backwards through working days
 *
 * If the calendar has ZERO working days (empty bitmask + no exceptions),
 * this falls back to calendar-day arithmetic to avoid an infinite loop.
 */
export function addWorkingDays(
  d: Date,
  n: number,
  cc: CompiledCalendar
): Date {
  if (cc.workingDows.size === 0 && cc.extraWorkDays.size === 0) {
    // Degenerate calendar — behave like 7-day.
    const r = new Date(d);
    r.setDate(r.getDate() + n);
    return r;
  }

  const cur = new Date(d);
  cur.setHours(0, 0, 0, 0);

  if (n === 0) {
    // Snap forward to the next working day (inclusive).
    while (!isWorkingDay(cur, cc)) {
      cur.setDate(cur.getDate() + 1);
    }
    return cur;
  }

  const step = n > 0 ? 1 : -1;
  let remaining = Math.abs(n);
  while (remaining > 0) {
    cur.setDate(cur.getDate() + step);
    if (isWorkingDay(cur, cc)) remaining -= 1;
  }
  return cur;
}

/**
 * ISO-string wrapper around {@link addWorkingDays}. Only the first 10 chars
 * (YYYY-MM-DD) of `iso` are used, as a local date.
 *
 * "start + n" follows `addWorkingDays`: the start day is NOT counted; the
 * result is the n-th working day after the start (e.g. Mon + 4 = Fri on a
 * Mon–Fri calendar). n = 0 snaps forward to the start day or the next
 * working day; n < 0 steps backwards.
 */
export function addWorkingDaysIso(
  iso: string,
  n: number,
  cal: CompiledCalendar = compileCalendar(DEFAULT_CALENDAR)
): string {
  return toLocalIso(addWorkingDays(parseLocalIso(iso), n, cal));
}

/**
 * Count working days from a (inclusive-start, exclusive-end) — i.e. the
 * number of working-day steps needed to move from a to b. If b < a the
 * result is negative. Returns 0 if a and b represent the same day.
 */
export function workingDaysBetween(
  a: Date,
  b: Date,
  cc: CompiledCalendar
): number {
  if (cc.workingDows.size === 0 && cc.extraWorkDays.size === 0) {
    return Math.round((b.getTime() - a.getTime()) / MS_PER_DAY);
  }
  const aMid = new Date(a);
  aMid.setHours(0, 0, 0, 0);
  const bMid = new Date(b);
  bMid.setHours(0, 0, 0, 0);
  if (aMid.getTime() === bMid.getTime()) return 0;

  const step = bMid > aMid ? 1 : -1;
  const cur = new Date(aMid);
  let count = 0;
  while (cur.getTime() !== bMid.getTime()) {
    cur.setDate(cur.getDate() + step);
    if (isWorkingDay(cur, cc)) count += step;
  }
  return count;
}

/** Snap a date to the next working day (same day if already working). */
export function snapToWorkingDay(d: Date, cc: CompiledCalendar): Date {
  const r = new Date(d);
  r.setHours(0, 0, 0, 0);
  while (!isWorkingDay(r, cc)) {
    r.setDate(r.getDate() + 1);
  }
  return r;
}

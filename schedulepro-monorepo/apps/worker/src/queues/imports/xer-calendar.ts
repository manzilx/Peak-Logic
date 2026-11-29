/**
 * Primavera P6 XER `CALENDAR` rows -> the app's calendar model.
 *
 * The engine models a calendar as a `workDays` bitmask (Mon=1, Tue=2,
 * Wed=4, Thu=8, Fri=16, Sat=32, Sun=64) plus whole-day exceptions. P6
 * stores working time as hour ranges inside the nested `clndr_data`
 * blob, shaped `( N || NAME ( attrs ) ( children* ) )`. Weekday 1 is
 * Sunday ... 7 is Saturday; exception dates are serials counted from
 * 1899-12-30. Pure module: no Prisma or Nest imports.
 */

export type XerRow = Record<string, string>;

const DAY_MS = 86400000;
const EPS = 0.01;
const MAX_DEPTH = 16;
const MAX_BASE_DEPTH = 8;
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Round half away from zero, tolerant of float noise like 5.4999999. */
export function roundHalfUpDays(x: number): number {
  return Math.sign(x) * Math.floor(Math.abs(x) + 0.5 + 1e-9) + 0;
}

/** P6/Excel day serial (days since 1899-12-30) -> "YYYY-MM-DD", UTC only. */
export function excelSerialToIsoDate(serial: number): string | null {
  if (!Number.isInteger(serial)) return null;
  const d = new Date(Date.UTC(1899, 11, 30) + serial * DAY_MS);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

interface ClndrNode {
  name: string;
  attrs: Map<string, string>;
  children: ClndrNode[];
}

class ClndrSyntaxError extends Error {}

function isSkippable(code: number): boolean {
  return code <= 0x20 || code === 0x7f;
}

function stripSkippable(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    if (!isSkippable(s.charCodeAt(i))) out += s[i];
  }
  return out;
}

/** Recursive-descent tokeniser over `( N || NAME ( attrs ) ( children* ) )`. */
function parseTree(blob: string): ClndrNode {
  let pos = 0;

  const skip = () => {
    while (pos < blob.length && isSkippable(blob.charCodeAt(pos))) pos++;
  };
  const expect = (ch: string) => {
    skip();
    if (blob[pos] !== ch) throw new ClndrSyntaxError(`expected '${ch}' at ${pos}`);
    pos++;
  };
  // Read raw text up to (not including) `stop`; brackets in between are errors.
  const readUntil = (stop: string): string => {
    const start = pos;
    while (pos < blob.length && blob[pos] !== stop) {
      if (blob[pos] === "(" || blob[pos] === ")") {
        throw new ClndrSyntaxError(`unexpected '${blob[pos]}' at ${pos}`);
      }
      pos++;
    }
    if (pos >= blob.length) throw new ClndrSyntaxError("unexpected end of data");
    return blob.slice(start, pos);
  };

  const parseRecord = (depth: number): ClndrNode => {
    if (depth > MAX_DEPTH) throw new ClndrSyntaxError("nesting too deep");
    expect("(");
    skip();
    const start = pos;
    while (pos < blob.length && blob[pos] !== "|") {
      if (blob[pos] === "(" || blob[pos] === ")") {
        throw new ClndrSyntaxError(`unexpected '${blob[pos]}' at ${pos}`);
      }
      pos++;
    }
    if (pos === start) throw new ClndrSyntaxError(`missing record number at ${pos}`);
    expect("|");
    expect("|");
    skip();
    const name = stripSkippable(readUntil("("));
    expect("(");
    const rawAttrs = stripSkippable(readUntil(")"));
    expect(")");
    const attrs = new Map<string, string>();
    if (rawAttrs.length > 0) {
      const parts = rawAttrs.split("|");
      for (let i = 0; i + 1 < parts.length; i += 2) {
        attrs.set(parts[i].toLowerCase(), parts[i + 1]);
      }
    }
    expect("(");
    const children: ClndrNode[] = [];
    for (;;) {
      skip();
      if (pos >= blob.length) throw new ClndrSyntaxError("unexpected end of data");
      if (blob[pos] === ")") break;
      children.push(parseRecord(depth + 1));
    }
    expect(")");
    expect(")");
    return { name, attrs, children };
  };

  const root = parseRecord(1);
  skip();
  if (pos !== blob.length) throw new ClndrSyntaxError(`trailing data at ${pos}`);
  return root;
}

function findNode(node: ClndrNode, match: (name: string) => boolean): ClndrNode | null {
  if (match(node.name)) return node;
  for (const child of node.children) {
    const found = findNode(child, match);
    if (found) return found;
  }
  return null;
}

/** "H:MM", "HH:MM" (optionally ":SS") with optional AM/PM -> minutes, or null. */
function parseTimeMinutes(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp][Mm])?$/.exec(raw.trim());
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  if (min > 59) return null;
  if (m[3]) {
    if (h < 1 || h > 12) return null;
    const pm = m[3].toLowerCase() === "pm";
    h = (h % 12) + (pm ? 12 : 0);
  } else if (h > 24) {
    return null;
  }
  return h * 60 + min;
}

/** Sum of `f − s` over period children (+24 h when f ≤ s), capped at 24. */
function sumPeriodHours(node: ClndrNode): number {
  let minutes = 0;
  for (const period of node.children) {
    const s = parseTimeMinutes(period.attrs.get("s"));
    const f = parseTimeMinutes(period.attrs.get("f"));
    if (s === null || f === null) continue;
    minutes += f <= s ? f - s + 24 * 60 : f - s;
  }
  return Math.min(minutes / 60, 24);
}

export interface ParsedClndrData {
  weekdayHours: number[] | null; // index 0 = Sunday … 6 = Saturday
  exceptions: Map<string, number>; // ISO date -> hours (0 = non-working)
  ok: boolean;
}

export function parseClndrData(blob: string): ParsedClndrData {
  let root: ClndrNode;
  try {
    root = parseTree(blob ?? "");
  } catch {
    return { weekdayHours: null, exceptions: new Map(), ok: false };
  }

  let weekdayHours: number[] | null = null;
  const daysNode = findNode(root, (n) => n.toLowerCase() === "daysofweek");
  if (daysNode) {
    weekdayHours = [0, 0, 0, 0, 0, 0, 0];
    for (const dayNode of daysNode.children) {
      if (!/^[1-7]$/.test(dayNode.name)) continue;
      const idx = parseInt(dayNode.name, 10) - 1;
      weekdayHours[idx] = Math.min(weekdayHours[idx] + sumPeriodHours(dayNode), 24);
    }
  }

  const exceptions = new Map<string, number>();
  const excNode = findNode(root, (n) => /exceptions$/i.test(n));
  if (excNode) {
    for (const child of excNode.children) {
      const serial = parseInt(child.attrs.get("d") ?? "", 10);
      if (!Number.isInteger(serial) || serial < 20000 || serial > 80000) continue;
      const date = excelSerialToIsoDate(serial);
      if (date === null) continue;
      exceptions.set(date, sumPeriodHours(child));
    }
  }

  return { weekdayHours, exceptions, ok: true };
}

export interface ResolvedXerCalendar {
  xerId: string;
  name: string;
  workDays: number; // Mon=1 … Sun=64, never 0
  hoursPerDay: number; // divisor used, 0 < h <= 24
  p6DayHrCnt: number | null;
  workDaysPerWeek: number;
  exceptions: Array<{ date: string; isWorking: boolean }>; // unique, ascending
  source: "clndr_data" | "hours_inferred" | "assumed";
  warnings: string[];
  unsupported: string[];
}

/** P6 weekday n (1 = Sunday … 7 = Saturday) -> engine bit. */
function weekdayBit(n: number): number {
  return n === 1 ? 64 : 1 << (n - 2);
}

function popcount(mask: number): number {
  let n = 0;
  for (let m = mask; m; m &= m - 1) n++;
  return n;
}

function parseCount(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

function fmtHours(h: number): string {
  return String(Math.round(h * 100) / 100);
}

/** Most common positive value; ties go to the larger. */
function modalHours(hours: number[]): number | null {
  const counts = new Map<number, number>();
  for (const h of hours) {
    if (h <= 0) continue;
    const key = Math.round(h * 1e6) / 1e6;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let best: number | null = null;
  let bestCount = 0;
  for (const [h, c] of counts) {
    if (c > bestCount || (c === bestCount && best !== null && h > best)) {
      best = h;
      bestCount = c;
    }
  }
  return best;
}

export function resolveXerCalendars(
  rows: XerRow[],
  neededIds: Iterable<string>
): Map<string, ResolvedXerCalendar> {
  const byId = new Map<string, XerRow>();
  for (const row of rows) {
    const id = (row.clndr_id ?? "").trim();
    if (id && !byId.has(id)) byId.set(id, row);
  }

  const parsedCache = new Map<string, ParsedClndrData>();
  const parsedFor = (id: string): ParsedClndrData => {
    let parsed = parsedCache.get(id);
    if (!parsed) {
      parsed = parseClndrData(byId.get(id)?.clndr_data ?? "");
      parsedCache.set(id, parsed);
    }
    return parsed;
  };

  // Own id first, then base ancestors nearest-first; stops on cycles and depth.
  const chainFor = (id: string): string[] => {
    const chain = [id];
    const visited = new Set([id]);
    let current = byId.get(id);
    for (let depth = 0; depth < MAX_BASE_DEPTH && current; depth++) {
      const baseId = (current.base_clndr_id ?? "").trim();
      if (!baseId || visited.has(baseId) || !byId.has(baseId)) break;
      visited.add(baseId);
      chain.push(baseId);
      current = byId.get(baseId);
    }
    return chain;
  };

  const result = new Map<string, ResolvedXerCalendar>();
  for (const rawId of neededIds) {
    const id = rawId.trim();
    const row = byId.get(id);
    if (!row || result.has(id)) continue;

    const name = (row.clndr_name ?? "").trim() || id;
    const label = `Calendar "${name}" (${id})`;
    const warnings: string[] = [];
    const unsupported: string[] = [];
    const chain = chainFor(id);
    const p6DayHrCnt = parseCount(row.day_hr_cnt);
    const weekHrCnt = parseCount(row.week_hr_cnt);

    let weekdayHours: number[] | null = null;
    for (const cid of chain) {
      const wh = parsedFor(cid).weekdayHours;
      if (wh) {
        weekdayHours = wh;
        break;
      }
    }

    let workDays = 0;
    let hoursPerDay = 0;
    let source: ResolvedXerCalendar["source"] = "clndr_data";
    const modal = weekdayHours ? modalHours(weekdayHours) : null;
    if (weekdayHours && modal !== null) {
      for (let i = 0; i < 7; i++) {
        if (weekdayHours[i] >= 0.5 * modal) workDays |= weekdayBit(i + 1);
      }
      hoursPerDay = modal;
    }

    if (workDays === 0) {
      const d = p6DayHrCnt !== null && p6DayHrCnt > 0 && p6DayHrCnt <= 24 ? p6DayHrCnt : 8;
      const n =
        weekHrCnt === null ? 5 : Math.min(7, Math.max(1, roundHalfUpDays(weekHrCnt / d)));
      workDays = n === 7 ? 127 : n === 6 ? 63 : n === 5 ? 31 : (1 << n) - 1;
      hoursPerDay = d;
      source = p6DayHrCnt === null || weekHrCnt === null ? "assumed" : "hours_inferred";
      warnings.push(
        `${label} has no working-time data; assumed ${n} working day${n === 1 ? "" : "s"}/week at ${fmtHours(d)} h/day — verify in Settings`
      );
    } else if (weekdayHours && modal !== null) {
      const longer: string[] = [];
      for (let i = 0; i < 7; i++) {
        const h = weekdayHours[i];
        if (h > 0 && h < modal - EPS) {
          const treated = h >= 0.5 * modal ? "working" : "non-working";
          unsupported.push(
            `${label} has a partial working day on ${DAY_NAMES[i]} (${fmtHours(h)} h of ${fmtHours(modal)} h); treated as ${treated}.`
          );
        } else if (h > modal + EPS) {
          longer.push(`${DAY_NAMES[i]} ${fmtHours(h)} h`);
        }
      }
      if (longer.length > 0) {
        unsupported.push(
          `${label} has working weekdays with differing full-day hours (${longer.join(", ")}); durations converted at ${fmtHours(modal)} h/day.`
        );
      }
    }

    const ownBlob = (row.clndr_data ?? "").trim();
    if (ownBlob !== "" && !parsedFor(id).ok) {
      const usedBase = workDays !== 0 && source === "clndr_data";
      warnings.push(
        `${label}: working-time data could not be read; ${
          usedBase
            ? "used the base calendar's working week instead"
            : "used the hours-based assumption instead"
        } — verify in Settings`
      );
    }

    if (p6DayHrCnt !== null && Math.abs(hoursPerDay - p6DayHrCnt) > EPS) {
      warnings.push(
        `${label}: P6 hours/day setting is ${fmtHours(p6DayHrCnt)}, working week is ${fmtHours(hoursPerDay)} h/day; durations converted at ${fmtHours(hoursPerDay)}.`
      );
    }

    // Base chain first (farthest ancestor first), then own; own wins per date.
    const mergedHours = new Map<string, number>();
    for (let i = chain.length - 1; i >= 0; i--) {
      for (const [date, h] of parsedFor(chain[i]).exceptions) mergedHours.set(date, h);
    }
    const exceptions: Array<{ date: string; isWorking: boolean }> = [];
    for (const date of [...mergedHours.keys()].sort()) {
      const h = mergedHours.get(date) ?? 0;
      const isWorking = h > 0 && h >= 0.5 * hoursPerDay;
      if (h > 0 && h < hoursPerDay - EPS) {
        unsupported.push(
          `${label} has a partial-day exception on ${date} (${fmtHours(h)} h of ${fmtHours(hoursPerDay)} h); treated as ${isWorking ? "working" : "non-working"}.`
        );
      }
      exceptions.push({ date, isWorking });
    }

    result.set(id, {
      xerId: id,
      name,
      workDays,
      hoursPerDay,
      p6DayHrCnt,
      workDaysPerWeek: popcount(workDays),
      exceptions,
      source,
      warnings,
      unsupported
    });
  }
  return result;
}

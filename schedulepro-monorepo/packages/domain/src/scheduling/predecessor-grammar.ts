/**
 * Predecessor token grammar shared by the web Activity Editor and the
 * worker's XLSX import/export.
 *   ENG-01 → FS+0 · ENG-01+5 → FS+5 · ENG-01(SS) → SS+0 · ENG-01(FF)+3 → FF+3
 * Lifted from apps/web activity-editor.tsx with ONE deliberate tightening:
 * a type suffix outside FS/SS/FF/SF (e.g. "(XY)") is an invalid token
 * instead of being blind-cast into the union.
 */
export type PredecessorDepType = "fs" | "ss" | "ff" | "sf";

export interface PredecessorRef {
  predecessorCode: string;
  successorCode: string;
  type: PredecessorDepType;
  lagDays: number;
}

export interface ParsedPredecessorText {
  deps: PredecessorRef[];
  /** Tokens that failed parsing OR referenced a non-existent code. */
  invalidTokens: string[];
}

// `.` is included because dotted activity codes (T-1.2) are common in
// P6-derived data and would otherwise fail to round-trip through an
// export. It stays unambiguous: `.` can't start a lag, so greedy code
// matching still hands `+3`/`-3` to the lag group.
const PRED_RE = /^([A-Za-z0-9_.-]+)(?:\(([A-Z]{2})\))?([+-]\d+)?$/;
const VALID_TYPES = new Set(["FS", "SS", "FF", "SF"]);

/**
 * Can this activity code survive a trip through the token grammar?
 *
 * Codes are not charset-constrained on the way in (CSV import and XER's
 * raw task_code both allow anything), but a predecessor token is parsed
 * with PRED_RE. Emitting an unrepresentable code produces one of two
 * bad outcomes on re-import:
 *   "T 1"  → fails to parse, the link is silently dropped
 *   "X+1"  → parses as predecessor "X" with lag +1, FABRICATING a link
 *            to a different activity
 * The second is data corruption, so exporters must check before writing
 * a token rather than trusting the code.
 */
export function isRoundTrippableCode(code: string): boolean {
  return /^[A-Za-z0-9_.-]+$/.test(code);
}

export function parsePredecessorText(
  successorCode: string,
  text: string,
  knownCodes?: ReadonlySet<string>
): ParsedPredecessorText {
  const result: ParsedPredecessorText = { deps: [], invalidTokens: [] };
  if (!text.trim()) return result;
  for (const raw of text.split(",")) {
    const token = raw.trim();
    if (!token) continue;
    const m = token.match(PRED_RE);
    if (!m) { result.invalidTokens.push(token); continue; }
    const [, code, type, lag] = m;
    if (type !== undefined && !VALID_TYPES.has(type)) {
      result.invalidTokens.push(token); continue;
    }
    if (knownCodes && !knownCodes.has(code)) {
      result.invalidTokens.push(token); continue;
    }
    result.deps.push({
      predecessorCode: code,
      successorCode,
      type: (type?.toLowerCase() ?? "fs") as PredecessorDepType,
      lagDays: lag ? parseInt(lag, 10) : 0,
    });
  }
  return result;
}

export function formatPredecessorText(
  successorCode: string,
  deps: ReadonlyArray<PredecessorRef>
): string {
  return deps
    .filter((d) => d.successorCode === successorCode)
    .map((d) => {
      const lag = d.lagDays === 0 ? "" : `${d.lagDays >= 0 ? "+" : ""}${d.lagDays}`;
      const type = d.type === "fs" ? "" : `(${d.type.toUpperCase()})`;
      return `${d.predecessorCode}${type}${lag}`;
    })
    .join(", ");
}

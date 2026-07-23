import ExcelJS from "exceljs"; // CJS default import — do NOT use named imports
import {
  formatPredecessorText,
  parsePredecessorText,
  type PredecessorRef
} from "@schedulepro/domain";

export function cellToString(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (value instanceof Date) return value.toISOString().split("T")[0];
  if (typeof value === "object") {
    const v = value as Record<string, unknown>;
    if (Array.isArray(v.richText)) {
      return (v.richText as Array<{ text?: unknown }>)
        .map((r) => (typeof r.text === "string" ? r.text : "")).join("");
    }
    if ("text" in v) return cellToString(v.text);      // hyperlink
    if ("result" in v) return cellToString(v.result);  // formula / sharedFormula
    if ("error" in v) return "";                       // #N/A etc.
  }
  return "";
}

/** Integer coercion, CSV parity: parseInt semantics, 0 fallback. */
export function cellToNumber(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : 0;
  const s = cellToString(value).trim();
  if (!s) return 0;
  const n = Number.parseInt(s, 10);
  return Number.isNaN(n) ? 0 : n;
}

export interface ParsedXlsxRow {
  code: string;
  name: string;
  duration: number;
  wbs: string;
  deps: PredecessorRef[]; // grammar-valid, non-self tokens
  invalidTokens: string[]; // bad grammar, unknown type, self-reference
}

export interface ParsedXlsxActivities {
  rows: ParsedXlsxRow[];
  skippedInvalid: number;
}

const HEADER_ALIASES = {
  code: ["code", "activity code", "activity id", "task code", "id"],
  name: ["name", "activity name", "task name", "description", "activity description"],
  duration: [
    "duration",
    "dur",
    "duration days",
    "duration (days)",
    "original duration",
    "orig duration",
  ],
  predecessors: ["predecessors", "predecessor", "preds", "pred"],
  wbs: ["wbs", "wbs code", "wbs path"],
} as const;

const LOAD_ERROR =
  "Could not read the .xlsx file — it does not appear to be a valid Excel workbook";

const MAX_ROWS = 50_000;

function normalizeHeaderCell(value: unknown): string {
  return cellToString(value).trim().toLowerCase().replace(/[\s_]+/g, " ");
}

function findColumnIndex(headerCells: string[], aliases: readonly string[]): number {
  for (const alias of aliases) {
    const idx = headerCells.indexOf(alias);
    if (idx !== -1) return idx;
  }
  return -1;
}

export async function parseXlsxActivities(buffer: Buffer): Promise<ParsedXlsxActivities> {
  const workbook = new ExcelJS.Workbook();
  try {
    // exceljs's own .d.ts locally shadows `Buffer` as an ArrayBuffer-shaped
    // interface, which is structurally incompatible with the real (Node)
    // Buffer type from newer @types/node. The runtime value is a plain
    // Node Buffer regardless — bypass the mismatched structural check.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await workbook.xlsx.load(buffer as any);
  } catch {
    throw new Error(LOAD_ERROR);
  }

  const worksheet =
    workbook.worksheets.find(
      (ws) => ws.name.trim().toLowerCase() === "activities"
    ) ?? workbook.worksheets[0];

  if (!worksheet) {
    throw new Error(LOAD_ERROR);
  }

  let headerRowNumber = -1;
  let codeIdx = -1;
  let nameIdx = -1;
  let durationIdx = -1;
  let predIdx = -1;
  let wbsIdx = -1;

  const maxScanRow = Math.min(10, worksheet.rowCount);
  for (let rowNum = 1; rowNum <= maxScanRow; rowNum++) {
    const row = worksheet.getRow(rowNum);
    const cells: string[] = [];
    row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      cells[colNumber - 1] = normalizeHeaderCell(cell.value);
    });

    const candidateCodeIdx = findColumnIndex(cells, HEADER_ALIASES.code);
    const candidateNameIdx = findColumnIndex(cells, HEADER_ALIASES.name);

    if (candidateCodeIdx !== -1 && candidateNameIdx !== -1) {
      headerRowNumber = rowNum;
      codeIdx = candidateCodeIdx;
      nameIdx = candidateNameIdx;
      durationIdx = findColumnIndex(cells, HEADER_ALIASES.duration);
      predIdx = findColumnIndex(cells, HEADER_ALIASES.predecessors);
      wbsIdx = findColumnIndex(cells, HEADER_ALIASES.wbs);
      break;
    }
  }

  if (headerRowNumber === -1) {
    throw new Error(
      "XLSX must have a header row with at minimum 'code' and 'name' columns (within the first 10 rows)"
    );
  }

  // rowCount (not actualRowCount) — actualRowCount undercounts when a fully
  // blank row sits between data rows, which would silently truncate the scan.
  const lastRowNumber = worksheet.rowCount;
  const dataRowCount = Math.max(0, lastRowNumber - headerRowNumber);
  if (dataRowCount > MAX_ROWS) {
    throw new Error(`XLSX has ${dataRowCount} data rows — the import limit is ${MAX_ROWS} rows`);
  }

  const rows: ParsedXlsxRow[] = [];
  let skippedInvalid = 0;

  for (let rowNum = headerRowNumber + 1; rowNum <= lastRowNumber; rowNum++) {
    const row = worksheet.getRow(rowNum);
    const values = row.values as unknown[]; // 1-indexed, values[0] is undefined

    const getCell = (idx: number): unknown => (idx === -1 ? undefined : values[idx + 1]);

    const codeRaw = getCell(codeIdx);
    const nameRaw = getCell(nameIdx);
    const durationRaw = getCell(durationIdx);
    const predRaw = getCell(predIdx);
    const wbsRaw = getCell(wbsIdx);

    const code = cellToString(codeRaw).trim();
    const name = cellToString(nameRaw).trim();
    const durationText = cellToString(durationRaw).trim();
    const predText = cellToString(predRaw).trim();
    const wbs = cellToString(wbsRaw).trim();

    if (!code && !name && !durationText && !predText && !wbs) {
      continue; // blank row, not counted
    }

    if (!code || !name) {
      skippedInvalid++;
      continue;
    }

    const duration = cellToNumber(durationRaw);

    const parsed = parsePredecessorText(code, predText);
    const deps: PredecessorRef[] = [];
    const invalidTokens: string[] = [...parsed.invalidTokens];
    for (const dep of parsed.deps) {
      if (dep.predecessorCode === code) {
        invalidTokens.push(formatPredecessorText(dep.successorCode, [dep]));
      } else {
        deps.push(dep);
      }
    }

    rows.push({ code, name, duration, wbs, deps, invalidTokens });
  }

  return { rows, skippedInvalid };
}

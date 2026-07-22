import ExcelJS from "exceljs";
import {
  formatPredecessorText,
  isRoundTrippableCode,
  type PredecessorRef
} from "@schedulepro/domain";

export interface XlsxExportActivity {
  code: string;
  name: string;
  duration: number;
  wbs: string;
}

export const XLSX_SHEET_NAME = "Activities";
export const XLSX_CONTENT_TYPE =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export interface XlsxExportResult {
  buffer: Buffer;
  /**
   * Links omitted because the predecessor's code can't be expressed as a
   * token (see isRoundTrippableCode). Reported to the user rather than
   * dropped silently — the alternative, emitting the token anyway, can
   * re-import as a link to a *different* activity.
   */
  omittedLinks: number;
}

export async function buildActivitiesXlsx(
  activities: ReadonlyArray<XlsxExportActivity>,
  dependencies: ReadonlyArray<PredecessorRef>
): Promise<XlsxExportResult> {
  const workbook = new ExcelJS.Workbook();
  const ws = workbook.addWorksheet(XLSX_SHEET_NAME);
  ws.columns = [
    { header: "Code", key: "code", width: 16 },
    { header: "Name", key: "name", width: 42 },
    { header: "Duration", key: "duration", width: 10 },
    { header: "Predecessors", key: "predecessors", width: 32 },
    { header: "WBS", key: "wbs", width: 14 },
  ];
  ws.getRow(1).font = { bold: true };

  // Pre-group by successor: formatPredecessorText filters by successor
  // itself, but calling it against the full list is O(n·m).
  const bySuccessor = new Map<string, PredecessorRef[]>();
  let omittedLinks = 0;
  for (const d of dependencies) {
    // Refuse to emit a token the importer would misread. "X+1" would come
    // back as predecessor "X" with lag +1 — a link to a different activity
    // — so dropping it loudly beats writing a lie.
    if (!isRoundTrippableCode(d.predecessorCode)) {
      omittedLinks++;
      continue;
    }
    const list = bySuccessor.get(d.successorCode);
    if (list) list.push(d); else bySuccessor.set(d.successorCode, [d]);
  }
  for (const a of activities) {
    ws.addRow({
      code: a.code, name: a.name, duration: a.duration,
      predecessors: formatPredecessorText(a.code, bySuccessor.get(a.code) ?? []),
      wbs: a.wbs,
    });
  }
  const out = await workbook.xlsx.writeBuffer();
  return { buffer: Buffer.from(new Uint8Array(out as ArrayBuffer)), omittedLinks };
}

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import ExcelJS from "exceljs";
import { cellToString, cellToNumber, parseXlsxActivities } from "../xlsx";

async function bufferFromRows(
  rows: unknown[][],
  options?: { sheetName?: string }
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(options?.sheetName ?? "activities");
  for (const row of rows) {
    sheet.addRow(row);
  }
  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

describe("cellToString", () => {
  it("returns empty string for null and undefined", () => {
    assert.equal(cellToString(null), "");
    assert.equal(cellToString(undefined), "");
  });

  it("passes strings through unchanged", () => {
    assert.equal(cellToString("Dig trench"), "Dig trench");
  });

  it("stringifies numbers", () => {
    assert.equal(cellToString(5), "5");
    assert.equal(cellToString(5.5), "5.5");
  });

  it("stringifies booleans as TRUE/FALSE", () => {
    assert.equal(cellToString(true), "TRUE");
    assert.equal(cellToString(false), "FALSE");
  });

  it("formats dates as YYYY-MM-DD", () => {
    assert.equal(cellToString(new Date("2024-03-15T00:00:00.000Z")), "2024-03-15");
  });

  it("joins richText runs", () => {
    assert.equal(
      cellToString({ richText: [{ text: "Excavate " }, { text: "trench" }] }),
      "Excavate trench"
    );
  });

  it("unwraps hyperlink text", () => {
    assert.equal(cellToString({ text: "A100", hyperlink: "http://x" }), "A100");
  });

  it("unwraps formula result", () => {
    assert.equal(cellToString({ formula: "A1&B1", result: "A100" }), "A100");
  });

  it("unwraps shared formula result recursively", () => {
    assert.equal(cellToString({ sharedFormula: "A1", result: 5 }), "5");
  });

  it("returns empty string for cell errors", () => {
    assert.equal(cellToString({ error: "#N/A" }), "");
  });
});

describe("cellToNumber", () => {
  it("truncates finite numbers", () => {
    assert.equal(cellToNumber(5.5), 5);
    assert.equal(cellToNumber(5), 5);
  });

  it("returns 0 for non-finite numbers", () => {
    assert.equal(cellToNumber(Number.NaN), 0);
    assert.equal(cellToNumber(Number.POSITIVE_INFINITY), 0);
  });

  it("parses numeric strings with parseInt semantics", () => {
    assert.equal(cellToNumber("5"), 5);
    assert.equal(cellToNumber("5.9"), 5);
  });

  it("returns 0 for non-numeric strings", () => {
    assert.equal(cellToNumber("xyz"), 0);
  });

  it("returns 0 for null, undefined, and empty string", () => {
    assert.equal(cellToNumber(null), 0);
    assert.equal(cellToNumber(undefined), 0);
    assert.equal(cellToNumber(""), 0);
  });

  it("unwraps a formula result before parsing", () => {
    assert.equal(cellToNumber({ formula: "A1+1", result: 7 }), 7);
  });
});

describe("parseXlsxActivities", () => {
  it("parses a happy-path workbook with code, name, duration, predecessors, wbs", async () => {
    const buffer = await bufferFromRows([
      ["code", "name", "duration", "predecessors", "wbs"],
      ["A1", "Dig", 5, "", "1.1"],
      ["A2", "Fill", 3, "A1+2", "1.2"],
    ]);
    const result = await parseXlsxActivities(buffer);
    assert.equal(result.skippedInvalid, 0);
    assert.equal(result.rows.length, 2);
    assert.deepEqual(result.rows[0], {
      code: "A1",
      name: "Dig",
      duration: 5,
      wbs: "1.1",
      deps: [],
      invalidTokens: [],
    });
    assert.deepEqual(result.rows[1], {
      code: "A2",
      name: "Fill",
      duration: 3,
      wbs: "1.2",
      deps: [{ predecessorCode: "A1", successorCode: "A2", type: "fs", lagDays: 2 }],
      invalidTokens: [],
    });
  });

  it("recognizes header aliases: Activity ID / Description / Dur", async () => {
    const buffer = await bufferFromRows([
      ["Activity ID", "Description", "Dur"],
      ["A1", "Dig", 5],
    ]);
    const result = await parseXlsxActivities(buffer);
    assert.deepEqual(result.rows[0], {
      code: "A1",
      name: "Dig",
      duration: 5,
      wbs: "",
      deps: [],
      invalidTokens: [],
    });
  });

  it("finds the header row on row 3 with junk rows above it", async () => {
    const buffer = await bufferFromRows([
      ["Project export"],
      ["Generated 2024-01-01"],
      ["code", "name", "duration"],
      ["A1", "Dig", 5],
    ]);
    const result = await parseXlsxActivities(buffer);
    assert.deepEqual(result.rows, [
      { code: "A1", name: "Dig", duration: 5, wbs: "", deps: [], invalidTokens: [] },
    ]);
    assert.equal(result.skippedInvalid, 0);
  });

  it("throws exact message when no header with code+name is found in first 10 rows", async () => {
    const buffer = await bufferFromRows([
      ["name", "duration"],
      ["Dig", 5],
    ]);
    await assert.rejects(
      () => parseXlsxActivities(buffer),
      (err: Error) =>
        err.message ===
        "XLSX must have a header row with at minimum 'code' and 'name' columns (within the first 10 rows)"
    );
  });

  it("throws exact load-error message for a buffer that is not a valid workbook", async () => {
    const buffer = Buffer.from("this is not an excel file at all");
    await assert.rejects(
      () => parseXlsxActivities(buffer),
      (err: Error) =>
        err.message ===
        "Could not read the .xlsx file — it does not appear to be a valid Excel workbook"
    );
  });

  it("skips fully blank rows without counting them", async () => {
    const buffer = await bufferFromRows([
      ["code", "name", "duration"],
      ["A1", "Dig", 5],
      [null, null, null],
      ["A2", "Fill", 3],
    ]);
    const result = await parseXlsxActivities(buffer);
    assert.equal(result.rows.length, 2);
    assert.equal(result.skippedInvalid, 0);
  });

  it("counts rows missing code or name as skippedInvalid", async () => {
    const buffer = await bufferFromRows([
      ["code", "name", "duration"],
      ["A1", "Dig", 5],
      ["", "Fill", 3],
      ["A3", "", 2],
      ["A4", "Haul", 1],
    ]);
    const result = await parseXlsxActivities(buffer);
    assert.equal(result.rows.length, 2);
    assert.equal(result.skippedInvalid, 2);
    assert.deepEqual(
      result.rows.map((r) => r.code),
      ["A1", "A4"]
    );
  });

  it("accepts a forward reference to a code defined later in the sheet", async () => {
    const buffer = await bufferFromRows([
      ["code", "name", "duration", "predecessors"],
      ["A1", "Dig", 5, "A2"],
      ["A2", "Fill", 3, ""],
    ]);
    const result = await parseXlsxActivities(buffer);
    assert.deepEqual(result.rows[0].deps, [
      { predecessorCode: "A2", successorCode: "A1", type: "fs", lagDays: 0 },
    ]);
    assert.deepEqual(result.rows[0].invalidTokens, []);
  });

  it("moves a self-reference out of deps and into invalidTokens", async () => {
    const buffer = await bufferFromRows([
      ["code", "name", "duration", "predecessors"],
      ["A1", "Dig", 5, "A1"],
    ]);
    const result = await parseXlsxActivities(buffer);
    assert.deepEqual(result.rows[0].deps, []);
    assert.deepEqual(result.rows[0].invalidTokens, ["A1"]);
  });

  it("marks a bad type suffix like (XY) as an invalid token", async () => {
    const buffer = await bufferFromRows([
      ["code", "name", "duration", "predecessors"],
      ["A1", "Dig", 5, ""],
      ["A2", "Fill", 3, "A1(XY)"],
    ]);
    const result = await parseXlsxActivities(buffer);
    assert.deepEqual(result.rows[1].deps, []);
    assert.deepEqual(result.rows[1].invalidTokens, ["A1(XY)"]);
  });

  it("throws when data rows exceed the 50000 row cap", async () => {
    const rows: unknown[][] = [["code", "name", "duration"]];
    for (let i = 0; i < 50_001; i++) {
      rows.push([`A${i}`, `Activity ${i}`, 1]);
    }
    const buffer = await bufferFromRows(rows);
    await assert.rejects(
      () => parseXlsxActivities(buffer),
      (err: Error) =>
        err.message === "XLSX has 50001 data rows — the import limit is 50000 rows"
    );
  });
});

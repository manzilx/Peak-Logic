import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { splitCsvLine, parseCsvActivities } from "../csv";

describe("splitCsvLine", () => {
  it("splits plain unquoted line identical to .split(',')", () => {
    const result = splitCsvLine("a,b,c");
    assert.deepEqual(result, ["a", "b", "c"]);
  });

  it("handles quoted field containing a comma", () => {
    const result = splitCsvLine('A100,"Excavate, backfill",5');
    assert.deepEqual(result, ["A100", "Excavate, backfill", "5"]);
  });

  it("unescapes double-quote inside a quoted field", () => {
    const result = splitCsvLine('A1,"He said ""hi""",2');
    assert.deepEqual(result, ["A1", 'He said "hi"', "2"]);
  });

  it("preserves trailing empty column", () => {
    const result = splitCsvLine("a,b,");
    assert.deepEqual(result, ["a", "b", ""]);
  });

  it("returns single empty string for empty input", () => {
    const result = splitCsvLine("");
    assert.deepEqual(result, [""]);
  });
});

describe("parseCsvActivities", () => {
  it("throws correct message when fewer than 2 non-blank lines", () => {
    assert.throws(
      () => parseCsvActivities("code,name,duration"),
      (err: Error) =>
        err.message === "CSV file must have a header row and at least one data row"
    );
  });

  it("throws correct message when header lacks 'code' column", () => {
    assert.throws(
      () => parseCsvActivities("name,duration\nActivity 1,5"),
      (err: Error) =>
        err.message === "CSV must have at minimum 'code' and 'name' columns"
    );
  });

  it("throws correct message when header lacks 'name' column", () => {
    assert.throws(
      () => parseCsvActivities("code,duration\nA1,5"),
      (err: Error) =>
        err.message === "CSV must have at minimum 'code' and 'name' columns"
    );
  });

  it("parses valid CSV with code, name, and duration", () => {
    const result = parseCsvActivities(
      "code,name,duration\nA1,Dig,5\nA2,Fill,3"
    );
    assert.deepEqual(result, {
      rows: [
        { code: "A1", name: "Dig", duration: 5 },
        { code: "A2", name: "Fill", duration: 3 },
      ],
      skippedInvalid: 0,
    });
  });

  it("trims cells and handles CRLF line endings correctly", () => {
    const result = parseCsvActivities("code,name,duration\r\nA1,Dig,5\r\n");
    assert.deepEqual(result, {
      rows: [{ code: "A1", name: "Dig", duration: 5 }],
      skippedInvalid: 0,
    });
  });

  it("defaults duration to 0 when non-numeric", () => {
    const result = parseCsvActivities("code,name,duration\nA1,Dig,xyz");
    assert.deepEqual(result, {
      rows: [{ code: "A1", name: "Dig", duration: 0 }],
      skippedInvalid: 0,
    });
  });

  it("defaults duration to 0 when absent", () => {
    const result = parseCsvActivities("code,name\nA1,Dig");
    assert.deepEqual(result, {
      rows: [{ code: "A1", name: "Dig", duration: 0 }],
      skippedInvalid: 0,
    });
  });

  it("skips rows with blank code and counts them", () => {
    const result = parseCsvActivities(
      "code,name,duration\nA1,Dig,5\n,Fill,3\nA3,Compact,2"
    );
    assert.deepEqual(result, {
      rows: [
        { code: "A1", name: "Dig", duration: 5 },
        { code: "A3", name: "Compact", duration: 2 },
      ],
      skippedInvalid: 1,
    });
  });

  it("skips rows with blank name and counts them", () => {
    const result = parseCsvActivities(
      "code,name,duration\nA1,Dig,5\nA2,,3\nA3,Compact,2"
    );
    assert.deepEqual(result, {
      rows: [
        { code: "A1", name: "Dig", duration: 5 },
        { code: "A3", name: "Compact", duration: 2 },
      ],
      skippedInvalid: 1,
    });
  });

  it("skips multiple invalid rows and counts all of them", () => {
    const result = parseCsvActivities(
      "code,name,duration\nA1,Dig,5\n,Fill,3\n,Compact,\nA4,Haul,2"
    );
    assert.deepEqual(result, {
      rows: [
        { code: "A1", name: "Dig", duration: 5 },
        { code: "A4", name: "Haul", duration: 2 },
      ],
      skippedInvalid: 2,
    });
  });

  it("handles header column order independence", () => {
    const result = parseCsvActivities("name,code,duration\nDig,A1,5\nFill,A2,3");
    assert.deepEqual(result, {
      rows: [
        { code: "A1", name: "Dig", duration: 5 },
        { code: "A2", name: "Fill", duration: 3 },
      ],
      skippedInvalid: 0,
    });
  });

  it("handles case-insensitive header columns", () => {
    const result = parseCsvActivities("CODE,NAME,DURATION\nA1,Dig,5");
    assert.deepEqual(result, {
      rows: [{ code: "A1", name: "Dig", duration: 5 }],
      skippedInvalid: 0,
    });
  });

  it("handles quoted fields in data rows", () => {
    const result = parseCsvActivities(
      'code,name,duration\nA1,"Excavate, backfill",5'
    );
    assert.deepEqual(result, {
      rows: [{ code: "A1", name: "Excavate, backfill", duration: 5 }],
      skippedInvalid: 0,
    });
  });

  it("ignores blank lines between data rows", () => {
    const result = parseCsvActivities(
      "code,name,duration\nA1,Dig,5\n\nA2,Fill,3"
    );
    assert.deepEqual(result, {
      rows: [
        { code: "A1", name: "Dig", duration: 5 },
        { code: "A2", name: "Fill", duration: 3 },
      ],
      skippedInvalid: 0,
    });
  });
});

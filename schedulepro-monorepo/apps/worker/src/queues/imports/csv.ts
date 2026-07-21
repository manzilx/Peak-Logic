/**
 * Split one CSV line on commas, honouring double-quoted fields so
 * values like `"Excavate, backfill"` survive (Excel quotes any field
 * containing a comma when exporting CSV). `""` inside a quoted field
 * unescapes to `"`. For lines without quotes this is byte-identical
 * to a plain split(","). Embedded newlines inside quoted fields are
 * deliberately not supported.
 */
export function splitCsvLine(line: string): string[] {
  const cols: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"' && current === "") {
      inQuotes = true;
    } else if (ch === ",") {
      cols.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  cols.push(current);
  return cols;
}

export interface ParsedCsvActivities {
  rows: Array<{ code: string; name: string; duration: number }>;
  skippedInvalid: number; // data rows missing code or name after trim
}

export function parseCsvActivities(text: string): ParsedCsvActivities {
  const lines = text.split("\n").filter((l) => l.trim().length > 0);

  if (lines.length < 2) {
    throw new Error("CSV file must have a header row and at least one data row");
  }

  const header = splitCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const codeIdx = header.indexOf("code");
  const nameIdx = header.indexOf("name");
  const durationIdx = header.indexOf("duration");

  if (codeIdx === -1 || nameIdx === -1) {
    throw new Error(
      "CSV must have at minimum 'code' and 'name' columns"
    );
  }

  const dataRows = lines.slice(1);
  const rows: Array<{ code: string; name: string; duration: number }> = [];
  let skippedInvalid = 0;

  for (const row of dataRows) {
    const cols = splitCsvLine(row).map((c) => c.trim());
    const code = cols[codeIdx] ?? "";
    const name = cols[nameIdx] ?? "";

    if (!code || !name) {
      skippedInvalid++;
      continue;
    }

    rows.push({
      code,
      name,
      duration: durationIdx !== -1 ? parseInt(cols[durationIdx], 10) || 0 : 0
    });
  }

  return { rows, skippedInvalid };
}

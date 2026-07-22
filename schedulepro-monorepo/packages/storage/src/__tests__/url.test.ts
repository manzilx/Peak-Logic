import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import {
  makeStorageUrl,
  parseStorageUrl,
  isStorageUrl,
  sanitizeFileName,
  buildImportObjectKey,
  buildExportObjectKey
} from "../url";

describe("makeStorageUrl and parseStorageUrl", () => {
  it("makeStorageUrl creates correct s3:// URL", () => {
    const url = makeStorageUrl("b", "imports/p/u/f.csv");
    assert.strictEqual(url, "s3://b/imports/p/u/f.csv");
  });

  it("parseStorageUrl round-trips with key slashes intact", () => {
    const url = "s3://my-bucket/imports/project1/upload1/file.csv";
    const parsed = parseStorageUrl(url);
    assert.deepEqual(parsed, {
      bucket: "my-bucket",
      key: "imports/project1/upload1/file.csv"
    });
  });

  it("makeStorageUrl and parseStorageUrl round-trip correctly", () => {
    const original = { bucket: "test-bucket", key: "path/to/object.txt" };
    const url = makeStorageUrl(original.bucket, original.key);
    const parsed = parseStorageUrl(url);
    assert.deepEqual(parsed, original);
  });
});

describe("parseStorageUrl with invalid inputs", () => {
  it("returns null for data URI", () => {
    const result = parseStorageUrl("data:text/csv;base64,x");
    assert.strictEqual(result, null);
  });

  it("returns null for file:// URL", () => {
    const result = parseStorageUrl("file:///tmp/x");
    assert.strictEqual(result, null);
  });

  it("returns null for https:// URL", () => {
    const result = parseStorageUrl("https://x/y");
    assert.strictEqual(result, null);
  });

  it("returns null for empty string", () => {
    const result = parseStorageUrl("");
    assert.strictEqual(result, null);
  });

  it("returns null for s3:// with no bucket", () => {
    const result = parseStorageUrl("s3://");
    assert.strictEqual(result, null);
  });

  it("returns null for s3:// with bucket but no key", () => {
    const result = parseStorageUrl("s3://bucket");
    assert.strictEqual(result, null);
  });

  it("returns null for s3://bucket/ with no key after slash", () => {
    const result = parseStorageUrl("s3://bucket/");
    assert.strictEqual(result, null);
  });
});

describe("isStorageUrl", () => {
  it("returns true for s3:// prefix", () => {
    assert.strictEqual(isStorageUrl("s3://bucket/key"), true);
  });

  it("returns false for other schemes", () => {
    assert.strictEqual(isStorageUrl("https://bucket/key"), false);
    assert.strictEqual(isStorageUrl("file:///tmp/x"), false);
    assert.strictEqual(isStorageUrl("data:text/csv;base64,x"), false);
  });

  it("returns false for strings without s3:// prefix", () => {
    assert.strictEqual(isStorageUrl("bucket/key"), false);
  });
});

describe("sanitizeFileName", () => {
  it("strips path traversal components", () => {
    const result = sanitizeFileName("../../etc/passwd");
    assert.strictEqual(result, "passwd");
  });

  it("converts non-alphanumeric characters to underscores", () => {
    const result = sanitizeFileName("my schedule (v2).xer");
    assert.match(result, /^[A-Za-z0-9._-]+$/);
    assert.strictEqual(result, "my_schedule_v2_.xer");
  });

  it("replaces leading dots with empty string", () => {
    const result = sanitizeFileName("....");
    assert.strictEqual(result, "file");
  });

  it("returns 'file' for empty string", () => {
    const result = sanitizeFileName("");
    assert.strictEqual(result, "file");
  });

  it("truncates to 100 characters", () => {
    const longName = "a".repeat(300) + ".txt";
    const result = sanitizeFileName(longName);
    assert.strictEqual(result.length, 100);
  });

  it("leaves plain filenames unchanged", () => {
    const result = sanitizeFileName("plan.csv");
    assert.strictEqual(result, "plan.csv");
  });

  it("handles backslash path separator", () => {
    const result = sanitizeFileName("..\\..\\etc\\passwd");
    assert.strictEqual(result, "passwd");
  });
});

describe("buildImportObjectKey", () => {
  it("builds correct import object key with sanitized filename", () => {
    const result = buildImportObjectKey("p1", "u1", "a b.csv");
    assert.strictEqual(result, "imports/p1/u1/a_b.csv");
  });

  it("handles complex filenames", () => {
    const result = buildImportObjectKey("project1", "upload1", "my schedule (v2).xls");
    assert.match(result, /^imports\/project1\/upload1\/my_schedule_v2_\.xls$/);
  });
});

describe("buildExportObjectKey", () => {
  it("builds correct export object key with sanitized filename", () => {
    const result = buildExportObjectKey("p1", "e1", "x.json");
    assert.strictEqual(result, "exports/p1/e1/x.json");
  });

  it("handles filenames with spaces", () => {
    const result = buildExportObjectKey("project1", "export1", "my data.json");
    assert.strictEqual(result, "exports/project1/export1/my_data.json");
  });
});

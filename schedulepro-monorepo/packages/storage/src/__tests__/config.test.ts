import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { resolveStorageConfig } from "../config";

describe("resolveStorageConfig", () => {
  it("returns unconfigured for empty env object", () => {
    const result = resolveStorageConfig({});
    assert.deepEqual(result, { status: "unconfigured" });
  });

  it("returns unconfigured when all four vars are empty or whitespace", () => {
    const result = resolveStorageConfig({
      S3_ENDPOINT: "",
      S3_BUCKET: "  ",
      S3_ACCESS_KEY_ID: "",
      S3_SECRET_ACCESS_KEY: "   "
    });
    assert.deepEqual(result, { status: "unconfigured" });
  });

  it("returns partial with missing vars when only S3_BUCKET is set", () => {
    const result = resolveStorageConfig({
      S3_BUCKET: "my-bucket"
    });
    assert.deepEqual(result, {
      status: "partial",
      missing: ["S3_ENDPOINT", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"]
    });
  });

  it("returns partial with exact missing name when three of four are set", () => {
    const result = resolveStorageConfig({
      S3_ENDPOINT: "https://s3.example.com",
      S3_BUCKET: "my-bucket",
      S3_ACCESS_KEY_ID: "key123"
    });
    assert.deepEqual(result, {
      status: "partial",
      missing: ["S3_SECRET_ACCESS_KEY"]
    });
  });

  it("returns configured when all four are set with auto region and forcePathStyle true by default", () => {
    const result = resolveStorageConfig({
      S3_ENDPOINT: "https://s3.example.com",
      S3_BUCKET: "my-bucket",
      S3_ACCESS_KEY_ID: "key123",
      S3_SECRET_ACCESS_KEY: "secret456"
    });
    assert.deepEqual(result, {
      status: "configured",
      config: {
        endpoint: "https://s3.example.com",
        bucket: "my-bucket",
        accessKeyId: "key123",
        secretAccessKey: "secret456",
        region: "auto",
        forcePathStyle: true
      }
    });
  });

  it("respects S3_REGION and S3_FORCE_PATH_STYLE settings", () => {
    const result = resolveStorageConfig({
      S3_ENDPOINT: "https://s3.example.com",
      S3_BUCKET: "my-bucket",
      S3_ACCESS_KEY_ID: "key123",
      S3_SECRET_ACCESS_KEY: "secret456",
      S3_REGION: "us-east-1",
      S3_FORCE_PATH_STYLE: "false"
    });
    assert.deepEqual(result, {
      status: "configured",
      config: {
        endpoint: "https://s3.example.com",
        bucket: "my-bucket",
        accessKeyId: "key123",
        secretAccessKey: "secret456",
        region: "us-east-1",
        forcePathStyle: false
      }
    });
  });

  it("handles case-insensitive S3_FORCE_PATH_STYLE (FALSE)", () => {
    const result = resolveStorageConfig({
      S3_ENDPOINT: "https://s3.example.com",
      S3_BUCKET: "my-bucket",
      S3_ACCESS_KEY_ID: "key123",
      S3_SECRET_ACCESS_KEY: "secret456",
      S3_FORCE_PATH_STYLE: "FALSE"
    });
    assert.strictEqual(result.status, "configured");
    if (result.status === "configured") {
      assert.strictEqual(result.config.forcePathStyle, false);
    }
  });

  it("keeps forcePathStyle true for S3_FORCE_PATH_STYLE=0 (not literal false)", () => {
    const result = resolveStorageConfig({
      S3_ENDPOINT: "https://s3.example.com",
      S3_BUCKET: "my-bucket",
      S3_ACCESS_KEY_ID: "key123",
      S3_SECRET_ACCESS_KEY: "secret456",
      S3_FORCE_PATH_STYLE: "0"
    });
    assert.strictEqual(result.status, "configured");
    if (result.status === "configured") {
      assert.strictEqual(result.config.forcePathStyle, true);
    }
  });

  it("keeps forcePathStyle true for S3_FORCE_PATH_STYLE=no (not literal false)", () => {
    const result = resolveStorageConfig({
      S3_ENDPOINT: "https://s3.example.com",
      S3_BUCKET: "my-bucket",
      S3_ACCESS_KEY_ID: "key123",
      S3_SECRET_ACCESS_KEY: "secret456",
      S3_FORCE_PATH_STYLE: "no"
    });
    assert.strictEqual(result.status, "configured");
    if (result.status === "configured") {
      assert.strictEqual(result.config.forcePathStyle, true);
    }
  });

  it("trims whitespace from config values", () => {
    const result = resolveStorageConfig({
      S3_ENDPOINT: " https://s3.example.com ",
      S3_BUCKET: " my-bucket ",
      S3_ACCESS_KEY_ID: " key123 ",
      S3_SECRET_ACCESS_KEY: " secret456 "
    });
    assert.strictEqual(result.status, "configured");
    if (result.status === "configured") {
      assert.strictEqual(result.config.endpoint, "https://s3.example.com");
      assert.strictEqual(result.config.bucket, "my-bucket");
      assert.strictEqual(result.config.accessKeyId, "key123");
      assert.strictEqual(result.config.secretAccessKey, "secret456");
    }
  });
});

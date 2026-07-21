import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { createStorageClient } from "../client";
import type { StorageConfig } from "../config";

/**
 * Regression tests for the cross-bucket guard.
 *
 * Stored URLs carry their own bucket (so renaming the configured bucket
 * can't orphan old rows), which means a URL arriving from an untrusted
 * source could otherwise aim the service's credentials at another
 * tenant's — or another account's — objects. A caller-supplied
 * `s3://other-bucket/...` once reached `deleteObject` and destroyed a
 * foreign object; these tests pin that shut.
 *
 * No network: every case must be rejected before any request is issued,
 * which is exactly why these can run in CI with no credentials.
 */
const config: StorageConfig = {
  endpoint: "http://localhost:9000",
  bucket: "ours",
  accessKeyId: "test",
  secretAccessKey: "test",
  region: "us-east-1",
  forcePathStyle: true
};

const client = createStorageClient(config);

describe("cross-bucket guard", () => {
  const foreign = "s3://theirs/imports/victim-project/uuid/schedule.xer";

  it("getObject refuses a foreign bucket", async () => {
    await assert.rejects(
      () => client.getObject(foreign),
      /Refusing to operate on bucket "theirs"/
    );
  });

  it("deleteObject refuses a foreign bucket", async () => {
    await assert.rejects(
      () => client.deleteObject(foreign),
      /Refusing to operate on bucket "theirs"/
    );
  });

  it("presignGetUrl refuses a foreign bucket", async () => {
    await assert.rejects(
      () => client.presignGetUrl(foreign),
      /Refusing to operate on bucket "theirs"/
    );
  });

  it("names both buckets so the failure is diagnosable", async () => {
    await assert.rejects(() => client.deleteObject(foreign), (error: Error) => {
      assert.match(error.message, /theirs/);
      assert.match(error.message, /ours/);
      return true;
    });
  });
});

describe("non-storage URLs are rejected before any request", () => {
  for (const url of [
    "data:text/csv;base64,QQ==",
    "file:///etc/passwd",
    "https://example.com/x.xer",
    "",
    "s3://",
    "s3://ours"
  ]) {
    it(`rejects ${JSON.stringify(url.slice(0, 32))}`, async () => {
      await assert.rejects(() => client.getObject(url), /Not a storage URL/);
    });
  }
});

describe("the configured bucket is still allowed through the guard", () => {
  it("accepts our own bucket (fails later, on the network, not on the guard)", async () => {
    // Nothing is listening, so this must fail — but NOT with the guard's
    // message. That distinguishes "allowed past the check" from "blocked".
    await assert.rejects(
      () => client.getObject("s3://ours/imports/p/u/f.csv"),
      (error: Error) => {
        assert.doesNotMatch(error.message, /Refusing to operate on bucket/);
        return true;
      }
    );
  });
});

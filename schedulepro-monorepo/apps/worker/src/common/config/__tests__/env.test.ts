import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { checkEnv, validateEnv, REQUIRED_ENV } from "../env";

/** A fake log that records calls instead of touching console/process.env. */
function fakeLog() {
  const calls: string[] = [];
  return { warn: (msg: string) => calls.push(msg), calls };
}

const COMPLETE_ENV = {
  DATABASE_URL: "postgresql://user:pass@host:5432/db",
  REDIS_URL: "redis://host:6379",
  SCHEDULER_ENGINE_URL: "http://host:8000"
};

describe("checkEnv", () => {
  it("reports all required vars missing when env is empty", () => {
    const result = checkEnv({});
    assert.deepEqual(result.missing, [...REQUIRED_ENV]);
    assert.equal(result.isProduction, false);
  });

  it("reports nothing missing when every required var is set", () => {
    const result = checkEnv(COMPLETE_ENV);
    assert.deepEqual(result.missing, []);
  });

  it("treats a whitespace-only value as missing", () => {
    const result = checkEnv({ ...COMPLETE_ENV, REDIS_URL: "   " });
    assert.deepEqual(result.missing, ["REDIS_URL"]);
  });

  it("treats an empty string as missing", () => {
    const result = checkEnv({ ...COMPLETE_ENV, DATABASE_URL: "" });
    assert.deepEqual(result.missing, ["DATABASE_URL"]);
  });

  it("derives isProduction from NODE_ENV", () => {
    assert.equal(checkEnv({ NODE_ENV: "production" }).isProduction, true);
    assert.equal(checkEnv({ NODE_ENV: "development" }).isProduction, false);
    assert.equal(checkEnv({}).isProduction, false);
  });
});

describe("validateEnv", () => {
  it("throws in production when vars are missing, naming all of them", () => {
    const log = fakeLog();
    assert.throws(
      () => validateEnv({ NODE_ENV: "production" }, log),
      (err: Error) =>
        err.message.includes("DATABASE_URL") &&
        err.message.includes("REDIS_URL") &&
        err.message.includes("SCHEDULER_ENGINE_URL") &&
        err.message.includes("Railway service variables")
    );
    assert.equal(log.calls.length, 0, "should not warn when it throws");
  });

  it("returns {missing: []} without throwing in production when all vars are set", () => {
    const log = fakeLog();
    const result = validateEnv({ NODE_ENV: "production", ...COMPLETE_ENV }, log);
    assert.deepEqual(result.missing, []);
    assert.equal(log.calls.length, 0);
  });

  it("warns once and does not throw outside production when vars are missing", () => {
    const log = fakeLog();
    const result = validateEnv({ NODE_ENV: "development" }, log);
    assert.deepEqual(result.missing, [...REQUIRED_ENV]);
    assert.equal(log.calls.length, 1);
    assert.match(log.calls[0], /DATABASE_URL/);
    assert.match(log.calls[0], /REDIS_URL/);
    assert.match(log.calls[0], /SCHEDULER_ENGINE_URL/);
    assert.match(log.calls[0], /localhost/);
  });

  it("treats a whitespace-only value as missing outside production too", () => {
    const log = fakeLog();
    const result = validateEnv({ ...COMPLETE_ENV, SCHEDULER_ENGINE_URL: "  " }, log);
    assert.deepEqual(result.missing, ["SCHEDULER_ENGINE_URL"]);
    assert.equal(log.calls.length, 1);
  });

  it("does not warn when nothing is missing outside production", () => {
    const log = fakeLog();
    const result = validateEnv(COMPLETE_ENV, log);
    assert.deepEqual(result.missing, []);
    assert.equal(log.calls.length, 0);
  });
});

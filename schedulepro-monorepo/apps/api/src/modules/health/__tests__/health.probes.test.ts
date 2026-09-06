/**
 * Tests for the dependency probes — no real Redis, Postgres, or network.
 * Every case uses fakes and asserts the two invariants that matter: a probe
 * never rejects (it resolves to `down` instead), and it never leaves a timer
 * dangling (a leaked timer would keep `node --test` alive).
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { databaseHealth } from "@schedulepro/db";

import {
  probeEngine,
  probeRedis,
  resolveHealthStatus,
  withTimeout
} from "../health.probes";

/** A promise that never settles — used to force a timeout without a leaked timer of its own. */
function never<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

describe("withTimeout", () => {
  it("resolves with the value when the promise wins the race", async () => {
    const value = await withTimeout(Promise.resolve(42), 1000, "fast");
    assert.equal(value, 42);
  });

  it("rejects when the timer wins the race", async () => {
    await assert.rejects(
      () => withTimeout(never<number>(), 10, "slow"),
      /slow timed out after 10ms/
    );
  });

  it("clears the timer on resolve (a huge timeout must not keep the process alive)", async () => {
    // If clearTimeout were missing, this 60s timer would keep `node --test`
    // running for a full minute after the assertion passes.
    const value = await withTimeout(Promise.resolve("done"), 60_000, "leak-check");
    assert.equal(value, "done");
  });
});

describe("probeRedis", () => {
  it("returns down for a non-ready client WITHOUT calling ping", async () => {
    let pinged = false;
    const result = await probeRedis({
      status: "end",
      ping: async () => {
        pinged = true;
        return "PONG";
      }
    });

    assert.equal(result.status, "down");
    assert.equal(pinged, false);
    assert.match(result.error ?? "", /status: end/);
  });

  it("returns down when ping never resolves within the timeout", async () => {
    const result = await probeRedis({ status: "ready", ping: () => never<string>() }, 20);
    assert.equal(result.status, "down");
  });

  it("returns ok with a latencyMs when ping replies PONG", async () => {
    const result = await probeRedis({ status: "ready", ping: async () => "PONG" });
    assert.equal(result.status, "ok");
    assert.equal(typeof result.latencyMs, "number");
  });
});

describe("probeEngine", () => {
  const fakeFetch = (impl: () => Promise<{ ok: boolean; status: number }>) =>
    impl as unknown as typeof fetch;

  it("returns ok from a 2xx response", async () => {
    const result = await probeEngine(
      "http://engine",
      2000,
      fakeFetch(async () => ({ ok: true, status: 200 }))
    );
    assert.equal(result.status, "ok");
    assert.equal(typeof result.latencyMs, "number");
  });

  it("returns down from a 503 response", async () => {
    const result = await probeEngine(
      "http://engine",
      2000,
      fakeFetch(async () => ({ ok: false, status: 503 }))
    );
    assert.equal(result.status, "down");
    assert.match(result.error ?? "", /503/);
  });

  it("returns down when fetch throws", async () => {
    const throwingFetch = (() => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;

    const result = await probeEngine("http://engine", 2000, throwingFetch);
    assert.equal(result.status, "down");
  });

  it("returns down when fetch hangs past the timeout", async () => {
    // probeEngine drives the deadline through fetchWithTimeout's
    // AbortSignal.timeout, so the fake must honor init.signal or it would
    // hang forever (the signal's timer is unref'd). A ref'd keep-alive holds
    // the loop open until abort, then rejects with the signal's reason.
    const hangingFetch = ((_input: unknown, reqInit?: { signal?: AbortSignal }) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = reqInit?.signal;
        const keepAlive = setTimeout(() => {}, 10_000);
        signal?.addEventListener("abort", () => {
          clearTimeout(keepAlive);
          reject(signal.reason);
        });
      })) as unknown as typeof fetch;

    const result = await probeEngine("http://engine", 20, hangingFetch);
    assert.equal(result.status, "down");
  });
});

describe("resolveHealthStatus", () => {
  it("returns down when the database is down (regardless of redis)", () => {
    assert.equal(resolveHealthStatus({ status: "down" }, { status: "ok" }), "down");
  });

  it("returns degraded when the database is ok but redis is down", () => {
    assert.equal(resolveHealthStatus({ status: "ok" }, { status: "down" }), "degraded");
  });

  it("returns degraded when the database is ok but redis is degraded", () => {
    assert.equal(
      resolveHealthStatus({ status: "ok" }, { status: "degraded" }),
      "degraded"
    );
  });

  it("returns ok when both are ok", () => {
    assert.equal(resolveHealthStatus({ status: "ok" }, { status: "ok" }), "ok");
  });
});

describe("databaseHealth", () => {
  it("returns ok with a resolving client", async () => {
    const result = await databaseHealth({ $queryRaw: async () => [{ "?column?": 1 }] });
    assert.equal(result.status, "ok");
    assert.equal(typeof result.latencyMs, "number");
  });

  it("returns down with a rejecting client", async () => {
    const result = await databaseHealth({
      $queryRaw: async () => {
        throw new Error("ECONNREFUSED");
      }
    });
    assert.equal(result.status, "down");
    assert.match(result.error ?? "", /ECONNREFUSED/);
  });

  it("returns down with a hanging client at the timeout", async () => {
    const result = await databaseHealth({ $queryRaw: () => never<unknown>() }, 20);
    assert.equal(result.status, "down");
  });
});

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { fetchWithTimeout, FetchTimeoutError } from "../fetch-with-timeout";

describe("fetchWithTimeout", () => {
  it("resolves with the response on success (passthrough)", async () => {
    const expected = new Response("ok", { status: 200 });
    const response = await fetchWithTimeout(
      "http://engine/health",
      { method: "GET" },
      1000,
      async () => expected
    );
    assert.equal(response, expected);
  });

  it("maps a TimeoutError rejection to FetchTimeoutError carrying url + timeoutMs", async () => {
    const url = "http://engine/cpm/run";
    await assert.rejects(
      fetchWithTimeout(url, { method: "POST" }, 1234, async () => {
        const err = new Error("aborted");
        err.name = "TimeoutError";
        throw err;
      }),
      (err: unknown) => {
        assert.ok(err instanceof FetchTimeoutError);
        assert.equal(err.url, url);
        assert.equal(err.timeoutMs, 1234);
        assert.equal(
          err.message,
          "Request to http://engine/cpm/run timed out after 1234 ms"
        );
        return true;
      }
    );
  });

  it("rethrows a non-timeout error unchanged", async () => {
    const boom = new Error("ECONNREFUSED");
    await assert.rejects(
      fetchWithTimeout("http://engine/cpm/run", { method: "POST" }, 1000, async () => {
        throw boom;
      }),
      (err: unknown) => {
        assert.equal(err, boom);
        return true;
      }
    );
  });

  it("aborts a never-resolving fetch via the real AbortSignal", async () => {
    // Proves the real AbortSignal.timeout is wired through: this fetchImpl
    // never resolves on its own, it only settles when the signal we pass in
    // fires — rejecting with signal.reason (a "TimeoutError" DOMException).
    // AbortSignal.timeout uses an unref'd timer, so a ref'd keep-alive holds
    // the event loop open until it fires (and is cleared once it does).
    const url = "http://engine/slow";
    await assert.rejects(
      fetchWithTimeout(url, { method: "POST" }, 20, (_input, reqInit) => {
        return new Promise<Response>((_resolve, reject) => {
          const signal = reqInit?.signal;
          const keepAlive = setTimeout(() => {}, 10_000);
          signal?.addEventListener("abort", () => {
            clearTimeout(keepAlive);
            reject(signal.reason);
          });
        });
      }),
      (err: unknown) => {
        assert.ok(err instanceof FetchTimeoutError);
        assert.equal(err.url, url);
        assert.equal(err.timeoutMs, 20);
        return true;
      }
    );
  });
});

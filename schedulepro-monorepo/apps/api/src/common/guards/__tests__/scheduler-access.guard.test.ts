import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@nestjs/common";
import { SchedulerAccessGuard } from "../scheduler-access.guard";

test("scheduler access requires loopback opt-in or a matching proxy credential", (t) => {
  const settings = ["SCHEDULER_LOCAL_ACCESS", "SCHEDULER_WEB_PROXY_TOKEN"];
  const previous = settings.map((key) => process.env[key]);
  t.after(() => {
    for (const [index, key] of settings.entries()) {
      const value = previous[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const guard = new SchedulerAccessGuard();
  const allowed = (credential?: string) => guard.canActivate({
    switchToHttp: () => ({
      getRequest: () => ({ headers: {
        "x-user-id": "demo-user",
        "x-org-id": "demo-org",
        "x-role": "owner",
        "x-scheduler-access": credential,
      } }),
    }),
  } as unknown as ExecutionContext);

  delete process.env.SCHEDULER_LOCAL_ACCESS;
  delete process.env.SCHEDULER_WEB_PROXY_TOKEN;
  const token = "a-test-proxy-credential-long-enough";
  assert.equal(allowed(token), false);
  process.env.SCHEDULER_WEB_PROXY_TOKEN = token;
  assert.equal(allowed(), false);
  assert.equal(allowed(token.slice(0, -1) + "x"), false);
  assert.equal(allowed(token), true);
  process.env.SCHEDULER_LOCAL_ACCESS = "true";
  assert.equal(allowed(), true);
});

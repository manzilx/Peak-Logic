/**
 * Tests for the org-scope registry — the lookup table that lets
 * OrgScopeGuard resolve a bare `:id` route param (e.g. DELETE
 * /imports/:id) to the organizationId that owns it, so a request
 * scoped to org A can't act on a resource that belongs to org B.
 *
 * No DB, no Redis, no Nest boot — `ORG_SCOPE_RULES[key].resolve` is
 * exercised directly against a stub Prisma client, since the
 * resolvers themselves are module-private.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { ORG_SCOPE_RULES, buildRouteKey, unscopedParams } from "../org-scope.registry";
import type { Db } from "../org-scope.registry";

describe("buildRouteKey — path normalization", () => {
  it("handles an empty method path", () => {
    assert.equal(buildRouteKey("GET", "projects", ""), "GET /projects");
  });

  it("joins a nested controller path with a method path", () => {
    assert.equal(
      buildRouteKey("GET", "projects/:projectId/quality", "history"),
      "GET /projects/:projectId/quality/history"
    );
  });

  it("collapses leading and duplicated slashes", () => {
    assert.equal(buildRouteKey("GET", "/calendars/", "//:id"), "GET /calendars/:id");
  });

  it("trims a trailing slash (e.g. from Nest's default '/' method path)", () => {
    assert.equal(buildRouteKey("GET", "imports", "/"), "GET /imports");
  });
});

describe("unscopedParams", () => {
  it("excludes :projectId — it's checked separately by the guard", () => {
    assert.deepEqual(unscopedParams("GET /projects/:projectId/quality"), []);
  });

  it("returns a bare :id param", () => {
    assert.deepEqual(unscopedParams("DELETE /imports/:id"), ["id"]);
  });

  it("returns a non-id param name", () => {
    assert.deepEqual(unscopedParams("GET /calendars/:calendarId/exceptions"), ["calendarId"]);
  });

  it("returns [] for a route with no params", () => {
    assert.deepEqual(unscopedParams("GET /imports"), []);
  });
});

// Every delegate a resolver might touch, each returning a shape that
// nests down to a distinct, delegate-specific organizationId. Using a
// distinct id per delegate (rather than one shared value) means a
// resolver that accidentally reads the wrong delegate — e.g. exportJob
// instead of importJob — fails loudly with a mismatched value instead
// of accidentally passing.
const DELEGATE_SHAPES = {
  project: { organizationId: "project-org" },
  activity: { project: { organizationId: "activity-org" } },
  baseline: { project: { organizationId: "baseline-org" } },
  calendar: { project: { organizationId: "calendar-org" } },
  calendarException: { calendar: { project: { organizationId: "calendarException-org" } } },
  dependency: { predecessor: { project: { organizationId: "dependency-org" } } },
  resource: { project: { organizationId: "resource-org" } },
  resourceAssignment: { activity: { project: { organizationId: "resourceAssignment-org" } } },
  wBSNode: { project: { organizationId: "wBSNode-org" } },
  delayEvent: { project: { organizationId: "delayEvent-org" } },
  importJob: { project: { organizationId: "importJob-org" } },
  exportJob: { project: { organizationId: "exportJob-org" } }
} as const;

type Delegate = keyof typeof DELEGATE_SHAPES;

function expectedOrg(delegate: Delegate): string {
  return `${delegate}-org`;
}

function delegateStub(result: unknown) {
  return { findUnique: async () => result };
}

/** A stub db where every delegate resolves to its own correctly-shaped object. */
function buildStubDb(): Db {
  const db: Record<string, ReturnType<typeof delegateStub>> = {};
  for (const name of Object.keys(DELEGATE_SHAPES) as Delegate[]) {
    db[name] = delegateStub(DELEGATE_SHAPES[name]);
  }
  return db as unknown as Db;
}

/** A stub db where every delegate's findUnique reports "not found". */
function buildNullStubDb(): Db {
  const db: Record<string, ReturnType<typeof delegateStub>> = {};
  for (const name of Object.keys(DELEGATE_SHAPES) as Delegate[]) {
    db[name] = delegateStub(null);
  }
  return db as unknown as Db;
}

// Every registered rule, mapped to the delegate its resolver is
// expected to read. This is the "answer key" the tests below check
// ORG_SCOPE_RULES against.
const RULE_DELEGATE: Record<string, Delegate> = {
  "GET /projects/:id": "project",
  "DELETE /projects/:id": "project",
  "GET /activities/:id": "activity",
  "PATCH /activities/:id": "activity",
  "DELETE /activities/:id": "activity",
  "PATCH /baselines/:id": "baseline",
  "POST /baselines/:id/set-active": "baseline",
  "DELETE /baselines/:id": "baseline",
  "GET /baselines/:id/compare": "baseline",
  "PATCH /calendars/:id": "calendar",
  "DELETE /calendars/:id": "calendar",
  "GET /calendars/:calendarId/exceptions": "calendar",
  "DELETE /calendars/exceptions/:id": "calendarException",
  "DELETE /dependencies/:id": "dependency",
  "PATCH /resources/:id": "resource",
  "DELETE /resources/:id": "resource",
  "DELETE /resources/assignments/:id": "resourceAssignment",
  "GET /delay-events/:id": "delayEvent",
  "PATCH /delay-events/:id": "delayEvent",
  "PATCH /delay-events/:id/status": "delayEvent",
  "DELETE /delay-events/:id": "delayEvent",
  "PATCH /wbs/:id": "wBSNode",
  "DELETE /wbs/:id": "wBSNode",
  "GET /imports/:id": "importJob",
  "DELETE /imports/:id": "importJob",
  "GET /exports/:id": "exportJob"
};

describe("ORG_SCOPE_RULES — resolver unwrap chains", () => {
  it("has an answer key covering exactly the 26 registered rules", () => {
    assert.deepEqual(Object.keys(RULE_DELEGATE).sort(), Object.keys(ORG_SCOPE_RULES).sort());
    assert.equal(Object.keys(ORG_SCOPE_RULES).length, 26);
  });

  for (const [key, delegate] of Object.entries(RULE_DELEGATE)) {
    it(`"${key}" resolves organizationId via db.${delegate}`, async () => {
      const organizationId = await ORG_SCOPE_RULES[key].resolve(buildStubDb(), "some-id");
      assert.equal(organizationId, expectedOrg(delegate));
    });

    it(`"${key}" returns null when db.${delegate}.findUnique finds nothing`, async () => {
      const organizationId = await ORG_SCOPE_RULES[key].resolve(buildNullStubDb(), "missing-id");
      assert.equal(organizationId, null);
    });
  }

  // A draft of the registry spec nearly wired /imports/:id to the
  // exportJob delegate. Assert the distinction explicitly, on top of
  // the generic per-rule coverage above.
  it("DELETE /imports/:id reads importJob, not exportJob", async () => {
    const organizationId = await ORG_SCOPE_RULES["DELETE /imports/:id"].resolve(
      buildStubDb(),
      "some-id"
    );
    assert.equal(organizationId, "importJob-org");
    assert.notEqual(organizationId, "exportJob-org");
  });
});

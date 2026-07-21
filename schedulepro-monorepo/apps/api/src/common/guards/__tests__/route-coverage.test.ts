/**
 * Anti-escape mechanism for the org-scope registry: enumerates every
 * route on every controller the exact same way OrgScopeGuard does at
 * request time (Nest's "method"/"path" reflect-metadata keys), then
 * checks ORG_SCOPE_RULES against that enumeration in both directions —
 * no unscoped route is left unregistered, and no registry entry has
 * gone stale.
 *
 * "reflect-metadata" must be imported before any controller, since the
 * Nest decorators (@Controller, @Get, ...) call Reflect.defineMetadata
 * as soon as the class is defined.
 */
import "reflect-metadata";

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { RequestMethod } from "@nestjs/common";

import { ORG_SCOPE_RULES, buildRouteKey, unscopedParams } from "../org-scope.registry";

import { ActivitiesController } from "../../../modules/activities/activities.controller";
import { BaselinesController } from "../../../modules/baselines/baselines.controller";
import { BuildFromTemplateController } from "../../../modules/build-from-template/build-from-template.controller";
import { CalendarsController } from "../../../modules/calendars/calendars.controller";
import { ComputeJobsController } from "../../../modules/compute-jobs/compute-jobs.controller";
import { CpmController } from "../../../modules/cpm/cpm.controller";
import { DelayEventsController } from "../../../modules/delay-events/delay-events.controller";
import { DependenciesController } from "../../../modules/dependencies/dependencies.controller";
import { ExportsController } from "../../../modules/exports/exports.controller";
import { HealthController } from "../../../modules/health/health.controller";
import { ImportsController } from "../../../modules/imports/imports.controller";
import { ProjectsController } from "../../../modules/projects/projects.controller";
import { ResourcesController } from "../../../modules/resources/resources.controller";
import { ScheduleQualityController } from "../../../modules/schedule-quality/schedule-quality.controller";
import { WbsController } from "../../../modules/wbs/wbs.controller";

const CONTROLLERS = [
  ActivitiesController,
  BaselinesController,
  BuildFromTemplateController,
  CalendarsController,
  ComputeJobsController,
  CpmController,
  DelayEventsController,
  DependenciesController,
  ExportsController,
  HealthController,
  ImportsController,
  ProjectsController,
  ResourcesController,
  ScheduleQualityController,
  WbsController
];

/**
 * Walks each controller's own prototype methods, keeping those Nest
 * decorated with an HTTP method (@Get/@Post/etc — identified by the
 * "method" reflect-metadata key), and builds its route key from the
 * "path" metadata on the controller and the handler — the same two
 * calls OrgScopeGuard.routeKey() makes at request time.
 */
function enumerateRoutes(): string[] {
  const keys: string[] = [];
  for (const ControllerClass of CONTROLLERS) {
    const controllerPath =
      (Reflect.getMetadata("path", ControllerClass) as string | undefined) ?? "";
    const prototype = ControllerClass.prototype as unknown as Record<string, unknown>;
    for (const propertyName of Object.getOwnPropertyNames(prototype)) {
      if (propertyName === "constructor") continue;
      const handler = prototype[propertyName];
      if (typeof handler !== "function") continue;
      const methodEnum = Reflect.getMetadata("method", handler) as number | undefined;
      if (methodEnum === undefined) continue;
      const methodPath = (Reflect.getMetadata("path", handler) as string | undefined) ?? "";
      keys.push(buildRouteKey(RequestMethod[methodEnum], controllerPath, methodPath));
    }
  }
  return keys;
}

describe("route enumeration — sanity", () => {
  // If Nest's metadata keys ever change, enumeration silently returns
  // [], the guard's routeKey() always returns undefined, and the IDOR
  // fix becomes a silent no-op that still typechecks. This must fail
  // loudly rather than let coverage below vacuously pass.
  it("finds more than 20 routes across the controllers", () => {
    const routes = enumerateRoutes();
    assert.ok(routes.length > 20, `expected >20 enumerated routes, found ${routes.length}`);
  });

  it("includes known routes", () => {
    const routes = new Set(enumerateRoutes());
    assert.ok(routes.has("DELETE /imports/:id"), "missing DELETE /imports/:id");
    assert.ok(routes.has("GET /activities/:id"), "missing GET /activities/:id");
    assert.ok(routes.has("DELETE /projects/:id"), "missing DELETE /projects/:id");
  });
});

describe("ORG_SCOPE_RULES vs. enumerated routes", () => {
  const routes = enumerateRoutes();

  it("registers a rule for every route with an unscoped :param", () => {
    for (const key of routes) {
      const params = unscopedParams(key);
      if (params.length === 0) continue;

      const rule = ORG_SCOPE_RULES[key];
      assert.ok(rule, `no ORG_SCOPE_RULES entry for ${key} (unscoped params: ${params.join(", ")})`);
      assert.ok(
        params.includes(rule.param),
        `${key}: registry param "${rule.param}" is not among the route's unscoped params [${params.join(", ")}]`
      );
    }
  });

  it("has no stale entries — every registry key matches a real route", () => {
    const routeSet = new Set(routes);
    for (const key of Object.keys(ORG_SCOPE_RULES)) {
      assert.ok(routeSet.has(key), `ORG_SCOPE_RULES has a stale/renamed entry: ${key}`);
    }
  });
});

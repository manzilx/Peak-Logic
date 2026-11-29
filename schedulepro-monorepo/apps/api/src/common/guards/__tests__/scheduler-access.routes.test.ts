/**
 * Pins which routes carry SchedulerAccessGuard: every route that triggers
 * scheduling-engine work must be gated, and the read/delete import routes
 * must stay open.
 */
import "reflect-metadata";

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { GUARDS_METADATA } from "@nestjs/common/constants";

import { SchedulerAccessGuard } from "../scheduler-access.guard";

import { BuildFromTemplateController } from "../../../modules/build-from-template/build-from-template.controller";
import { ComputeJobsController } from "../../../modules/compute-jobs/compute-jobs.controller";
import { CpmController } from "../../../modules/cpm/cpm.controller";
import { ImportsController } from "../../../modules/imports/imports.controller";

function guardsOf(handler: object): unknown[] {
  return Reflect.getMetadata(GUARDS_METADATA, handler) ?? [];
}

describe("SchedulerAccessGuard route coverage", () => {
  it("gates every route that triggers engine work", () => {
    const routes: Array<[string, object]> = [
      ["POST /imports", ImportsController.prototype.createImportJob],
      ["POST /compute-jobs", ComputeJobsController.prototype.createComputeJob],
      ["CpmController.runInline", CpmController.prototype.runInline],
      ["BuildFromTemplateController.build", BuildFromTemplateController.prototype.build]
    ];
    for (const [route, handler] of routes) {
      assert.ok(
        guardsOf(handler).includes(SchedulerAccessGuard),
        `${route} must use SchedulerAccessGuard`
      );
    }
  });

  it("leaves the import read and delete routes unguarded", () => {
    const routes: Array<[string, object]> = [
      ["GET /imports", ImportsController.prototype.listImportJobs],
      ["GET /imports/:id", ImportsController.prototype.getImportJob],
      ["DELETE /imports/:id", ImportsController.prototype.deleteImportJob]
    ];
    for (const [route, handler] of routes) {
      assert.ok(
        !guardsOf(handler).includes(SchedulerAccessGuard),
        `${route} must not use SchedulerAccessGuard`
      );
    }
  });
});

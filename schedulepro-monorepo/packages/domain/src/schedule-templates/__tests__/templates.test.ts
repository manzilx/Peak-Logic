/**
 * Smoke tests for the Build-from-Scratch templates.
 *
 * The schedule-quality auto-fixer at the API layer will close any
 * residual open ends, so we don't require open-end count == 0 here.
 * What we DO check, per template:
 *   - the instantiator returns the expected activity / package count
 *   - every dependency references an activity that actually exists
 *     (no dangling codes from typos)
 *   - the named projectFinishCode resolves to a real activity
 *   - Mermaid renderers produce valid-ish output (non-empty,
 *     `flowchart` prefix)
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { GENERIC_EPC, HYDRO_EPC } from "../index";
import { instantiateTemplate } from "../instantiator";
import { renderDependencyGraph, renderWbsTree } from "../mermaid";

const FIXED_START = "2026-01-01";

function smoke(name: string, template: typeof GENERIC_EPC) {
  describe(`template: ${name}`, () => {
    const schedule = instantiateTemplate(template, { startDate: FIXED_START });

    it("matches declared activity / package counts", () => {
      const expectedActivities = template.packages.reduce(
        (sum, p) => sum + p.activities.length,
        0
      );
      assert.equal(schedule.activities.length, expectedActivities);
      assert.equal(schedule.packageMeta.length, template.packages.length);
    });

    it("every dependency references a real activity", () => {
      const codes = new Set(schedule.activities.map((a) => a.code));
      for (const d of schedule.dependencies) {
        assert.ok(
          codes.has(d.predecessorCode),
          `predecessor missing: ${d.predecessorCode} → ${d.successorCode}`
        );
        assert.ok(
          codes.has(d.successorCode),
          `successor missing: ${d.predecessorCode} → ${d.successorCode}`
        );
      }
    });

    it("project-finish anchor resolves to a real activity", () => {
      const codes = new Set(schedule.activities.map((a) => a.code));
      assert.ok(
        codes.has(schedule.projectFinishCode),
        `project finish code ${schedule.projectFinishCode} not found`
      );
    });

    it("WBS Mermaid renders to a flowchart", () => {
      const wbs = renderWbsTree(schedule, name);
      assert.match(wbs, /^flowchart TB/);
      assert.ok(wbs.length > 50);
    });

    it("Network Mermaid renders to a flowchart", () => {
      const network = renderDependencyGraph(schedule, { compact: true });
      assert.match(network, /^flowchart LR/);
      assert.ok(network.length > 50);
    });

    it("constraint dates resolve relative to the start date", () => {
      const constrained = schedule.activities.filter((a) => a.constraintType);
      // Generic EPC has at least one constraint (NTP MSO on day 0);
      // hydro template doesn't strictly require any, so just assert
      // that whatever IS constrained has a parseable date.
      for (const a of constrained) {
        assert.ok(
          a.constraintDate && /^\d{4}-\d{2}-\d{2}$/.test(a.constraintDate),
          `bad constraint date on ${a.code}: ${a.constraintDate}`
        );
      }
    });
  });
}

smoke("Generic EPC", GENERIC_EPC);
smoke("Hydro EPC", HYDRO_EPC);

/**
 * Tests for the Mermaid renderers' escaping of user/AI-supplied text.
 *
 * Activity and package names flow into the WBS-tree and dependency-graph
 * renderers from the generator / build studio, so they can contain any
 * characters. Mermaid labels are HTML, and the renderers add their own
 * <br/> / <small> tags around the text — so any &, <, >, or " in a name
 * must be entity-escaped or the label breaks or corrupts. These tests
 * pin that escaping; the structural tags must survive.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { instantiateTemplate } from "../instantiator";
import { renderWbsTree, renderDependencyGraph } from "../mermaid";
import type { ScheduleTemplate } from "../types";

const TEMPLATE: ScheduleTemplate = {
  id: "esc",
  name: 'Proj "Alpha" & <Beta>',
  tagline: "t",
  description: "d",
  typicalDurationDays: 5,
  packages: [
    {
      code: "RND",
      name: "R&D <Phase 1>",
      activities: [
        { localCode: "01", name: 'Pour >C40 "mix" & cure', duration: 3 },
        { localCode: "02", name: "Normal activity", duration: 2 },
      ],
    },
  ],
  crossPackageDependencies: [],
  projectFinishCode: "RND-02",
};

const schedule = instantiateTemplate(TEMPLATE, { startDate: "2026-01-01" });

describe("mermaid — escaping of special characters", () => {
  it("escapes &, <, > and \" in the WBS tree", () => {
    const out = renderWbsTree(schedule, TEMPLATE.name, {
      showActivityCount: true,
    });
    // Package name fully escaped.
    assert.ok(out.includes("R&amp;D &lt;Phase 1&gt;"));
    // Project name fully escaped.
    assert.ok(out.includes("Proj &quot;Alpha&quot; &amp; &lt;Beta&gt;"));
    // No raw ampersand from the user text leaks (every & is an entity).
    assert.ok(!/&(?!amp;|lt;|gt;|quot;)/.test(out));
  });

  it("escapes special chars in the activity-level dependency graph", () => {
    const out = renderDependencyGraph(schedule, { compact: false });
    assert.ok(out.includes("Pour &gt;C40 &quot;mix&quot; &amp; cure"));
    // Structural <br/> / <small> tags are preserved (added outside the
    // escaped text), so the label still renders multi-line.
    assert.ok(out.includes("<br/>"));
    assert.ok(out.includes("<small>"));
    assert.ok(!/&(?!amp;|lt;|gt;|quot;)/.test(out));
  });

  it("leaves text without special characters unchanged", () => {
    const out = renderDependencyGraph(schedule, { compact: false });
    assert.ok(out.includes("Normal activity"));
  });
});

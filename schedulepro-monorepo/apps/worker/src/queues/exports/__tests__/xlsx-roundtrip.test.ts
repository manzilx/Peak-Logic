import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import type { PredecessorRef } from "@schedulepro/domain";
import { buildActivitiesXlsx, type XlsxExportActivity } from "../xlsx";
import { parseXlsxActivities } from "../../imports/xlsx";

describe("buildActivitiesXlsx round-trip", () => {
  it("round-trips activities and dependencies through parseXlsxActivities", async () => {
    const activities: XlsxExportActivity[] = [
      { code: "A1", name: "Design, phase 1", duration: 5, wbs: "1.1" },
      { code: "A2", name: "Excavate", duration: 3, wbs: "1.2" },
      { code: "A3", name: "Pour footing", duration: 0, wbs: "" },
    ];
    // A3 is deliberately unreferenced by any dependency — empty wbs, no links.
    const dependencies: PredecessorRef[] = [
      { predecessorCode: "A1", successorCode: "A2", type: "ss", lagDays: 4 },
      { predecessorCode: "A1", successorCode: "A2", type: "fs", lagDays: 0 },
      { predecessorCode: "A1", successorCode: "A2", type: "ff", lagDays: -2 },
    ];

    const { buffer } = await buildActivitiesXlsx(activities, dependencies);
    const result = await parseXlsxActivities(buffer);

    assert.equal(result.skippedInvalid, 0);
    assert.deepEqual(
      result.rows.map((r) => ({ code: r.code, name: r.name, duration: r.duration, wbs: r.wbs })),
      activities
    );

    for (const row of result.rows) {
      assert.deepEqual(row.invalidTokens, []);
    }

    const allDeps = result.rows.flatMap((r) => r.deps);
    const sortKey = (d: PredecessorRef) => `${d.predecessorCode}->${d.successorCode}:${d.type}:${d.lagDays}`;
    assert.deepEqual(
      [...allDeps].sort((a, b) => sortKey(a).localeCompare(sortKey(b))),
      [...dependencies].sort((a, b) => sortKey(a).localeCompare(sortKey(b)))
    );
  });
});

describe("buildActivitiesXlsx — codes that cannot round-trip", () => {
  it("omits a link whose predecessor code would re-import as a DIFFERENT activity", async () => {
    // "X+1" is a legal activity code (CSV/XER impose no charset) but as a
    // predecessor token it parses as predecessor "X" with lag +1. Emitting
    // it would fabricate a link to X on re-import, so it must be dropped
    // and counted instead.
    const activities: XlsxExportActivity[] = [
      { code: "X", name: "Sibling", duration: 1, wbs: "" },
      { code: "X+1", name: "Ambiguous code", duration: 2, wbs: "" },
      { code: "B", name: "Successor", duration: 3, wbs: "" },
    ];
    const { buffer, omittedLinks } = await buildActivitiesXlsx(activities, [
      { predecessorCode: "X+1", successorCode: "B", type: "fs", lagDays: 0 },
    ]);
    assert.equal(omittedLinks, 1);

    const reimported = await parseXlsxActivities(buffer);
    const links = reimported.rows.flatMap((r) => r.deps);
    // The critical assertion: NO link was fabricated to "X".
    assert.equal(links.length, 0, "a dropped token must not resurrect as a link to X");
  });

  it("keeps dotted P6-style codes, which are round-trippable", async () => {
    const activities: XlsxExportActivity[] = [
      { code: "T-1.2", name: "Dotted", duration: 4, wbs: "" },
      { code: "T-1.3", name: "Next", duration: 5, wbs: "" },
    ];
    const { buffer, omittedLinks } = await buildActivitiesXlsx(activities, [
      { predecessorCode: "T-1.2", successorCode: "T-1.3", type: "ss", lagDays: 2 },
    ]);
    assert.equal(omittedLinks, 0);

    const reimported = await parseXlsxActivities(buffer);
    assert.deepEqual(reimported.rows.flatMap((r) => r.deps), [
      { predecessorCode: "T-1.2", successorCode: "T-1.3", type: "ss", lagDays: 2 },
    ]);
  });
});

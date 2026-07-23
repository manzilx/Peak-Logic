/**
 * Tests for ScheduleHistory — snapshot undo/redo with two-way swap
 * semantics (undo pushes current onto redo, so intervening manual
 * edits survive an undo→redo round trip).
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { ScheduleHistory } from "../schedule-history";

type Snap = { activities: { code: string; duration: number }[] };

const snap = (code: string, duration: number): Snap => ({
  activities: [{ code, duration }],
});

describe("ScheduleHistory — basics", () => {
  it("starts empty", () => {
    const h = new ScheduleHistory<Snap>();
    assert.equal(h.canUndo, false);
    assert.equal(h.canRedo, false);
    assert.equal(h.undoLabel, null);
    assert.equal(h.undo(snap("A", 1), "current"), null);
    assert.equal(h.redo(snap("A", 1), "current"), null);
  });

  it("push → undo returns the snapshot and exposes labels", () => {
    const h = new ScheduleHistory<Snap>();
    h.pushUndo("add milestones", snap("A", 1));
    assert.equal(h.canUndo, true);
    assert.equal(h.undoLabel, "add milestones");

    const entry = h.undo(snap("A", 2), "after refine");
    assert.equal(entry?.label, "add milestones");
    assert.equal(entry?.snapshot.activities[0].duration, 1);
    assert.equal(h.canUndo, false);
    assert.equal(h.canRedo, true);
    assert.equal(h.redoLabel, "after refine");
  });

  it("snapshots are cloned — later mutation of the source is invisible", () => {
    const h = new ScheduleHistory<Snap>();
    const s = snap("A", 1);
    h.pushUndo("step", s);
    s.activities[0].duration = 99;
    const entry = h.undo(snap("A", 2), "current");
    assert.equal(entry?.snapshot.activities[0].duration, 1);
  });
});

describe("ScheduleHistory — two-way swap round trip", () => {
  it("undo then redo restores the intervening current state", () => {
    const h = new ScheduleHistory<Snap>();
    h.pushUndo("refine 1", snap("A", 1)); // state before refine
    // user then manually edited: current is now duration 3
    const undone = h.undo(snap("A", 3), "manual edits");
    assert.equal(undone?.snapshot.activities[0].duration, 1);

    // redo brings back the manually-edited state, not just the refine result
    const redone = h.redo(undone!.snapshot, "refine 1");
    assert.equal(redone?.label, "manual edits");
    assert.equal(redone?.snapshot.activities[0].duration, 3);

    // and undo is available again
    assert.equal(h.canUndo, true);
    assert.equal(h.undoLabel, "refine 1");
  });

  it("pushUndo clears the redo stack", () => {
    const h = new ScheduleHistory<Snap>();
    h.pushUndo("step 1", snap("A", 1));
    h.undo(snap("A", 2), "current");
    assert.equal(h.canRedo, true);
    h.pushUndo("step 2", snap("A", 5));
    assert.equal(h.canRedo, false);
  });
});

describe("ScheduleHistory — cap and clear", () => {
  it("evicts the oldest entry past the cap", () => {
    const h = new ScheduleHistory<Snap>(3);
    for (let i = 1; i <= 5; i += 1) h.pushUndo(`step ${i}`, snap("A", i));
    // only steps 3..5 remain
    assert.equal(h.undo(snap("A", 6), "c")?.label, "step 5");
    assert.equal(h.undo(snap("A", 5), "c")?.label, "step 4");
    assert.equal(h.undo(snap("A", 4), "c")?.label, "step 3");
    assert.equal(h.canUndo, false);
  });

  it("clear empties both stacks", () => {
    const h = new ScheduleHistory<Snap>();
    h.pushUndo("step", snap("A", 1));
    h.undo(snap("A", 2), "current");
    h.pushUndo("step 2", snap("A", 3));
    h.clear();
    assert.equal(h.canUndo, false);
    assert.equal(h.canRedo, false);
  });
});

describe("ScheduleHistory — recentUndo (persistence slice)", () => {
  it("returns the last n entries, oldest→newest", () => {
    const h = new ScheduleHistory<Snap>();
    for (let i = 1; i <= 5; i += 1) h.pushUndo(`step ${i}`, snap("A", i));
    const recent = h.recentUndo(3);
    assert.deepEqual(
      recent.map((e) => e.label),
      ["step 3", "step 4", "step 5"]
    );
  });

  it("returns [] for n <= 0", () => {
    const h = new ScheduleHistory<Snap>();
    h.pushUndo("step 1", snap("A", 1));
    assert.deepEqual(h.recentUndo(0), []);
    assert.deepEqual(h.recentUndo(-1), []);
  });

  it("does not pad or throw when n exceeds the stack size", () => {
    const h = new ScheduleHistory<Snap>();
    h.pushUndo("step 1", snap("A", 1));
    h.pushUndo("step 2", snap("A", 2));
    const recent = h.recentUndo(99);
    assert.deepEqual(
      recent.map((e) => e.label),
      ["step 1", "step 2"]
    );
  });
});

describe("ScheduleHistory — restoreUndo (draft restore)", () => {
  it("makes canUndo true and undoLabel the newest entry's label", () => {
    const h = new ScheduleHistory<Snap>();
    h.restoreUndo([
      { label: "step 1", snapshot: snap("A", 1) },
      { label: "step 2", snapshot: snap("A", 2) },
    ]);
    assert.equal(h.canUndo, true);
    assert.equal(h.undoLabel, "step 2");
  });

  it("clears any pending redo", () => {
    const h = new ScheduleHistory<Snap>();
    h.pushUndo("step 1", snap("A", 1));
    h.undo(snap("A", 2), "current");
    assert.equal(h.canRedo, true);
    h.restoreUndo([{ label: "step 1", snapshot: snap("A", 1) }]);
    assert.equal(h.canRedo, false);
  });

  it("respects the cap: restoring more than cap keeps the newest cap entries", () => {
    const h = new ScheduleHistory<Snap>(3);
    h.restoreUndo([
      { label: "step 1", snapshot: snap("A", 1) },
      { label: "step 2", snapshot: snap("A", 2) },
      { label: "step 3", snapshot: snap("A", 3) },
      { label: "step 4", snapshot: snap("A", 4) },
      { label: "step 5", snapshot: snap("A", 5) },
    ]);
    assert.equal(h.undo(snap("A", 6), "c")?.label, "step 5");
    assert.equal(h.undo(snap("A", 5), "c")?.label, "step 4");
    assert.equal(h.undo(snap("A", 4), "c")?.label, "step 3");
    assert.equal(h.canUndo, false);
  });

  it("deep copies restored snapshots — later mutation of the source is invisible", () => {
    const h = new ScheduleHistory<Snap>();
    const source = { label: "step 1", snapshot: snap("A", 1) };
    h.restoreUndo([source]);
    source.snapshot.activities[0].duration = 99;
    const entry = h.undo(snap("A", 2), "current");
    assert.equal(entry?.snapshot.activities[0].duration, 1);
  });

  it("full cycle: record, recentUndo, restore into a new instance, undo", () => {
    const h1 = new ScheduleHistory<Snap>();
    h1.pushUndo("step 1", snap("A", 1));
    h1.pushUndo("step 2", snap("A", 2));
    h1.pushUndo("step 3", snap("A", 3));

    const persisted = h1.recentUndo(2);
    assert.deepEqual(
      persisted.map((e) => e.label),
      ["step 2", "step 3"]
    );

    const h2 = new ScheduleHistory<Snap>();
    h2.restoreUndo(persisted);

    const entry = h2.undo(snap("A", 4), "current");
    assert.equal(entry?.label, "step 3");
    assert.equal(entry?.snapshot.activities[0].duration, 3);
  });
});

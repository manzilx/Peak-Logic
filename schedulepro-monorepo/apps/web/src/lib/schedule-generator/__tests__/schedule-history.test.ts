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

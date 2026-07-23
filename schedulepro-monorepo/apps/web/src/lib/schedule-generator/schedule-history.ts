/**
 * Snapshot-based undo/redo stack for studio schedules. Pure (no
 * React) so the semantics are unit-testable; the studios wrap it in
 * a thin hook.
 *
 * Two-way swap semantics — nothing is ever lost:
 *   - undo() pushes the CURRENT state onto the redo stack before
 *     returning the previous snapshot, so manual edits made after a
 *     refine-apply survive an undo→redo round trip.
 *   - Manual edits neither push entries nor clear the stacks.
 *
 * Snapshots are structuredClone'd at push time to sever references.
 * Not persisted to localStorage: undo does not survive a reload
 * (the draft keeps only the current state — safe default).
 */

export interface HistoryEntry<T> {
  label: string;
  snapshot: T;
}

export class ScheduleHistory<T> {
  private undoStack: HistoryEntry<T>[] = [];
  private redoStack: HistoryEntry<T>[] = [];

  constructor(private readonly cap: number = 20) {}

  /** Record the pre-change state. Clears redo; evicts oldest past cap. */
  pushUndo(label: string, snapshot: T): void {
    this.undoStack.push({ label, snapshot: structuredClone(snapshot) });
    if (this.undoStack.length > this.cap) this.undoStack.shift();
    this.redoStack = [];
  }

  /** Swap: current goes to redo, previous snapshot comes back. */
  undo(current: T, currentLabel: string): HistoryEntry<T> | null {
    const entry = this.undoStack.pop();
    if (!entry) return null;
    this.redoStack.push({
      label: currentLabel,
      snapshot: structuredClone(current),
    });
    return entry;
  }

  /** Swap: current goes to undo, redone snapshot comes back. */
  redo(current: T, currentLabel: string): HistoryEntry<T> | null {
    const entry = this.redoStack.pop();
    if (!entry) return null;
    this.undoStack.push({
      label: currentLabel,
      snapshot: structuredClone(current),
    });
    return entry;
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
  }

  /**
   * The most recent `n` undo entries, oldest→newest, for persistence.
   * Only a slice is returned: snapshots are whole schedules, so writing
   * the full stack risks exceeding the storage quota and losing the
   * entire draft. Redo is deliberately not persisted — it exists only
   * relative to an in-session undo.
   */
  recentUndo(n: number): HistoryEntry<T>[] {
    return n <= 0 ? [] : this.undoStack.slice(-n);
  }

  /**
   * Seed the undo stack from persisted entries (oldest→newest), e.g. on
   * draft restore. Replaces any existing stack and clears redo, so it is
   * only safe immediately after construction.
   */
  restoreUndo(entries: ReadonlyArray<HistoryEntry<T>>): void {
    this.undoStack = entries.slice(-this.cap).map((e) => ({
      label: e.label,
      snapshot: structuredClone(e.snapshot),
    }));
    this.redoStack = [];
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  get undoLabel(): string | null {
    return this.undoStack.at(-1)?.label ?? null;
  }

  get redoLabel(): string | null {
    return this.redoStack.at(-1)?.label ?? null;
  }
}

"use client";

import { useCallback, useRef, useState } from "react";

import { ScheduleHistory } from "../../lib/schedule-generator/schedule-history";
import type { HistoryEntry } from "../../lib/schedule-generator/schedule-history";

export type { HistoryEntry };

/**
 * Thin React wrapper over ScheduleHistory (the pure, tested core).
 * Snapshot-based undo/redo for studio schedules — record() the
 * PRE-change state when a refine applies; manual edits neither push
 * nor clear (the two-way swap keeps them safe across undo→redo).
 */
export function useScheduleHistory<T>(cap = 20): {
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  record(label: string, snapshot: T): void;
  undo(current: T): T | null;
  redo(current: T): T | null;
  clear(): void;
  recentUndo(n: number): HistoryEntry<T>[];
  restoreUndo(entries: ReadonlyArray<HistoryEntry<T>>): void;
} {
  const historyRef = useRef<ScheduleHistory<T> | null>(null);
  if (historyRef.current === null) {
    historyRef.current = new ScheduleHistory<T>(cap);
  }
  const h = historyRef.current;
  // Bumped after every mutation so canUndo/labels re-render.
  const [, setVersion] = useState(0);
  const bump = () => setVersion((v) => v + 1);

  const record = useCallback(
    (label: string, snapshot: T) => {
      h.pushUndo(label, snapshot);
      bump();
    },
    [h]
  );

  const undo = useCallback(
    (current: T): T | null => {
      // The redo entry gets the same label as the step being undone —
      // "Redo: <step>" then reads correctly in the button tooltip.
      const entry = h.undo(current, h.undoLabel ?? "change");
      bump();
      return entry?.snapshot ?? null;
    },
    [h]
  );

  const redo = useCallback(
    (current: T): T | null => {
      const entry = h.redo(current, h.redoLabel ?? "change");
      bump();
      return entry?.snapshot ?? null;
    },
    [h]
  );

  const clear = useCallback(() => {
    h.clear();
    bump();
  }, [h]);

  const recentUndo = useCallback(
    (n: number): HistoryEntry<T>[] => h.recentUndo(n),
    [h]
  );

  const restoreUndo = useCallback(
    (entries: ReadonlyArray<HistoryEntry<T>>) => {
      h.restoreUndo(entries);
      bump();
    },
    [h]
  );

  return {
    canUndo: h.canUndo,
    canRedo: h.canRedo,
    undoLabel: h.undoLabel,
    redoLabel: h.redoLabel,
    record,
    undo,
    redo,
    clear,
    recentUndo,
    restoreUndo,
  };
}

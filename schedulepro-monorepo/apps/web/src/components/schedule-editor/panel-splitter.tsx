"use client";

import React, { useCallback, useRef } from "react";

/**
 * A drag handle between two panels. Reports incremental pointer
 * movement along the resize axis via `onDrag` (the parent clamps and
 * applies it). Uses window-level pointer listeners so a fast drag
 * that leaves the 6px handle keeps resizing, and sets a body cursor
 * so the resize affordance persists across the whole drag.
 *
 *   orientation="vertical"   → a vertical bar; drag left/right (resizes a WIDTH)
 *   orientation="horizontal" → a horizontal bar; drag up/down (resizes a HEIGHT)
 */
export interface PanelSplitterProps {
  orientation: "vertical" | "horizontal";
  /** px moved along the resize axis since the previous event. */
  onDrag: (delta: number) => void;
  /** Optional: double-click to reset to the default size. */
  onReset?: () => void;
  ariaLabel: string;
}

export function PanelSplitter({
  orientation,
  onDrag,
  onReset,
  ariaLabel,
}: PanelSplitterProps) {
  const isVertical = orientation === "vertical";
  const last = useRef(0);
  const dragging = useRef(false);
  // Stable refs so the window listeners added on pointerdown always
  // see the latest callback without being re-registered.
  const onDragRef = useRef(onDrag);
  onDragRef.current = onDrag;

  const handleMove = useRef((e: PointerEvent) => {
    if (!dragging.current) return;
    const pos = isVertical ? e.clientX : e.clientY;
    onDragRef.current(pos - last.current);
    last.current = pos;
  });
  const handleUp = useRef(() => {
    dragging.current = false;
    window.removeEventListener("pointermove", handleMove.current);
    window.removeEventListener("pointerup", handleUp.current);
    document.body.style.userSelect = "";
    document.body.style.cursor = "";
  });

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      e.preventDefault();
      dragging.current = true;
      last.current = isVertical ? e.clientX : e.clientY;
      window.addEventListener("pointermove", handleMove.current);
      window.addEventListener("pointerup", handleUp.current);
      document.body.style.userSelect = "none";
      document.body.style.cursor = isVertical ? "col-resize" : "row-resize";
    },
    [isVertical]
  );

  return (
    <div
      role="separator"
      aria-orientation={isVertical ? "vertical" : "horizontal"}
      aria-label={ariaLabel}
      onPointerDown={onPointerDown}
      onDoubleClick={onReset}
      style={{
        flex: "none",
        ...(isVertical ? { width: 6, cursor: "col-resize" } : { height: 6, cursor: "row-resize" }),
        background: "transparent",
        position: "relative",
        zIndex: 5,
        touchAction: "none",
      }}
    >
      {/* The visible hairline; the 6px hit area around it stays generous. */}
      <div
        style={{
          position: "absolute",
          background: "#e2e8f0",
          ...(isVertical
            ? { top: 0, bottom: 0, left: 2, width: 2 }
            : { left: 0, right: 0, top: 2, height: 2 }),
        }}
      />
    </div>
  );
}

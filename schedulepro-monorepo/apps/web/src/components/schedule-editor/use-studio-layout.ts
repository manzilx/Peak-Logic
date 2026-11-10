"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * Shared, persisted layout state for the two schedule studios (Build
 * Studio + Generator Studio). Owns the left rail width / collapsed
 * flag and the bottom table-drawer height so the user can give the
 * network diagram as much of the screen as they want. Preference is
 * GLOBAL (one key, all projects) — a workspace layout, not per-project
 * document state.
 */
export interface StudioLayout {
  /** Left rail (copilot / issues / setup) width in px. */
  railWidth: number;
  /** When true the rail is hidden and the graph takes its space. */
  railCollapsed: boolean;
  /** Bottom table-drawer content height in px (when the drawer is open). */
  drawerHeight: number;
}

const KEY = "pl:studio-layout:v1";
const DEFAULTS: StudioLayout = {
  railWidth: 340,
  railCollapsed: false,
  drawerHeight: 320,
};

const RAIL_MIN = 240;
const RAIL_MAX = 680;
const DRAWER_MIN = 120;
/** Cap drawer height to this fraction of the viewport so it can't eat the graph. */
const DRAWER_MAX_VH = 0.7;

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

function drawerMax(): number {
  return typeof window !== "undefined"
    ? Math.max(DRAWER_MIN, window.innerHeight * DRAWER_MAX_VH)
    : 700;
}

function load(): StudioLayout {
  if (typeof window === "undefined") return { ...DEFAULTS };
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULTS };
    const p = JSON.parse(raw) as Partial<StudioLayout>;
    return {
      railWidth:
        typeof p.railWidth === "number"
          ? clamp(p.railWidth, RAIL_MIN, RAIL_MAX)
          : DEFAULTS.railWidth,
      railCollapsed:
        typeof p.railCollapsed === "boolean" ? p.railCollapsed : false,
      drawerHeight:
        typeof p.drawerHeight === "number"
          ? Math.max(DRAWER_MIN, p.drawerHeight)
          : DEFAULTS.drawerHeight,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export interface UseStudioLayout {
  layout: StudioLayout;
  /** Drag the rail splitter — `delta` is rightward pointer px. */
  resizeRail: (delta: number) => void;
  /** Drag the drawer splitter — `delta` is downward pointer px (up = taller). */
  resizeDrawer: (delta: number) => void;
  toggleRail: () => void;
  setRailCollapsed: (v: boolean) => void;
  resetRail: () => void;
  resetDrawer: () => void;
}

export function useStudioLayout(): UseStudioLayout {
  const [layout, setLayout] = useState<StudioLayout>(() => load());

  // localStorage writes are cheap and this only fires on settle-ish
  // state changes, so no debounce needed.
  useEffect(() => {
    try {
      window.localStorage.setItem(KEY, JSON.stringify(layout));
    } catch {
      // storage unavailable — layout just won't persist
    }
  }, [layout]);

  const resizeRail = useCallback((delta: number) => {
    setLayout((l) => ({
      ...l,
      railWidth: clamp(l.railWidth + delta, RAIL_MIN, RAIL_MAX),
    }));
  }, []);

  const resizeDrawer = useCallback((delta: number) => {
    // The drawer splitter sits at the TOP of the drawer, so dragging
    // up (negative delta) makes the drawer taller.
    setLayout((l) => ({
      ...l,
      drawerHeight: clamp(l.drawerHeight - delta, DRAWER_MIN, drawerMax()),
    }));
  }, []);

  const toggleRail = useCallback(
    () => setLayout((l) => ({ ...l, railCollapsed: !l.railCollapsed })),
    []
  );

  const setRailCollapsed = useCallback(
    (v: boolean) => setLayout((l) => ({ ...l, railCollapsed: v })),
    []
  );

  const resetRail = useCallback(
    () => setLayout((l) => ({ ...l, railWidth: DEFAULTS.railWidth })),
    []
  );

  const resetDrawer = useCallback(
    () => setLayout((l) => ({ ...l, drawerHeight: DEFAULTS.drawerHeight })),
    []
  );

  return {
    layout,
    resizeRail,
    resizeDrawer,
    toggleRail,
    setRailCollapsed,
    resetRail,
    resetDrawer,
  };
}

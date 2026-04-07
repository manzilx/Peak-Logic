"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import type { Baseline, BaselineComparison } from "@schedulepro/contracts";
import {
  listBaselinesAction,
  compareBaselineAction,
} from "../app/(workspace)/projects/[projectId]/baselines/actions";

interface BaselineContextValue {
  baselines: Baseline[];
  activeBaseline: Baseline | null;
  comparisonBaselineId: string | null;
  comparisonData: BaselineComparison[] | null;
  loading: boolean;
  setComparisonBaselineId: (id: string | null) => void;
  refresh: () => Promise<void>;
}

const BaselineContext = createContext<BaselineContextValue | null>(null);

export function useBaselines() {
  const ctx = useContext(BaselineContext);
  if (!ctx) throw new Error("useBaselines must be used within BaselineProvider");
  return ctx;
}

/** Safe version that returns null when outside a BaselineProvider */
export function useBaselinesOptional() {
  return useContext(BaselineContext);
}

export function BaselineProvider({
  projectId,
  initialBaselines,
  children,
}: {
  projectId: string;
  initialBaselines?: Baseline[];
  children: ReactNode;
}) {
  const [baselines, setBaselines] = useState<Baseline[]>(initialBaselines ?? []);
  const [comparisonBaselineId, setComparisonBaselineId] = useState<string | null>(null);
  const [comparisonData, setComparisonData] = useState<BaselineComparison[] | null>(null);
  const [loading, setLoading] = useState(!initialBaselines);

  const refresh = useCallback(async () => {
    try {
      const data = await listBaselinesAction(projectId);
      setBaselines(data);
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    if (!initialBaselines) {
      refresh();
    }
  }, [refresh, initialBaselines]);

  // Fetch comparison data when comparisonBaselineId changes
  useEffect(() => {
    if (!comparisonBaselineId) {
      setComparisonData(null);
      return;
    }
    let cancelled = false;
    (async () => {
      const data = await compareBaselineAction(comparisonBaselineId);
      if (!cancelled) {
        setComparisonData(data);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [comparisonBaselineId]);

  const activeBaseline = baselines.find((b) => b.isActive) ?? null;

  return (
    <BaselineContext.Provider
      value={{
        baselines,
        activeBaseline,
        comparisonBaselineId,
        comparisonData,
        loading,
        setComparisonBaselineId,
        refresh,
      }}
    >
      {children}
    </BaselineContext.Provider>
  );
}

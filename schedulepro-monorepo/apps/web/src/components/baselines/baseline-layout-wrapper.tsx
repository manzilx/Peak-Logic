"use client";

import type { ReactNode } from "react";
import type { Baseline } from "@schedulepro/contracts";
import { BaselineProvider } from "../../lib/baseline-context";
import { ScheduleVersionSelector } from "./schedule-version-selector";

export function BaselineLayoutWrapper({
  projectId,
  initialBaselines,
  children,
}: {
  projectId: string;
  initialBaselines: Baseline[];
  children: ReactNode;
}) {
  return (
    <BaselineProvider projectId={projectId} initialBaselines={initialBaselines}>
      <div style={{ padding: "16px 24px 0" }}>
        <ScheduleVersionSelector projectId={projectId} />
      </div>
      {children}
    </BaselineProvider>
  );
}

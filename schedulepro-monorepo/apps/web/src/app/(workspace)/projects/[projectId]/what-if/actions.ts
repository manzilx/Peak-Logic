"use server";

import type {
  ActionResult,
  TiaEngineResponse,
} from "../../../../../lib/engine/tia";
import { callSchedulingEngine } from "../../../../../lib/scheduling-engine";
import {
  buildWhatIfRequest,
  summariseWhatIf,
  type WhatIfChange,
  type WhatIfScenarioSummary,
} from "../../../../../lib/what-if/engine-scenario";

export async function runWhatIfScenarioAction(args: {
  projectId: string;
  change: WhatIfChange;
}): Promise<ActionResult<WhatIfScenarioSummary>> {
  const res = await callSchedulingEngine<TiaEngineResponse>(
    "/tia/run",
    buildWhatIfRequest(args.projectId, args.change),
    60_000
  );
  if (!res.ok) return res;
  return summariseWhatIf(res.data);
}

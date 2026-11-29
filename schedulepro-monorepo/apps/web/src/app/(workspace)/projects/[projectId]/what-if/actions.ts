"use server";

import { callEngine } from "../../../../../lib/engine/tia";
import type {
  ActionResult,
  TiaEngineResponse,
} from "../../../../../lib/engine/tia";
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
  const res = await callEngine<TiaEngineResponse>(
    "/tia/run",
    buildWhatIfRequest(args.projectId, args.change),
    60_000
  );
  if (!res.ok) return res;
  return summariseWhatIf(res.data);
}

import { NextResponse } from "next/server";

import { runStage } from "../../../../lib/schedule-generator/run-stage";
import { buildDependenciesStagePrompt } from "../../../../lib/schedule-generator/stage-prompts";
import {
  DependenciesStageRequestSchema,
  DependenciesStageResponseSchema,
} from "../../../../lib/schedule-generator/stage-schemas";

export const maxDuration = 120;

/** Stage 3 — cross-package dependencies + milestone wiring. */
export async function POST(req: Request) {
  let input;
  try {
    input = DependenciesStageRequestSchema.parse(await req.json());
  } catch (e) {
    return NextResponse.json(
      { code: "BAD_REQUEST", error: e instanceof Error ? e.message : "invalid body" },
      { status: 400 }
    );
  }
  return runStage(
    "dependencies",
    DependenciesStageResponseSchema,
    buildDependenciesStagePrompt(input),
    { maxOutputTokens: 10000 }
  );
}

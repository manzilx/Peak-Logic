import { NextResponse } from "next/server";

import { runStage } from "../../../../lib/schedule-generator/run-stage";
import { buildWbsStagePrompt } from "../../../../lib/schedule-generator/stage-prompts";
import {
  WbsStageRequestSchema,
  WbsStageResponseSchema,
} from "../../../../lib/schedule-generator/stage-schemas";

export const maxDuration = 120;

/** Stage 1 — WBS skeleton + per-package generation plan + milestones. */
export async function POST(req: Request) {
  let input;
  try {
    input = WbsStageRequestSchema.parse(await req.json());
  } catch (e) {
    return NextResponse.json(
      { code: "BAD_REQUEST", error: e instanceof Error ? e.message : "invalid body" },
      { status: 400 }
    );
  }
  return runStage("wbs", WbsStageResponseSchema, buildWbsStagePrompt(input), {
    maxOutputTokens: 8000,
  });
}

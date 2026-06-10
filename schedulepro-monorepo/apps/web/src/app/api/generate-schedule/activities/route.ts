import { NextResponse } from "next/server";

import { runStage } from "../../../../lib/schedule-generator/run-stage";
import { buildActivitiesStagePrompt } from "../../../../lib/schedule-generator/stage-prompts";
import {
  ActivitiesStageRequestSchema,
  ActivitiesStageResponseSchema,
} from "../../../../lib/schedule-generator/stage-schemas";

export const maxDuration = 120;

/** Stage 2 — detailed activities + internal links for ONE package. */
export async function POST(req: Request) {
  let input;
  try {
    input = ActivitiesStageRequestSchema.parse(await req.json());
  } catch (e) {
    return NextResponse.json(
      { code: "BAD_REQUEST", error: e instanceof Error ? e.message : "invalid body" },
      { status: 400 }
    );
  }
  return runStage(
    `activities:${input.plan.wbsCode}`,
    ActivitiesStageResponseSchema,
    buildActivitiesStagePrompt(input),
    { maxOutputTokens: 8000 }
  );
}

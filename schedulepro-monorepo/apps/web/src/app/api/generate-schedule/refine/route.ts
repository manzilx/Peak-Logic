import { NextResponse } from "next/server";

import { runStage } from "../../../../lib/schedule-generator/run-stage";
import { buildRefinePrompt } from "../../../../lib/schedule-generator/stage-prompts";
import {
  RefineRequestSchema,
  RefineResponseSchema,
} from "../../../../lib/schedule-generator/stage-schemas";

export const maxDuration = 120;

/** Conversational refinement — instruction → patch ops. */
export async function POST(req: Request) {
  let input;
  try {
    input = RefineRequestSchema.parse(await req.json());
  } catch (e) {
    return NextResponse.json(
      { code: "BAD_REQUEST", error: e instanceof Error ? e.message : "invalid body" },
      { status: 400 }
    );
  }
  return runStage("refine", RefineResponseSchema, buildRefinePrompt(input), {
    maxOutputTokens: 8000,
    // Refinement should be conservative — lower temperature than
    // generation so it doesn't get creative with unrelated parts.
    temperature: 0.2,
  });
}

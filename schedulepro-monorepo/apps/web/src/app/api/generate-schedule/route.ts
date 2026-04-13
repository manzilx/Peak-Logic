import { NextResponse } from "next/server";
import { generateObject } from "ai";
import { createXai } from "@ai-sdk/xai";
import { AiScheduleOutputSchema } from "../../../lib/whiteboard/ai/schedule-output-schema";
import { buildSchedulePrompt } from "../../../lib/whiteboard/ai/prompt-builder";

export const maxDuration = 300; // 5 min timeout for long AI generation

export async function POST(req: Request) {
  try {
    const input = await req.json();

    const xai = createXai({ apiKey: process.env.XAI_API_KEY ?? "" });
    const model = process.env.GROK_MODEL ?? "grok-3-fast";
    const prompt = buildSchedulePrompt(input);

    const result = await generateObject({
      model: xai(model),
      schema: AiScheduleOutputSchema,
      prompt,
      temperature: 0.3,
      maxOutputTokens: 16000,
    });

    return NextResponse.json(result.object);
  } catch (e) {
    const message = e instanceof Error ? e.message : "Generation failed";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

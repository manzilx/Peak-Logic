import { NextResponse } from "next/server";
import { generateObject, NoObjectGeneratedError } from "ai";
import { createXai } from "@ai-sdk/xai";
import { AiScheduleOutputSchema } from "../../../lib/whiteboard/ai/schedule-output-schema";
import { buildSchedulePrompt } from "../../../lib/whiteboard/ai/prompt-builder";

export const maxDuration = 300; // 5 min timeout for long AI generation

/**
 * Generate a CPM schedule with Grok, validated against
 * `AiScheduleOutputSchema`.
 *
 * The `ai` SDK throws `NoObjectGeneratedError` when the model's
 * output won't parse into the schema (truncation, wrong shape,
 * markdown-wrapped JSON). The previous handler collapsed every
 * error into a generic 500 — useless for debugging on Railway.
 * Now we:
 *   - surface the model's raw text into the server log so we can
 *     see what Grok actually returned when it failed,
 *   - return a structured payload with `code`, `message`, and a
 *     trimmed `rawText` preview, so the client can show a real
 *     diagnostic to the user.
 *
 * Token budget bumped to 32000: a complex EPC scope (8+ packages)
 * was getting truncated mid-JSON at 16k.
 */
export async function POST(req: Request) {
  try {
    const input = await req.json();

    const apiKey = process.env.XAI_API_KEY ?? "";
    if (!apiKey) {
      return NextResponse.json(
        {
          code: "MISSING_API_KEY",
          error:
            "XAI_API_KEY is not configured on the server. Set it in Railway → Variables.",
        },
        { status: 500 }
      );
    }

    const xai = createXai({ apiKey });
    const model = process.env.GROK_MODEL ?? "grok-3-fast";
    const prompt = buildSchedulePrompt(input);

    const result = await generateObject({
      model: xai(model),
      schema: AiScheduleOutputSchema,
      prompt,
      temperature: 0.3,
      maxOutputTokens: 32000,
    });

    return NextResponse.json(result.object);
  } catch (e) {
    if (NoObjectGeneratedError.isInstance(e)) {
      // Log the full raw text to Railway so we can diagnose schema
      // mismatches without re-running the prompt.
      const rawText = e.text ?? "";
      console.error(
        "[generate-schedule] NoObjectGeneratedError:",
        e.message,
        "\nfinishReason=",
        e.finishReason,
        "\nusage=",
        JSON.stringify(e.usage),
        "\nrawText (first 2000 chars)=",
        rawText.slice(0, 2000)
      );
      return NextResponse.json(
        {
          code: "PARSE_FAILED",
          error:
            e.finishReason === "length"
              ? "Grok hit the token limit before finishing the JSON. Try a smaller scope or shorter duration."
              : "Grok returned a response that didn't match the schedule schema. Try again or simplify the scope.",
          finishReason: e.finishReason,
          rawTextPreview: rawText.slice(0, 500),
        },
        { status: 502 }
      );
    }

    const message = e instanceof Error ? e.message : "Generation failed";
    console.error("[generate-schedule] error:", e);
    return NextResponse.json(
      { code: "INTERNAL", error: message },
      { status: 500 }
    );
  }
}

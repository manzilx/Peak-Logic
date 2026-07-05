import { NextResponse } from "next/server";
import { generateObject, NoObjectGeneratedError } from "ai";
import { createDeepSeek } from "@ai-sdk/deepseek";
import type { z } from "zod";

/**
 * Server-side helper shared by the staged-generation API routes.
 *
 * Wraps `generateObject` with the error handling we learned the
 * hard way on the one-shot endpoint:
 *   - missing-API-key preflight (clear message instead of an opaque
 *     provider error)
 *   - NoObjectGeneratedError → structured 502 with finishReason +
 *     raw-text preview, full text to the server log
 *   - one automatic retry on parse failure (small outputs make a
 *     second roll cheap and usually successful)
 *
 * Stage outputs are intentionally small (≤ ~6k tokens), so the
 * token ceiling is generous headroom, not a constraint.
 *
 * Thinking mode is explicitly DISABLED: DeepSeek V4 Flash defaults
 * to thinking enabled, which burns the token budget on internal
 * reasoning and truncates these small structured outputs.
 */
export async function runStage<T>(
  stageName: string,
  schema: z.ZodType<T>,
  prompt: string,
  opts?: { maxOutputTokens?: number; temperature?: number }
): Promise<NextResponse> {
  const apiKey = process.env.DEEPSEEK_API_KEY ?? "";
  if (!apiKey) {
    return NextResponse.json(
      {
        code: "MISSING_API_KEY",
        error:
          "DEEPSEEK_API_KEY is not configured on the server. Set it in Railway → Variables.",
      },
      { status: 500 }
    );
  }

  const deepseek = createDeepSeek({ apiKey });
  const model = process.env.DEEPSEEK_MODEL ?? "deepseek-v4-flash";

  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await generateObject({
        model: deepseek(model),
        schema,
        prompt,
        temperature: opts?.temperature ?? 0.3,
        maxOutputTokens: opts?.maxOutputTokens ?? 12000,
        providerOptions: { deepseek: { thinking: { type: "disabled" } } },
      });
      return NextResponse.json(result.object);
    } catch (e) {
      lastError = e;
      if (NoObjectGeneratedError.isInstance(e)) {
        console.error(
          `[generate-schedule:${stageName}] attempt ${attempt + 1} parse failure:`,
          e.message,
          "finishReason=",
          e.finishReason,
          "\nrawText (first 1500)=",
          (e.text ?? "").slice(0, 1500)
        );
        continue; // retry once — small outputs usually succeed on roll 2
      }
      break; // non-parse errors (network, auth) don't benefit from retry
    }
  }

  if (NoObjectGeneratedError.isInstance(lastError)) {
    return NextResponse.json(
      {
        code: "PARSE_FAILED",
        stage: stageName,
        error:
          lastError.finishReason === "length"
            ? `Stage "${stageName}" hit the token limit. Try a smaller scope.`
            : `Stage "${stageName}" returned malformed output twice. Try again.`,
        finishReason: lastError.finishReason,
        rawTextPreview: (lastError.text ?? "").slice(0, 400),
      },
      { status: 502 }
    );
  }

  const message =
    lastError instanceof Error ? lastError.message : "Generation failed";
  console.error(`[generate-schedule:${stageName}] error:`, lastError);
  return NextResponse.json(
    { code: "INTERNAL", stage: stageName, error: message },
    { status: 500 }
  );
}

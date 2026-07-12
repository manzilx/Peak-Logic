import { NextResponse } from "next/server";

import { DEEPSEEK_API_KEY, DEEPSEEK_MODEL, SCHEDULER_ENGINE_URL } from "../../../lib/ai/config";

export async function POST(req: Request) {
  // Preflight: fail fast with a structured error instead of letting the
  // AI SDK throw an opaque provider error deep inside streamText.
  if (!DEEPSEEK_API_KEY) {
    return NextResponse.json(
      {
        error: {
          code: "MISSING_API_KEY",
          message:
            "DEEPSEEK_API_KEY is not configured on the server. Set it in Railway → Variables.",
        },
      },
      { status: 500 }
    );
  }

  try {
    const { createDeepSeek } = await import("@ai-sdk/deepseek");
    const { streamText } = await import("ai");

    const deepseek = createDeepSeek({ apiKey: DEEPSEEK_API_KEY });

    const { messages, projectId } = await req.json();

    // Retrieve RAG context from the engine
    const lastUserMsg = [...messages]
      .reverse()
      .find((m: { role: string }) => m.role === "user");
    const query = lastUserMsg?.content ?? "";

    let contextText = "";
    try {
      const retrieveRes = await fetch(`${SCHEDULER_ENGINE_URL}/ai/retrieve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project_id: projectId,
          query,
          top_k: 15,
        }),
        // Never let a slow/hung engine block the chat response — on
        // timeout (or any other failure below) we degrade by answering
        // without RAG context rather than failing the whole request.
        signal: AbortSignal.timeout(15_000),
      });

      if (retrieveRes.ok) {
        const data = await retrieveRes.json();
        const docs = data.results ?? [];
        contextText = docs
          .map((d: { document: string }) => d.document)
          .join("\n\n---\n\n");
      }
    } catch {
      // If retrieval fails (including timeout), continue without context
    }

    const systemPrompt = `You are Peak Logic AI, an expert construction schedule analyst assistant.
You have deep expertise in:
- Critical Path Method (CPM) scheduling
- SCL Protocol Delay Analysis and Time Impact Analysis (TIA)
- Extension of Time (EOT) claims for EPC contracts
- Resource leveling and optimization
- Primavera P6 / project scheduling terminology
- Malmaison approach for concurrent delay analysis
- Float analysis and ownership

${contextText ? `You are analyzing the following project schedule data:\n\n${contextText}` : "No schedule data loaded yet. Suggest the user index their project first."}

Answer questions about the schedule clearly and precisely. When discussing delays and EOT:
- Reference specific activity codes and their float values
- Explain the impact on the critical path
- Apply SCL Protocol principles for delay categorization
- Distinguish between employer, contractor, and neutral delays
- Consider concurrent delay rules (Malmaison approach)

Be concise but thorough. Use activity codes when referencing specific activities.
Format dates and durations clearly.
If you cannot determine something from the data provided, say so clearly.`;

    const result = streamText({
      model: deepseek(DEEPSEEK_MODEL),
      system: systemPrompt,
      messages,
      temperature: 0.3,
      // Fast streaming, no think phase — matches the old non-reasoning
      // Grok model's behavior. Thinking defaults to enabled otherwise.
      providerOptions: { deepseek: { thinking: { type: "disabled" } } },
    });

    return result.toTextStreamResponse();
  } catch (e) {
    // Covers setup errors only (bad request body, provider construction,
    // etc.) — streamText's own stream is returned directly above, so a
    // mid-stream failure isn't intercepted here.
    console.error("[api/chat] error:", e);
    const message = e instanceof Error ? e.message : "Chat request failed";
    return NextResponse.json(
      { error: { code: "INTERNAL", message } },
      { status: 500 }
    );
  }
}

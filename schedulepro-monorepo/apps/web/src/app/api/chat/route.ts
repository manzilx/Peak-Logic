export async function POST(req: Request) {
  const { createDeepSeek } = await import("@ai-sdk/deepseek");
  const { streamText } = await import("ai");

  const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY ?? "";
  const DEEPSEEK_MODEL = process.env.DEEPSEEK_MODEL ?? "deepseek-v4-flash";
  const SCHEDULER_ENGINE_URL = process.env.SCHEDULER_ENGINE_URL ?? "http://localhost:8000";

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
    });

    if (retrieveRes.ok) {
      const data = await retrieveRes.json();
      const docs = data.results ?? [];
      contextText = docs
        .map((d: { document: string }) => d.document)
        .join("\n\n---\n\n");
    }
  } catch {
    // If retrieval fails, continue without context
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
}

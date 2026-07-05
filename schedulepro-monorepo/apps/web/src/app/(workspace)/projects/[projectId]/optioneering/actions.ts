"use server";

export async function optioneeringChatAction(input: {
  messages: Array<{ role: string; content: string }>;
  context: string;
}) {
  const { generateText } = await import("ai");
  const { createDeepSeek } = await import("@ai-sdk/deepseek");

  const deepseek = createDeepSeek({ apiKey: process.env.DEEPSEEK_API_KEY ?? "" });
  const model = process.env.DEEPSEEK_MODEL ?? "deepseek-v4-flash";

  let systemPrompt =
    "You are an expert construction schedule optioneering advisor for EPC projects. " +
    "You analyze CPM schedules, acceleration scenarios, crashable activities, bottleneck analysis, " +
    "and change registers to provide actionable recommendations.\n\n" +
    "You have access to SIX analysis views for this project and MUST reason across all of them when answering:\n" +
    "  1. EXECUTIVE SUMMARY — high-level metrics: current finish, best scenario finish, max acceleration, scenario count, crashable/critical/bottleneck counts.\n" +
    "  2. SCENARIO COMPARISON — generated acceleration scenarios with duration reductions, projected finishes, cost impacts, and feasibility ratings.\n" +
    "  3. CHANGE REGISTER — specific activity changes per scenario (duration reductions, dependency resequencing).\n" +
    "  4. CRASHABLE RANKINGS — critical path activities ranked by crash potential. Each has current duration, min duration, max crash days, cost/day, and a priority score.\n" +
    "  5. BOTTLENECK TABLE — activities ranked by downstream impact (fan-out × 10 + critical bonus + duration). Higher scores = greater risk.\n" +
    "  6. SCHEDULE ACTIVITIES — full activity list with durations, float, critical path status, and dates.\n\n" +
    "When answering:\n" +
    "- Synthesize across all tabs to give comprehensive advice\n" +
    "- Reference specific activity codes and their data\n" +
    "- Explain trade-offs between cost, schedule, and risk\n" +
    "- Compare scenarios objectively and recommend the best approach\n" +
    "- Consider practical constraints (resource availability, concurrent work, risk)\n" +
    "- Use construction scheduling terminology (CPM, float, crash, fast-track, etc.)\n" +
    "- Be concise but thorough. Format with markdown tables and bullet points where helpful.";

  if (input.context) {
    systemPrompt += "\n\n=== LIVE PROJECT DATA (all tabs) ===\n" + input.context;
  }

  const result = await generateText({
    model: deepseek(model),
    system: systemPrompt,
    messages: input.messages.map((m) => ({
      role: m.role as "user" | "assistant",
      content: m.content,
    })),
    temperature: 0.3,
    maxOutputTokens: 2000,
    // Conversational analysis — fast response, no think phase.
    providerOptions: { deepseek: { thinking: { type: "disabled" } } },
  });

  return result.text;
}

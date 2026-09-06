/**
 * Universal AI configuration for Peak Logic.
 *
 * LLM:       DeepSeek V4 Flash — thinking mode disabled at every call
 *            site below for structured/fast output (providerOptions
 *            .deepseek.thinking.type = "disabled"). The default is
 *            thinking ENABLED, which burns the token budget on
 *            internal reasoning and truncates the visible output —
 *            the same failure mode the old reasoning-tier Grok model
 *            hit on these endpoints.
 * Embedder:  Voyage voyage-3-lite  (16M TPM — cheapest, highest throughput)
 * Reranker:  Voyage rerank-2-lite  (4M TPM — cheapest)
 * Vector DB: ChromaDB (via scheduler-engine RAG service)
 */

// ── DeepSeek ─────────────────────────────────────────────────────
export const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY ?? "";
export const DEEPSEEK_MODEL = process.env.DEEPSEEK_MODEL ?? "deepseek-v4-flash";

// ── Voyage AI ───────────────────────────────────────────────────
export const VOYAGE_EMBED_MODEL = process.env.VOYAGE_EMBED_MODEL ?? "voyage-3-lite";
export const VOYAGE_RERANK_MODEL = process.env.VOYAGE_RERANK_MODEL ?? "rerank-2-lite";

// ── Engine URL ──────────────────────────────────────────────────
export const SCHEDULER_ENGINE_URL =
  process.env.SCHEDULER_ENGINE_URL ?? "http://localhost:8000";

// Production only — a build/dev server always has a localhost engine
// or a missing key on purpose, so warning there would just be noise.
// Never throw here: Next evaluates every route module at build time,
// and a throw would break the build instead of just this feature.
if (process.env.NODE_ENV === "production") {
  if (!DEEPSEEK_API_KEY) {
    console.warn("[ai/config] DEEPSEEK_API_KEY is not set. Set it in Railway → Variables.");
  }
  if (!process.env.SCHEDULER_ENGINE_URL) {
    console.warn(
      "[ai/config] SCHEDULER_ENGINE_URL is not set — falling back to http://localhost:8000."
    );
  }
}

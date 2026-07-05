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

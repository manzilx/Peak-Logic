/**
 * Universal AI configuration for Peak Logic.
 *
 * LLM:       Grok xAI 4.1 fast reasoning
 * Embedder:  Voyage voyage-3-lite  (16M TPM — cheapest, highest throughput)
 * Reranker:  Voyage rerank-2-lite  (4M TPM — cheapest)
 * Vector DB: ChromaDB (via scheduler-engine RAG service)
 */

// ── xAI / Grok ──────────────────────────────────────────────────
export const XAI_API_KEY = process.env.XAI_API_KEY ?? "";
export const XAI_BASE_URL = "https://api.x.ai/v1";
export const GROK_MODEL = process.env.GROK_MODEL ?? "grok-3-fast";

// ── Voyage AI ───────────────────────────────────────────────────
export const VOYAGE_EMBED_MODEL = process.env.VOYAGE_EMBED_MODEL ?? "voyage-3-lite";
export const VOYAGE_RERANK_MODEL = process.env.VOYAGE_RERANK_MODEL ?? "rerank-2-lite";

// ── Engine URL ──────────────────────────────────────────────────
export const SCHEDULER_ENGINE_URL =
  process.env.SCHEDULER_ENGINE_URL ?? "http://localhost:8000";

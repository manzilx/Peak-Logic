"""RAG service: Voyage embedder → Chroma vector store → DeepSeek LLM.

Optimised for speed — no reranking step. Chroma cosine similarity is
sufficient for schedule RAG. Each chat message = 1 Voyage embed + 1
DeepSeek call.

Universal AI config:
  Chat LLM:       DeepSeek V4 Flash, thinking disabled (fast streaming, no think phase)
  Generation LLM: DeepSeek V4 Flash, thinking disabled (structured JSON output, speed-optimized)
  Analysis LLM:   DeepSeek V4 Flash, thinking enabled  (deep analysis for TIA/suggestions — defined but not yet wired to a call site)
  Embedder:     Voyage voyage-3-lite  (16M TPM — cheapest, highest throughput)
  Vector:       ChromaDB (persistent, cosine similarity)

DeepSeek's API is OpenAI-compatible (base URL https://api.deepseek.com),
so the existing `openai` Python client is reused as-is — only the base
URL, API key, and model names change. Thinking mode defaults to ENABLED
server-side; the non-reasoning tiers below pass
`extra_body={"thinking": {"type": "disabled"}}` explicitly, or the
model burns its token budget on internal reasoning and truncates these
structured/fast responses (the exact failure mode the old reasoning
Grok model hit on these same endpoints).
"""

from __future__ import annotations

import os
import json
import logging
import time
from datetime import date
from typing import Dict, List, Optional

import chromadb
import httpx
import voyageai
from openai import OpenAI
from sqlalchemy.orm import Session

from app.adapters.postgres_runtime import postgres_session_factory
from app.adapters.postgres_models import (
    Activity,
    Calendar,
    Dependency,
    DelayEvent,
    DelayEventActivity,
    Project,
)

logger = logging.getLogger(__name__)


def _env_int(name: str, default: int) -> int:
    """Parse an int env var, falling back to `default` on a bad value.

    A typo like DEEPSEEK_TIMEOUT_SECONDS=18O must not crash the engine at
    import — the TS side deliberately falls back rather than throwing, so
    Python matches.
    """
    try:
        return int(os.environ.get(name, str(default)))
    except (ValueError, TypeError):
        logger.warning("Invalid int for %s; falling back to %d", name, default)
        return default


# ── Config ────────────────────────────────────────────────────────

VOYAGE_API_KEY = os.environ.get("VOYAGE_API_KEY", "")
VOYAGE_MODEL = os.environ.get("VOYAGE_EMBED_MODEL", "voyage-3-lite")
# Embeds are quick — a stuck request should surface fast, not hang a chat.
VOYAGE_TIMEOUT_SECONDS = _env_int("VOYAGE_TIMEOUT_SECONDS", 30)

DEEPSEEK_API_KEY = os.environ.get("DEEPSEEK_API_KEY", "")
DEEPSEEK_BASE_URL = os.environ.get("DEEPSEEK_BASE_URL", "https://api.deepseek.com")
# Chat: instant streaming (thinking disabled at the call site below)
DEEPSEEK_MODEL = os.environ.get("DEEPSEEK_CHAT_MODEL", "deepseek-v4-flash")
# Generation: structured JSON output (schedules, bulk data) — thinking
# disabled at the call site below
DEEPSEEK_GENERATION_MODEL = os.environ.get("DEEPSEEK_GENERATION_MODEL", "deepseek-v4-flash")
# Analysis: TIA, suggestions, entitlement (accuracy > speed) — defined
# for parity with the old three-tier config; no call site enables
# thinking for it yet (see health.py) since none was wired up before.
DEEPSEEK_REASONING_MODEL = os.environ.get("DEEPSEEK_REASONING_MODEL", "deepseek-v4-flash")
# openai's read timeout applies BETWEEN stream chunks, not to the whole
# stream — 180s is per-gap, correct for /ai/chat. generate-schedule uses
# max_tokens=16000, so don't drop below ~120s.
DEEPSEEK_TIMEOUT_SECONDS = _env_int("DEEPSEEK_TIMEOUT_SECONDS", 180)

CHROMA_PERSIST_DIR = os.environ.get(
    "CHROMA_PERSIST_DIR",
    os.path.join(os.path.dirname(__file__), "..", "..", "chroma_data"),
)

# ── Clients (lazy init) ──────────────────────────────────────────

_voyage_client: Optional[voyageai.Client] = None
_chroma_client: Optional[chromadb.PersistentClient] = None
_deepseek_client: Optional[OpenAI] = None


def _get_voyage() -> voyageai.Client:
    global _voyage_client
    if _voyage_client is None:
        _voyage_client = voyageai.Client(
            api_key=VOYAGE_API_KEY,
            timeout=VOYAGE_TIMEOUT_SECONDS,
            # Intentional retry policy (Voyage's default is 0): embeds are
            # idempotent, so retrying guards transient failures.
            max_retries=2,
        )
    return _voyage_client


def _get_chroma() -> chromadb.PersistentClient:
    global _chroma_client
    if _chroma_client is None:
        _chroma_client = chromadb.PersistentClient(path=CHROMA_PERSIST_DIR)
    return _chroma_client


def _get_deepseek() -> OpenAI:
    global _deepseek_client
    if _deepseek_client is None:
        _deepseek_client = OpenAI(
            api_key=DEEPSEEK_API_KEY,
            base_url=DEEPSEEK_BASE_URL,
            timeout=httpx.Timeout(DEEPSEEK_TIMEOUT_SECONDS, connect=10.0),
            max_retries=2,
        )
    return _deepseek_client


# ── Embedding Helper ─────────────────────────────────────────────

def _embed_texts(texts: List[str], input_type: str = "document") -> List[List[float]]:
    """Embed texts using Voyage AI."""
    if not texts:
        return []
    client = _get_voyage()
    result = client.embed(texts, model=VOYAGE_MODEL, input_type=input_type)
    return result.embeddings


# ── Schedule Data Indexing ───────────────────────────────────────

def _build_activity_doc(act: Activity, deps_in: List[Dependency], deps_out: List[Dependency]) -> str:
    """Build a compact text document for a single activity."""
    parts = [f"{act.code}: {act.name} | dur={act.duration}d | {act.status}"]

    if act.isCritical:
        parts.append("CRITICAL")
    if act.totalFloat is not None:
        parts.append(f"TF={act.totalFloat}d")
    if act.earlyStart:
        parts.append(f"ES={act.earlyStart.isoformat()}")
    if act.earlyFinish:
        parts.append(f"EF={act.earlyFinish.isoformat()}")
    if act.actualStart:
        parts.append(f"AS={act.actualStart.isoformat()}")
    if act.actualFinish:
        parts.append(f"AF={act.actualFinish.isoformat()}")
    if act.percentComplete:
        parts.append(f"{act.percentComplete}%")

    if deps_in:
        preds = ", ".join(f"{d.predecessor.code}({d.type}{'+' + str(d.lagDays) + 'd' if d.lagDays else ''})" for d in deps_in[:5])
        parts.append(f"pred=[{preds}]")
    if deps_out:
        succs = ", ".join(f"{d.successor.code}({d.type})" for d in deps_out[:5])
        parts.append(f"succ=[{succs}]")

    return " | ".join(parts)


def _build_delay_event_doc(ev: DelayEvent, affected_codes: List[str]) -> str:
    """Build a compact text document for a delay event."""
    parts = [
        f"DELAY: {ev.name}",
        f"{ev.delayType} | {ev.responsibility} | {ev.category}",
        f"start={ev.startDate.isoformat() if ev.startDate else 'N/A'} dur={ev.durationDays}d status={ev.status}",
    ]
    if ev.description:
        parts.append(ev.description[:200])
    if affected_codes:
        parts.append(f"affects: {', '.join(affected_codes[:10])}")
    return " | ".join(parts)


def _build_project_summary(session: Session, project_id: str) -> str:
    """Build a summary document for the project."""
    project = session.query(Project).filter(Project.id == project_id).first()
    if not project:
        return ""

    activities = session.query(Activity).filter(Activity.projectId == project_id).all()
    total = len(activities)
    critical = sum(1 for a in activities if a.isCritical)
    completed = sum(1 for a in activities if a.status == "COMPLETE")
    in_progress = sum(1 for a in activities if a.status == "IN_PROGRESS")

    earliest_start = min((a.earlyStart for a in activities if a.earlyStart), default=None)
    latest_finish = max((a.earlyFinish for a in activities if a.earlyFinish), default=None)

    delay_events = session.query(DelayEvent).filter(DelayEvent.projectId == project_id).all()

    lines = [
        f"PROJECT: {project.name} | {project.status}",
        f"Start: {project.startDate.isoformat() if project.startDate else 'N/A'}",
        f"Activities: {total} total, {critical} critical, {completed} complete, {in_progress} in-progress, {total - completed - in_progress} not-started",
        f"Span: {earliest_start.isoformat() if earliest_start else 'N/A'} to {latest_finish.isoformat() if latest_finish else 'N/A'}",
        f"Delay Events: {len(delay_events)}",
    ]

    floats = [a.totalFloat for a in activities if a.totalFloat is not None]
    if floats:
        zero_float = sum(1 for f in floats if f <= 0)
        lines.append(f"Float: min={min(floats)}d max={max(floats)}d avg={sum(floats)/len(floats):.0f}d zero_float={zero_float}")

    return "\n".join(lines)


def index_project(project_id: str) -> dict:
    """Index all schedule data for a project into ChromaDB."""
    t0 = time.time()
    factory = postgres_session_factory()
    session = factory()

    try:
        collection_name = f"schedule_{project_id.replace('-', '_')}"
        chroma = _get_chroma()

        # Delete existing collection if it exists
        try:
            chroma.delete_collection(collection_name)
        except Exception:
            pass

        collection = chroma.create_collection(
            name=collection_name,
            metadata={"hnsw:space": "cosine"},
        )

        # Load data
        activities = session.query(Activity).filter(Activity.projectId == project_id).all()
        act_map = {a.id: a for a in activities}
        act_ids = set(act_map.keys())

        dependencies = (
            session.query(Dependency)
            .filter(Dependency.predecessorId.in_(act_ids) | Dependency.successorId.in_(act_ids))
            .all()
        )

        # Build dependency maps
        deps_in: Dict[str, List[Dependency]] = {aid: [] for aid in act_ids}
        deps_out: Dict[str, List[Dependency]] = {aid: [] for aid in act_ids}
        for d in dependencies:
            if d.successorId in deps_in:
                deps_in[d.successorId].append(d)
            if d.predecessorId in deps_out:
                deps_out[d.predecessorId].append(d)

        # Build documents
        documents = []
        ids = []
        metadatas = []

        # Project summary
        summary = _build_project_summary(session, project_id)
        if summary:
            documents.append(summary)
            ids.append(f"project_{project_id}")
            metadatas.append({"type": "project_summary", "projectId": project_id})

        # Activities
        for act in activities:
            doc = _build_activity_doc(act, deps_in.get(act.id, []), deps_out.get(act.id, []))
            documents.append(doc)
            ids.append(f"activity_{act.id}")
            metadatas.append({
                "type": "activity",
                "activityId": act.id,
                "code": act.code,
                "isCritical": str(act.isCritical or False),
                "status": act.status or "NOT_STARTED",
                "totalFloat": str(act.totalFloat or 0),
            })

        # Delay events
        delay_events = session.query(DelayEvent).filter(DelayEvent.projectId == project_id).all()
        for ev in delay_events:
            affected = session.query(DelayEventActivity).filter(
                DelayEventActivity.delayEventId == ev.id
            ).all()
            affected_codes = [act_map[a.activityId].code for a in affected if a.activityId in act_map]
            doc = _build_delay_event_doc(ev, affected_codes)
            documents.append(doc)
            ids.append(f"delay_{ev.id}")
            metadatas.append({
                "type": "delay_event",
                "delayEventId": ev.id,
                "responsibility": ev.responsibility or "EMPLOYER",
            })

        # Embed and store in larger batches for speed
        batch_size = 128
        total_indexed = 0
        for i in range(0, len(documents), batch_size):
            batch_docs = documents[i:i + batch_size]
            batch_ids = ids[i:i + batch_size]
            batch_meta = metadatas[i:i + batch_size]
            embeddings = _embed_texts(batch_docs, input_type="document")
            collection.add(
                documents=batch_docs,
                embeddings=embeddings,
                ids=batch_ids,
                metadatas=batch_meta,
            )
            total_indexed += len(batch_docs)
            logger.info(f"Indexed {total_indexed}/{len(documents)} documents")

        elapsed = time.time() - t0
        logger.info(f"Indexing complete: {total_indexed} docs in {elapsed:.1f}s")

        return {
            "project_id": project_id,
            "collection": collection_name,
            "total_indexed": total_indexed,
            "activities": len(activities),
            "delay_events": len(delay_events),
            "elapsed_seconds": round(elapsed, 1),
        }
    finally:
        session.close()


def retrieve(project_id: str, query: str, top_k: int = 10) -> List[dict]:
    """Retrieve relevant schedule context using Voyage embed + Chroma.

    Skips reranking for speed — cosine similarity from Chroma is good enough.
    Each call = 1 Voyage API call (embed query).
    """
    collection_name = f"schedule_{project_id.replace('-', '_')}"
    chroma = _get_chroma()

    try:
        collection = chroma.get_collection(collection_name)
    except Exception:
        # Collection doesn't exist — index first
        index_project(project_id)
        collection = chroma.get_collection(collection_name)

    count = collection.count()
    if count == 0:
        return []

    # Embed query
    query_embedding = _embed_texts([query], input_type="query")[0]

    # Retrieve directly from Chroma — no reranking needed
    n_results = min(top_k, count)
    results = collection.query(
        query_embeddings=[query_embedding],
        n_results=n_results,
        include=["documents", "metadatas", "distances"],
    )

    if not results["documents"] or not results["documents"][0]:
        return []

    candidate_docs = results["documents"][0]
    candidate_metas = results["metadatas"][0] if results["metadatas"] else [{}] * len(candidate_docs)
    candidate_distances = results["distances"][0] if results["distances"] else [0.0] * len(candidate_docs)

    output = []
    for i, doc in enumerate(candidate_docs):
        output.append({
            "document": doc,
            "metadata": candidate_metas[i],
            "chroma_distance": candidate_distances[i],
        })

    return output


def chat(
    project_id: str,
    messages: List[dict],
    stream: bool = False,
) -> dict | str:
    """Chat about the schedule using DeepSeek with RAG context.

    Pipeline per message: 1 Voyage embed (query) + 1 DeepSeek LLM call.
    """
    # Get the latest user message for retrieval
    user_messages = [m for m in messages if m["role"] == "user"]
    if not user_messages:
        return {"role": "assistant", "content": "Please ask a question about your schedule."}

    latest_query = user_messages[-1]["content"]

    # Retrieve relevant context (top 8 docs — keep context small for speed)
    context_docs = retrieve(project_id, latest_query, top_k=8)
    context_text = "\n\n---\n\n".join(d["document"] for d in context_docs)

    system_prompt = f"""You are SchedulePro AI, an expert construction schedule analyst.
Expertise: CPM scheduling, SCL Protocol TIA, EOT claims (FIDIC/NEC), Malmaison concurrent delay, float analysis.

PROJECT DATA:
{context_text}

RESPONSE FORMAT (MANDATORY):
- Always respond in **concise, structured bullet points** — never long paragraphs
- Use **markdown tables** for any comparative data, activity lists, delay summaries, or float analysis
- Use **bold** for key values: dates, durations, activity codes, EOT amounts
- Start with a 1-2 sentence **Executive Summary** in bold
- Group analysis under clear **## Section Headers**
- Keep total response under 400 words unless the user asks for detail
- Reference specific activity codes (e.g., **A1030**) and float values

ANALYSIS RULES:
- Reference specific activity codes and their float
- Explain critical path impact
- Apply SCL Protocol for delay categorization
- Distinguish employer / contractor / neutral delays
- Apply Malmaison concurrent delay rules
- If data is insufficient, say so clearly"""

    deepseek = _get_deepseek()

    full_messages = [{"role": "system", "content": system_prompt}]
    full_messages.extend(messages)

    # Thinking disabled: fast streaming, no think phase. Default is
    # thinking ENABLED, which would burn the token budget on internal
    # reasoning before any visible text streams.
    if stream:
        response = deepseek.chat.completions.create(
            model=DEEPSEEK_MODEL,
            messages=full_messages,
            stream=True,
            temperature=0.3,
            max_tokens=1500,
            extra_body={"thinking": {"type": "disabled"}},
        )
        return response  # Returns a stream object
    else:
        response = deepseek.chat.completions.create(
            model=DEEPSEEK_MODEL,
            messages=full_messages,
            temperature=0.3,
            max_tokens=1500,
            extra_body={"thinking": {"type": "disabled"}},
        )
        return {
            "role": "assistant",
            "content": response.choices[0].message.content,
        }

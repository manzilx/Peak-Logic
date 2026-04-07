"""RAG service: Voyage embedder → Chroma vector store → reranker → Grok.

Universal AI config:
  LLM:      Grok xAI (GROK_MODEL env, default grok-3-fast)
  Embedder: Voyage voyage-3-lite  (16M TPM — cheapest, highest throughput)
  Reranker: Voyage rerank-2-lite  (4M TPM — cheapest)
  Vector:   ChromaDB (persistent, cosine similarity)
"""

from __future__ import annotations

import os
import json
import logging
from datetime import date
from typing import Dict, List, Optional

import chromadb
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

# ── Config ────────────────────────────────────────────────────────

VOYAGE_API_KEY = os.environ.get("VOYAGE_API_KEY", "")
VOYAGE_MODEL = os.environ.get("VOYAGE_EMBED_MODEL", "voyage-3-lite")
VOYAGE_RERANK_MODEL = os.environ.get("VOYAGE_RERANK_MODEL", "rerank-2-lite")

XAI_API_KEY = os.environ.get("XAI_API_KEY", "")
XAI_BASE_URL = os.environ.get("XAI_BASE_URL", "https://api.x.ai/v1")
GROK_MODEL = os.environ.get("GROK_MODEL", "grok-3-fast")

CHROMA_PERSIST_DIR = os.environ.get(
    "CHROMA_PERSIST_DIR",
    os.path.join(os.path.dirname(__file__), "..", "..", "chroma_data"),
)

# ── Clients (lazy init) ──────────────────────────────────────────

_voyage_client: Optional[voyageai.Client] = None
_chroma_client: Optional[chromadb.PersistentClient] = None
_xai_client: Optional[OpenAI] = None


def _get_voyage() -> voyageai.Client:
    global _voyage_client
    if _voyage_client is None:
        _voyage_client = voyageai.Client(api_key=VOYAGE_API_KEY)
    return _voyage_client


def _get_chroma() -> chromadb.PersistentClient:
    global _chroma_client
    if _chroma_client is None:
        _chroma_client = chromadb.PersistentClient(path=CHROMA_PERSIST_DIR)
    return _chroma_client


def _get_xai() -> OpenAI:
    global _xai_client
    if _xai_client is None:
        _xai_client = OpenAI(api_key=XAI_API_KEY, base_url=XAI_BASE_URL)
    return _xai_client


# ── Embedding Helper ─────────────────────────────────────────────

def _embed_texts(texts: List[str], input_type: str = "document") -> List[List[float]]:
    """Embed texts using Voyage AI."""
    if not texts:
        return []
    client = _get_voyage()
    result = client.embed(texts, model=VOYAGE_MODEL, input_type=input_type)
    return result.embeddings


def _rerank(query: str, documents: List[str], top_k: int = 10) -> List[dict]:
    """Rerank documents using Voyage AI reranker."""
    if not documents:
        return []
    client = _get_voyage()
    result = client.rerank(
        query=query,
        documents=documents,
        model=VOYAGE_RERANK_MODEL,
        top_k=min(top_k, len(documents)),
    )
    return [{"index": r.index, "score": r.relevance_score} for r in result.results]


# ── Schedule Data Indexing ───────────────────────────────────────

def _build_activity_doc(act: Activity, deps_in: List[Dependency], deps_out: List[Dependency]) -> str:
    """Build a rich text document for a single activity."""
    lines = [
        f"Activity {act.code}: {act.name}",
        f"Duration: {act.duration} working days",
        f"Status: {act.status}",
        f"Type: {act.activityType or 'TASK'}",
    ]

    if act.earlyStart:
        lines.append(f"Early Start: {act.earlyStart.isoformat()}")
    if act.earlyFinish:
        lines.append(f"Early Finish: {act.earlyFinish.isoformat()}")
    if act.lateStart:
        lines.append(f"Late Start: {act.lateStart.isoformat()}")
    if act.lateFinish:
        lines.append(f"Late Finish: {act.lateFinish.isoformat()}")
    if act.totalFloat is not None:
        lines.append(f"Total Float: {act.totalFloat} days")
    if act.freeFloat is not None:
        lines.append(f"Free Float: {act.freeFloat} days")
    if act.isCritical:
        lines.append("CRITICAL PATH ACTIVITY")
    if act.plannedStart:
        lines.append(f"Planned Start: {act.plannedStart.isoformat()}")
    if act.plannedFinish:
        lines.append(f"Planned Finish: {act.plannedFinish.isoformat()}")
    if act.actualStart:
        lines.append(f"Actual Start: {act.actualStart.isoformat()}")
    if act.actualFinish:
        lines.append(f"Actual Finish: {act.actualFinish.isoformat()}")
    if act.percentComplete:
        lines.append(f"Percent Complete: {act.percentComplete}%")

    if deps_in:
        pred_strs = []
        for d in deps_in:
            pred_strs.append(f"{d.predecessor.code} ({d.type}, lag={d.lagDays or 0}d)")
        lines.append(f"Predecessors: {', '.join(pred_strs)}")

    if deps_out:
        succ_strs = []
        for d in deps_out:
            succ_strs.append(f"{d.successor.code} ({d.type}, lag={d.lagDays or 0}d)")
        lines.append(f"Successors: {', '.join(succ_strs)}")

    return "\n".join(lines)


def _build_delay_event_doc(ev: DelayEvent, affected_codes: List[str]) -> str:
    """Build a rich text document for a delay event."""
    lines = [
        f"Delay Event: {ev.name}",
        f"Description: {ev.description or 'N/A'}",
        f"Type: {ev.delayType}",
        f"Responsibility: {ev.responsibility}",
        f"Category: {ev.category}",
        f"Start Date: {ev.startDate.isoformat() if ev.startDate else 'N/A'}",
        f"Duration: {ev.durationDays} working days",
        f"Status: {ev.status}",
    ]
    if affected_codes:
        lines.append(f"Affected Activities: {', '.join(affected_codes)}")
    return "\n".join(lines)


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
        f"Project: {project.name}",
        f"Status: {project.status}",
        f"Start Date: {project.startDate.isoformat() if project.startDate else 'N/A'}",
        f"Total Activities: {total}",
        f"Critical Path Activities: {critical}",
        f"Completed: {completed}, In Progress: {in_progress}, Not Started: {total - completed - in_progress}",
        f"Earliest Activity Start: {earliest_start.isoformat() if earliest_start else 'N/A'}",
        f"Latest Activity Finish: {latest_finish.isoformat() if latest_finish else 'N/A'}",
        f"Total Delay Events: {len(delay_events)}",
    ]

    if delay_events:
        employer_delays = [e for e in delay_events if e.responsibility == "EMPLOYER"]
        contractor_delays = [e for e in delay_events if e.responsibility == "CONTRACTOR"]
        lines.append(f"Employer Delay Events: {len(employer_delays)}")
        lines.append(f"Contractor Delay Events: {len(contractor_delays)}")

    # Float distribution
    floats = [a.totalFloat for a in activities if a.totalFloat is not None]
    if floats:
        lines.append(f"Float Range: {min(floats)}d to {max(floats)}d")
        avg_float = sum(floats) / len(floats)
        lines.append(f"Average Float: {avg_float:.1f}d")
        zero_float = sum(1 for f in floats if f <= 0)
        lines.append(f"Activities with Zero/Negative Float: {zero_float}")

    return "\n".join(lines)


def index_project(project_id: str) -> dict:
    """Index all schedule data for a project into ChromaDB."""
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

        # Embed and store in batches
        batch_size = 50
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

        return {
            "project_id": project_id,
            "collection": collection_name,
            "total_indexed": total_indexed,
            "activities": len(activities),
            "delay_events": len(delay_events),
        }
    finally:
        session.close()


def retrieve(project_id: str, query: str, top_k: int = 20) -> List[dict]:
    """Retrieve relevant schedule context for a query using Voyage + Chroma + reranker."""
    collection_name = f"schedule_{project_id.replace('-', '_')}"
    chroma = _get_chroma()

    try:
        collection = chroma.get_collection(collection_name)
    except Exception:
        # Collection doesn't exist — index first
        index_project(project_id)
        collection = chroma.get_collection(collection_name)

    # Embed query
    query_embedding = _embed_texts([query], input_type="query")[0]

    # Retrieve candidates from Chroma (fetch more than top_k for reranking)
    candidates_k = min(top_k * 3, collection.count())
    if candidates_k == 0:
        return []

    results = collection.query(
        query_embeddings=[query_embedding],
        n_results=candidates_k,
        include=["documents", "metadatas", "distances"],
    )

    if not results["documents"] or not results["documents"][0]:
        return []

    candidate_docs = results["documents"][0]
    candidate_metas = results["metadatas"][0] if results["metadatas"] else [{}] * len(candidate_docs)
    candidate_distances = results["distances"][0] if results["distances"] else [0.0] * len(candidate_docs)

    # Rerank with Voyage
    reranked = _rerank(query, candidate_docs, top_k=top_k)

    output = []
    for r in reranked:
        idx = r["index"]
        output.append({
            "document": candidate_docs[idx],
            "metadata": candidate_metas[idx],
            "rerank_score": r["score"],
            "chroma_distance": candidate_distances[idx],
        })

    return output


def chat(
    project_id: str,
    messages: List[dict],
    stream: bool = False,
) -> dict | str:
    """Chat about the schedule using Grok 4.1 with RAG context.

    messages: [{"role": "user"|"assistant", "content": "..."}]
    """
    # Get the latest user message for retrieval
    user_messages = [m for m in messages if m["role"] == "user"]
    if not user_messages:
        return {"role": "assistant", "content": "Please ask a question about your schedule."}

    latest_query = user_messages[-1]["content"]

    # Retrieve relevant context
    context_docs = retrieve(project_id, latest_query, top_k=15)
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

TABLE FORMAT EXAMPLE:
| Event | Type | Duration | Impact | EOT |
|-------|------|----------|--------|-----|
| Late Design | Employer | 10d | +10d | 10d |

ANALYSIS RULES:
- Reference specific activity codes and their float
- Explain critical path impact
- Apply SCL Protocol for delay categorization
- Distinguish employer / contractor / neutral delays
- Apply Malmaison concurrent delay rules
- If data is insufficient, say so clearly"""

    xai = _get_xai()

    full_messages = [{"role": "system", "content": system_prompt}]
    full_messages.extend(messages)

    if stream:
        # Return a streaming response (generator)
        response = xai.chat.completions.create(
            model=GROK_MODEL,
            messages=full_messages,
            stream=True,
            temperature=0.3,
            max_tokens=2000,
        )
        return response  # Returns a stream object
    else:
        response = xai.chat.completions.create(
            model=GROK_MODEL,
            messages=full_messages,
            temperature=0.3,
            max_tokens=2000,
        )
        return {
            "role": "assistant",
            "content": response.choices[0].message.content,
        }

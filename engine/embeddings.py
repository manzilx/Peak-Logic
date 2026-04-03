"""Voyage AI embeddings + ChromaDB vector store + reranking.

Architecture:
  - ChromaDB: persistent vector store for activity embeddings
  - Voyage AI: embedding model (voyage-3-lite) + reranker (rerank-2-lite)
  - Hybrid scoring: semantic retrieval + heuristic signals (dates, criticality, fan-out)

ChromaDB stores embeddings persistently in ./chroma_db/ — survives restarts.
Each project gets its own ChromaDB collection with metadata filtering.

Usage:
    from engine.embeddings import semantic_suggest_activities
    results = semantic_suggest_activities(session, project_id, delay_name, ...)
"""

import os
import hashlib
import time
from datetime import date, timedelta
from collections import defaultdict
from typing import Dict, List, Optional, Tuple

import numpy as np
from sqlalchemy.orm import Session

from db.models import Activity, Dependency, WBSNode


# ── Voyage AI Client ────────────────────────────────────────────────────

_voyage_client = None


def _load_env_key(key_name: str) -> str:
    """Load API key from environment or .env file."""
    val = os.environ.get(key_name, "")
    if val:
        return val
    env_path = os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
        ".env",
    )
    if os.path.exists(env_path):
        with open(env_path) as f:
            for line in f:
                line = line.strip()
                if line.startswith(f"{key_name}="):
                    return line.split("=", 1)[1].strip().strip('"').strip("'")
    return ""


def _get_voyage_client():
    """Lazy-init Voyage AI client."""
    global _voyage_client
    if _voyage_client is None:
        import voyageai
        api_key = _load_env_key("VOYAGE_API_KEY")
        if not api_key:
            raise ValueError("VOYAGE_API_KEY not set. Add it to .env.")
        _voyage_client = voyageai.Client(api_key=api_key)
    return _voyage_client


# ── ChromaDB Vector Store ───────────────────────────────────────────────

_chroma_client = None
CHROMA_DB_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "chroma_db",
)


def _get_chroma_client():
    """Lazy-init persistent ChromaDB client."""
    global _chroma_client
    if _chroma_client is None:
        import chromadb
        _chroma_client = chromadb.PersistentClient(path=CHROMA_DB_PATH)
    return _chroma_client


def _get_collection(project_id: int):
    """Get or create a ChromaDB collection for a project."""
    client = _get_chroma_client()
    collection_name = f"project_{project_id}_activities"
    return client.get_or_create_collection(
        name=collection_name,
        metadata={"hnsw:space": "cosine"},  # cosine similarity
    )


# ── Activity Text Building ──────────────────────────────────────────────

def _text_hash(text: str) -> str:
    """Hash activity text for cache invalidation."""
    return hashlib.md5(text.encode()).hexdigest()[:16]


def _build_activity_text(act, wbs_path: str) -> str:
    """Build rich text for embedding — code + name + WBS + description."""
    parts = []
    if act.activity_code:
        parts.append(act.activity_code)
    parts.append(act.name)
    if wbs_path:
        parts.append(f"WBS: {wbs_path}")
    if hasattr(act, 'description') and act.description:
        parts.append(act.description)
    return " | ".join(parts)


def _build_wbs_paths(session: Session, project_id: int) -> Dict[int, str]:
    """Build WBS path map for all nodes in a project."""
    wbs_nodes = session.query(WBSNode).filter(WBSNode.project_id == project_id).all()
    wbs_map = {n.id: n for n in wbs_nodes}
    cache = {}

    def _path(wbs_id):
        if wbs_id in cache:
            return cache[wbs_id]
        parts = []
        node = wbs_map.get(wbs_id)
        while node:
            parts.append(node.name)
            node = wbs_map.get(node.parent_id) if node.parent_id else None
        path = " > ".join(reversed(parts))
        cache[wbs_id] = path
        return path

    for n in wbs_nodes:
        _path(n.id)
    return cache


# ── Sync Activities to ChromaDB ─────────────────────────────────────────

def sync_project_embeddings(
    session: Session,
    project_id: int,
    model: str = "voyage-3-lite",
    batch_size: int = 128,
    force_refresh: bool = False,
) -> int:
    """Sync all project activities into ChromaDB.

    - Computes embeddings via Voyage AI for new/changed activities
    - Stores in ChromaDB with rich metadata for filtering
    - Skips unchanged activities (hash-based cache invalidation)

    Returns: number of activities embedded (0 if all cached).
    """
    collection = _get_collection(project_id)

    # Load activities
    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .all()
    )
    if not activities:
        return 0

    wbs_paths = _build_wbs_paths(session, project_id)

    # Build text + metadata for each activity
    act_data = []
    for act in activities:
        wbs_path = wbs_paths.get(act.wbs_id, "")
        text = _build_activity_text(act, wbs_path)
        thash = _text_hash(text)

        es = act.early_start or act.planned_start
        ef = act.early_finish or act.planned_finish

        act_data.append({
            "id": str(act.id),
            "text": text,
            "hash": thash,
            "metadata": {
                "activity_id": act.id,
                "activity_code": act.activity_code or "",
                "name": act.name,
                "wbs_path": wbs_path,
                "is_critical": act.is_critical or False,
                "duration": act.duration or 0,
                "total_float": act.total_float or 0,
                "early_start": es.isoformat() if es else "",
                "early_finish": ef.isoformat() if ef else "",
                "text_hash": thash,
            },
        })

    if force_refresh:
        # Delete all and re-embed
        try:
            existing = collection.get()
            if existing["ids"]:
                collection.delete(ids=existing["ids"])
        except Exception:
            pass
        needs_embedding = act_data
    else:
        # Check which activities need re-embedding
        existing_ids = set()
        existing_hashes = {}
        try:
            existing = collection.get(include=["metadatas"])
            for eid, meta in zip(existing["ids"], existing["metadatas"]):
                existing_ids.add(eid)
                existing_hashes[eid] = meta.get("text_hash", "")
        except Exception:
            pass

        needs_embedding = []
        for ad in act_data:
            if ad["id"] not in existing_ids or existing_hashes.get(ad["id"]) != ad["hash"]:
                needs_embedding.append(ad)

        # Remove stale entries (activities deleted from project)
        current_ids = {ad["id"] for ad in act_data}
        stale_ids = [eid for eid in existing_ids if eid not in current_ids]
        if stale_ids:
            collection.delete(ids=stale_ids)

    if not needs_embedding:
        return 0

    # Batch embed with Voyage
    client = _get_voyage_client()
    texts = [ad["text"] for ad in needs_embedding]
    ids = [ad["id"] for ad in needs_embedding]
    metadatas = [ad["metadata"] for ad in needs_embedding]

    all_embeddings = []
    for i in range(0, len(texts), batch_size):
        batch_texts = texts[i:i + batch_size]
        result = client.embed(batch_texts, model=model, input_type="document")
        all_embeddings.extend(result.embeddings)

    # Upsert into ChromaDB
    collection.upsert(
        ids=ids,
        embeddings=all_embeddings,
        metadatas=metadatas,
        documents=texts,
    )

    return len(needs_embedding)


# ── Semantic Search via ChromaDB ────────────────────────────────────────

def semantic_search(
    session: Session,
    project_id: int,
    query: str,
    top_k: int = 30,
    model: str = "voyage-3-lite",
    where_filter: Optional[dict] = None,
) -> List[Tuple[int, float, dict]]:
    """Semantic search using ChromaDB's built-in ANN.

    Returns: [(activity_id, similarity_score, metadata), ...] sorted desc.
    """
    # Ensure embeddings are synced
    sync_project_embeddings(session, project_id, model=model)

    collection = _get_collection(project_id)

    # Embed the query
    client = _get_voyage_client()
    result = client.embed([query], model=model, input_type="query")
    query_embedding = result.embeddings[0]

    # Query ChromaDB
    query_params = {
        "query_embeddings": [query_embedding],
        "n_results": min(top_k, collection.count()),
        "include": ["metadatas", "distances", "documents"],
    }
    if where_filter:
        query_params["where"] = where_filter

    results = collection.query(**query_params)

    # ChromaDB returns cosine distances (0 = identical, 2 = opposite)
    # Convert to similarity: 1 - (distance / 2)
    output = []
    if results["ids"] and results["ids"][0]:
        for rid, dist, meta in zip(
            results["ids"][0],
            results["distances"][0],
            results["metadatas"][0],
        ):
            similarity = 1.0 - (dist / 2.0)  # cosine distance → similarity
            output.append((meta["activity_id"], similarity, meta))

    return output


# ── Reranking ───────────────────────────────────────────────────────────

def rerank_activities(
    session: Session,
    query: str,
    candidates: List[Tuple[int, float, dict]],
    project_id: int,
    top_k: int = 15,
    model: str = "rerank-2-lite",
) -> List[Tuple[int, float, dict]]:
    """Rerank candidates using Voyage reranker for precision.

    Takes ChromaDB search results and refines ordering.
    Returns: [(activity_id, relevance_score, metadata), ...] sorted desc.
    """
    if not candidates:
        return []

    # Build documents for reranking
    act_ids = [c[0] for c in candidates]
    activities = session.query(Activity).filter(Activity.id.in_(act_ids)).all()
    act_map = {a.id: a for a in activities}
    wbs_paths = _build_wbs_paths(session, project_id)

    documents = []
    ordered = []
    for aid, sim, meta in candidates:
        act = act_map.get(aid)
        if act:
            text = _build_activity_text(act, wbs_paths.get(act.wbs_id, ""))
            documents.append(text)
            ordered.append((aid, sim, meta))

    if not documents:
        return []

    client = _get_voyage_client()
    reranking = client.rerank(
        query=query,
        documents=documents,
        model=model,
        top_k=min(top_k, len(documents)),
    )

    results = []
    for item in reranking.results:
        aid, sim, meta = ordered[item.index]
        results.append((aid, item.relevance_score, meta))

    return results


# ── Category Expansion ──────────────────────────────────────────────────

_CATEGORY_EXPANSIONS = {
    "access": "site access mobilization possession handover clearing road gate security",
    "design": "engineering drawing design approval review specification IFC structural civil mechanical electrical",
    "weather": "rain flood monsoon wind storm outdoor civil foundation excavation concrete pour",
    "variation": "scope change variation additional modification redesign revised new added",
    "rfi": "request for information clarification query response approval review submittal",
    "material": "delivery procurement material equipment supply fabrication manufacture shipping receipt inspection",
    "subcontractor": "subcontractor specialist installation commissioning testing erection welding painting insulation",
    "permit": "permit license approval authority regulatory consent clearance certificate NOC",
    "other": "",
}


# ── Main Public API ─────────────────────────────────────────────────────

def semantic_suggest_activities(
    session: Session,
    project_id: int,
    delay_name: str,
    delay_description: str = "",
    delay_category: str = "other",
    delay_start: Optional[date] = None,
    delay_duration: int = 0,
    delay_type: str = "duration_extension",
    top_n: int = 10,
    embedding_model: str = "voyage-3-lite",
    rerank_model: str = "rerank-2-lite",
) -> List[dict]:
    """AI-powered activity suggestion: ChromaDB + Voyage + heuristics.

    Pipeline:
      1. Build enriched query from delay name + description + category
      2. ChromaDB ANN search → top 30 candidates
      3. Voyage reranker → refine top 15
      4. Heuristic boost: date overlap, criticality, fan-out
      5. Return final ranked list

    Returns: [{activity_id, activity_code, name, score, reasons, ...}, ...]
    """
    # Step 1: Build enriched query
    query_parts = [delay_name]
    if delay_description:
        query_parts.append(delay_description)
    cat_expansion = _CATEGORY_EXPANSIONS.get(delay_category, "")
    if cat_expansion:
        query_parts.append(cat_expansion)
    enriched_query = " | ".join(query_parts)

    # Step 2: ChromaDB semantic search
    sem_results = semantic_search(
        session, project_id, enriched_query,
        top_k=30, model=embedding_model,
    )
    if not sem_results:
        return []

    sem_scores = {aid: sim for aid, sim, _ in sem_results}

    # Step 3: Rerank
    rerank_query = f"Delay event: {delay_name}"
    if delay_description:
        rerank_query += f". {delay_description}"
    rerank_query += f". Category: {delay_category}. Type: {delay_type.replace('_', ' ')}."

    reranked = rerank_activities(
        session, rerank_query, sem_results, project_id,
        top_k=15, model=rerank_model,
    )
    rerank_scores = {aid: score for aid, score, _ in reranked}
    final_candidates = reranked if reranked else sem_results[:15]

    # Step 4: Load details + heuristic signals
    final_ids = [aid for aid, _, _ in final_candidates]
    activities = session.query(Activity).filter(Activity.id.in_(final_ids)).all()
    act_map = {a.id: a for a in activities}
    wbs_paths = _build_wbs_paths(session, project_id)

    # Fan-out
    deps = session.query(Dependency).filter(Dependency.predecessor_id.in_(final_ids)).all()
    succ_count: Dict[int, int] = defaultdict(int)
    for d in deps:
        succ_count[d.predecessor_id] += 1

    # Delay window
    delay_end = None
    if delay_start and delay_duration > 0:
        delay_end = delay_start + timedelta(days=int(delay_duration * 1.5))

    # Step 5: Compute hybrid scores
    scored = []
    for aid, _, meta in final_candidates:
        act = act_map.get(aid)
        if not act:
            continue

        reasons = []
        ss = sem_scores.get(aid, 0)
        rr = rerank_scores.get(aid, 0)

        # Semantic (0-40)
        sem_pts = ss * 40
        reasons.append(f"Semantic match ({ss:.0%})")

        # Reranker (0-40)
        rerank_pts = rr * 40
        if rr > 0:
            reasons.append(f"Reranker relevance ({rr:.0%})")

        # Date overlap (0-15)
        date_pts = 0
        if delay_start and delay_end:
            es = act.early_start or act.planned_start
            ef = act.early_finish or act.planned_finish
            if es and ef and es <= delay_end and delay_start <= ef:
                overlap_start = max(es, delay_start)
                overlap_end = min(ef, delay_end)
                overlap_days = max(0, (overlap_end - overlap_start).days + 1)
                act_dur = max(1, (ef - es).days + 1)
                date_pts = min(overlap_days / act_dur, 1.0) * 15
                reasons.append(f"Active during delay ({overlap_days}d overlap)")

        # Criticality (0-10)
        crit_pts = 10 if act.is_critical else 0
        if act.is_critical:
            reasons.append("On critical path")

        # Fan-out (0-5)
        fan = succ_count.get(aid, 0)
        fan_pts = min(fan * 1.0, 5) if fan >= 2 else 0
        if fan >= 2:
            reasons.append(f"Fan-out ({fan} successors)")

        # Type penalty
        type_mult = 0.3 if (delay_type == "duration_extension" and (act.duration or 0) == 0) else 1.0

        total = (sem_pts + rerank_pts + date_pts + crit_pts + fan_pts) * type_mult

        scored.append({
            "activity_id": aid,
            "activity_code": act.activity_code,
            "name": act.name,
            "score": round(total, 1),
            "reasons": reasons,
            "wbs_path": wbs_paths.get(act.wbs_id, ""),
            "is_critical": act.is_critical or False,
            "early_start": act.early_start or act.planned_start,
            "early_finish": act.early_finish or act.planned_finish,
            "duration": act.duration,
            "semantic_score": round(ss, 3),
            "rerank_score": round(rr, 3),
        })

    scored.sort(key=lambda x: x["score"], reverse=True)
    return scored[:top_n]


# ── Utilities ───────────────────────────────────────────────────────────

def clear_project_embeddings(session: Session, project_id: int):
    """Clear ChromaDB collection for a project (call after re-import)."""
    try:
        client = _get_chroma_client()
        collection_name = f"project_{project_id}_activities"
        client.delete_collection(collection_name)
    except Exception:
        pass


def get_collection_stats(project_id: int) -> dict:
    """Get ChromaDB collection statistics."""
    try:
        collection = _get_collection(project_id)
        count = collection.count()
        return {"stored_count": count, "collection": f"project_{project_id}_activities"}
    except Exception:
        return {"stored_count": 0, "collection": "N/A"}

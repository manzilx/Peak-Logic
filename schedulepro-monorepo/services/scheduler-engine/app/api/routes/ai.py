"""AI chat + RAG routes for schedule intelligence."""

from __future__ import annotations

import json

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from app.services.rag_service import index_project, retrieve, chat, _get_deepseek, DEEPSEEK_MODEL

router = APIRouter()


def _repair_truncated_json(text: str) -> str | None:
    """Attempt to repair a truncated JSON object by balancing brackets.

    LLMs routinely hit output-token limits mid-array and leave us with
    unbalanced ``{`` / ``[`` / open strings. This walks the text honouring
    string/escape boundaries and appends the matching closers, then trims
    any trailing incomplete element (e.g. half-typed number, dangling
    ``,``). Returns the repaired JSON string, or None if repair isn't
    possible (no opening brace, etc.).
    """
    start = text.find("{")
    if start == -1:
        return None

    # Walk from the first `{`, tracking structural context.
    stack: list[str] = []
    in_string = False
    escape = False
    last_safe = start  # index just after the last completed value/key

    for i in range(start, len(text)):
        ch = text[i]
        if escape:
            escape = False
            continue
        if in_string:
            if ch == "\\":
                escape = True
            elif ch == '"':
                in_string = False
                last_safe = i + 1
            continue
        if ch == '"':
            in_string = True
            continue
        if ch in "{[":
            stack.append(ch)
        elif ch in "}]":
            if stack and ((ch == "}" and stack[-1] == "{") or (ch == "]" and stack[-1] == "[")):
                stack.pop()
                last_safe = i + 1
                if not stack:
                    # Reached the outermost close — whatever follows is trailing
                    # garbage we can drop.
                    return text[start : i + 1]
        elif ch in ",:" or ch.isspace():
            # Structural punctuation — not a value; don't advance last_safe.
            continue
        else:
            # Inside a value (number/literal). Move the safety marker forward
            # so we can cleanly truncate before any half-written trailing value.
            last_safe = i + 1

    # We ran off the end mid-structure. Truncate back to the last safe point,
    # strip any trailing comma/colon/whitespace, then close all open brackets.
    candidate = text[start:last_safe].rstrip(" \t\r\n,:\u00a0")
    if in_string:
        candidate += '"'
    for opener in reversed(stack):
        candidate += "}" if opener == "{" else "]"
    return candidate


def _parse_llm_json(raw: str | None, finish_reason: str | None, endpoint: str) -> dict:
    """Parse a JSON-mode LLM response, tolerating common model quirks.

    The model occasionally emits a short preamble before the JSON object
    (despite ``response_format={"type": "json_object"}``) or hits the
    output cap mid-array. Both produce ``JSONDecodeError`` from a naive
    ``json.loads`` even though the actual JSON is recoverable. This helper:

      1. Tries the raw text first (fast path).
      2. Falls back to substring between first ``{`` and last ``}`` (strips
         reasoning preamble and trailing artefacts).
      3. Falls back to ``_repair_truncated_json`` which balances brackets
         and drops any half-written trailing element.
      4. Raises a 502 with diagnostic detail if all three fail.
    """
    text = (raw or "").strip()
    if not text:
        raise HTTPException(
            status_code=502,
            detail=f"{endpoint}: AI returned empty content (finish={finish_reason}).",
        )

    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass

    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        try:
            return json.loads(text[start : end + 1])
        except json.JSONDecodeError:
            pass

    # Last-ditch: balance unclosed brackets and re-parse.
    repaired = _repair_truncated_json(text)
    if repaired is not None:
        try:
            return json.loads(repaired)
        except json.JSONDecodeError:
            # Repair produced invalid JSON (e.g. truncation happened inside a
            # key rather than inside a value). Try shrinking the repaired
            # string back to progressively earlier comma/brace boundaries
            # and reclose, in case dropping one more partial element lands
            # us on a parseable prefix.
            for boundary in (",", "{", "["):
                cut = repaired.rfind(boundary)
                while cut > 0:
                    prefix = repaired[:cut].rstrip(" \t\r\n,:\u00a0")
                    # Re-balance brackets on the shorter prefix.
                    rebalanced = _repair_truncated_json(prefix)
                    if rebalanced is not None:
                        try:
                            return json.loads(rebalanced)
                        except json.JSONDecodeError:
                            pass
                    cut = repaired.rfind(boundary, 0, cut)
            raise HTTPException(
                status_code=502,
                detail=(
                    f"{endpoint}: AI returned malformed JSON (finish={finish_reason}, "
                    f"len={len(text)}, repaired_len={len(repaired)}): unable to "
                    "recover. Try a smaller activity list or pick activities manually."
                ),
            )

    raise HTTPException(
        status_code=502,
        detail=(
            f"{endpoint}: AI response was not JSON (finish={finish_reason}, "
            f"len={len(text)}). First 120 chars: {text[:120]!r}"
        ),
    )


class IndexRequest(BaseModel):
    project_id: str


class IndexResponse(BaseModel):
    project_id: str
    collection: str
    total_indexed: int
    activities: int
    delay_events: int


class RetrieveRequest(BaseModel):
    project_id: str
    query: str
    top_k: int = 15


class ChatMessage(BaseModel):
    role: str  # "user" | "assistant"
    content: str


class ChatRequest(BaseModel):
    project_id: str
    messages: list[ChatMessage]
    stream: bool = True


class ChatResponse(BaseModel):
    role: str
    content: str


@router.post("/index", response_model=IndexResponse)
def index_endpoint(payload: IndexRequest):
    """Index all schedule data for a project into the vector store."""
    try:
        result = index_project(payload.project_id)
        return IndexResponse(**result)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


@router.post("/retrieve")
def retrieve_endpoint(payload: RetrieveRequest):
    """Retrieve relevant schedule context for a query."""
    try:
        results = retrieve(payload.project_id, payload.query, payload.top_k)
        return {"results": results}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


@router.post("/chat")
def chat_endpoint(payload: ChatRequest):
    """Chat about the schedule with DeepSeek + RAG context."""
    try:
        messages = [{"role": m.role, "content": m.content} for m in payload.messages]

        if payload.stream:
            stream = chat(payload.project_id, messages, stream=True)

            def generate():
                for chunk in stream:
                    if chunk.choices and chunk.choices[0].delta.content:
                        content = chunk.choices[0].delta.content
                        # Escape newlines so they survive SSE line splitting
                        escaped = content.replace("\\", "\\\\").replace("\n", "\\n")
                        yield f"data: {escaped}\n\n"
                yield "data: [DONE]\n\n"

            return StreamingResponse(
                generate(),
                media_type="text/event-stream",
                headers={
                    "Cache-Control": "no-cache",
                    "Connection": "keep-alive",
                },
            )
        else:
            result = chat(payload.project_id, messages, stream=False)
            return ChatResponse(**result)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


class SuggestActivitiesRequest(BaseModel):
    event_name: str
    category: str = ""
    activities: list[dict]  # [{id, code, name}]


class SuggestActivitiesResponse(BaseModel):
    suggested_ids: list[str]
    reasoning: str


@router.post("/suggest-activities", response_model=SuggestActivitiesResponse)
def suggest_activities_endpoint(payload: SuggestActivitiesRequest):
    """Use AI to suggest which activities are most likely affected by a delay event."""
    try:
        # Cap activity list to keep prompt under token limits.
        # Each line is ~80-120 chars, so 800 ≈ 20-30k input tokens — well within the model's context.
        MAX_ACTIVITIES = 800
        truncated_activities = payload.activities[:MAX_ACTIVITIES]
        was_truncated = len(payload.activities) > MAX_ACTIVITIES

        # 1-indexed activity list. The model returns indices (small ints)
        # instead of UUIDs (36 chars each) so the JSON output stays compact
        # — a "select 200 activities" response is ~800 chars vs ~8 KB.
        activity_lines = "\n".join(
            f"{i + 1}. {a.get('code', '?')}: {a.get('name', '?')}"
            for i, a in enumerate(truncated_activities)
        )

        prompt = (
            "You are an expert CPM scheduler for EPC construction projects.\n"
            f"A delay event has occurred: \"{payload.event_name}\" (category: {payload.category}).\n\n"
            "From the numbered activity list below, select the activities that would MOST LIKELY "
            "be directly affected by this delay event. Consider:\n"
            "- Activities whose scope/discipline matches the delay type\n"
            "- Activities on or near the critical path that would be impacted\n"
            "- Predecessor/successor relationships (if an early activity is delayed, "
            "downstream activities in the same discipline are affected)\n\n"
            "Be selective — only pick activities with a clear causal link to this delay.\n"
            "Do NOT select every activity. Typically 5-30 activities are affected.\n\n"
            f"Activity list (1-indexed):\n{activity_lines}\n\n"
            "Respond in JSON with the 1-based index numbers (NOT names or codes):\n"
            '{"suggested_indices": [1, 5, 12], "reasoning": "brief explanation"}'
        )

        deepseek = _get_deepseek()
        response = deepseek.chat.completions.create(
            # Thinking disabled: structured extraction, not deep reasoning.
            # With thinking enabled, the model burns the entire token
            # budget on internal reasoning and returns a truncated stub.
            model=DEEPSEEK_MODEL,
            messages=[{"role": "user", "content": prompt}],
            temperature=0.1,
            # Indices are at most 4 chars each — 2000 tokens covers thousands.
            max_tokens=2000,
            response_format={"type": "json_object"},
            extra_body={"thinking": {"type": "disabled"}},
        )

        result = _parse_llm_json(
            response.choices[0].message.content,
            response.choices[0].finish_reason if response.choices else None,
            "/ai/suggest-activities",
        )

        # Map indices → UUIDs.
        raw_indices = result.get("suggested_indices") or result.get("suggested_ids") or []
        suggested_ids: list[str] = []
        for v in raw_indices:
            try:
                idx = int(v)
            except (TypeError, ValueError):
                # Backwards compat: if the model returned a UUID by mistake
                # and it's in the activity list, accept it.
                if isinstance(v, str) and any(a["id"] == v for a in truncated_activities):
                    suggested_ids.append(v)
                continue
            if 1 <= idx <= len(truncated_activities):
                suggested_ids.append(truncated_activities[idx - 1]["id"])

        reasoning = result.get("reasoning", "")
        if was_truncated:
            reasoning = (
                f"(Note: Analysed first {MAX_ACTIVITIES} of "
                f"{len(payload.activities)} activities.) {reasoning}"
            )

        return SuggestActivitiesResponse(
            suggested_ids=suggested_ids,
            reasoning=reasoning,
        )
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


class IdentifyScopeRequest(BaseModel):
    event_name: str
    category: str = ""
    activities: list[dict]  # [{id, code, name}]


class ScopeOption(BaseModel):
    label: str  # short chip label, e.g. "Location: BOI"
    description: str  # one-line explanation
    activity_ids: list[str]
    activity_count: int


class IdentifyScopeResponse(BaseModel):
    scopes: list[ScopeOption]
    suggests_specific: bool  # true if user should pick a narrow scope (e.g. specific location)
    reasoning: str


@router.post("/identify-delay-scope", response_model=IdentifyScopeResponse)
def identify_delay_scope_endpoint(payload: IdentifyScopeRequest):
    """Use AI to identify scope groupings (locations / disciplines / phases) for a delay event.

    For example, a "Site Access Restriction" event may yield location-based groupings like
    "Location: BOI (45)" and "Entire site (247)", while "Client Suspension" yields project-wide
    groupings like "Entire project" and "Individual activities".

    This runs BEFORE /ai/suggest-activities and lets the user pick which scope chip to apply
    instead of landing on a one-shot AI guess.
    """
    try:
        MAX_ACTIVITIES = 800
        truncated_activities = payload.activities[:MAX_ACTIVITIES]
        was_truncated = len(payload.activities) > MAX_ACTIVITIES

        # 1-indexed list — see /ai/suggest-activities for why we use indices
        # instead of UUIDs (output JSON shrinks ~10x, which matters here
        # because an "Entire site" scope can enumerate hundreds of items).
        activity_lines = "\n".join(
            f"{i + 1}. {a.get('code', '?')}: {a.get('name', '?')}"
            for i, a in enumerate(truncated_activities)
        )

        prompt = (
            "You are an expert CPM scheduler for EPC construction projects.\n"
            f"A delay event has occurred: \"{payload.event_name}\" (category: {payload.category}).\n\n"
            "Your job is to analyze the activity list and group activities into 2-6 useful "
            "SCOPE OPTIONS that the user can choose from to define which activities are affected.\n\n"
            "Scope options depend on the event type:\n"
            "- Location/access events (site access, weather, differing site conditions) → "
            "group by location/area codes inferred from activity codes or names "
            "(e.g. 'Location: BOI', 'Location: DFG', 'Entire site').\n"
            "- Global/contractual events (client suspension, force majeure, late payment) → "
            "offer broad scopes like 'Entire project', 'Critical path only', 'Specific phase'.\n"
            "- Discipline events (RFI, design change, variation order) → group by discipline "
            "inferred from activity codes/names (e.g. 'Civil', 'Mechanical', 'Electrical').\n"
            "- Material/equipment events → group by the affected trade or system.\n\n"
            "ALWAYS include a final 'Individual activities' option (mode='none') so the user "
            "can build their own selection from scratch.\n\n"
            "Set 'suggests_specific' to true when the event type implies a narrow scope "
            "(e.g. a specific location for site access), false for project-wide events.\n\n"
            f"Activity list ({len(truncated_activities)} activities, 1-indexed):\n{activity_lines}\n\n"
            "EACH SCOPE MUST HAVE A `mode` FIELD:\n"
            '- "all"     → include every activity in the list. DO NOT enumerate indices.\n'
            '- "indices" → include only the activities listed in `activity_indices` (1-based).\n'
            '- "none"    → empty selection (user picks manually). Use only for "Individual activities".\n\n'
            "Respond in JSON:\n"
            "{\n"
            '  "scopes": [\n'
            '    {"label": "Location: BOI", "description": "Activities at the BOI site",\n'
            '     "mode": "indices", "activity_indices": [1, 4, 7, 12]},\n'
            '    {"label": "Entire site", "description": "All incomplete activities",\n'
            '     "mode": "all"},\n'
            '    {"label": "Individual activities", "description": "Pick activities manually",\n'
            '     "mode": "none"}\n'
            "  ],\n"
            '  "suggests_specific": true,\n'
            '  "reasoning": "Site access restrictions typically impact a single location; pick the specific site affected."\n'
            "}\n\n"
            "Rules:\n"
            "- For mode='all' DO NOT include activity_indices — it is implicit.\n"
            "- For mode='indices' use only the 1-based numbers from the list above.\n"
            "- Do not return more than 6 scope options.\n"
            "- Order scopes from most specific to least specific, with 'Individual activities' last."
        )

        deepseek = _get_deepseek()
        response = deepseek.chat.completions.create(
            # Thinking disabled: see /ai/suggest-activities for the
            # rationale. With thinking enabled, max_tokens gets consumed
            # entirely by internal reasoning and the visible output is
            # truncated mid-word.
            model=DEEPSEEK_MODEL,
            messages=[{"role": "user", "content": prompt}],
            temperature=0.1,
            # Indices keep output tiny — 4000 covers thousands of indices
            # across all scopes plus labels and reasoning.
            max_tokens=4000,
            response_format={"type": "json_object"},
            extra_body={"thinking": {"type": "disabled"}},
        )

        result = _parse_llm_json(
            response.choices[0].message.content,
            response.choices[0].finish_reason if response.choices else None,
            "/ai/identify-delay-scope",
        )

        # Expand mode → activity_ids. Mode='all' is the key win: the LLM
        # only emits the literal string "all" instead of enumerating every
        # UUID for an "Entire site" scope (the source of every truncation
        # bug we saw). We still accept legacy `activity_indices` /
        # `activity_ids` shapes for forward-compat with prompt drift.
        valid_ids = {a["id"] for a in truncated_activities}
        all_ids = [a["id"] for a in truncated_activities]
        raw_scopes = result.get("scopes", [])
        cleaned: list[ScopeOption] = []
        for s in raw_scopes:
            mode = str(s.get("mode", "")).lower().strip()
            ids: list[str] = []

            if mode == "all":
                ids = list(all_ids)
            elif mode == "none":
                ids = []
            else:
                # mode == "indices" or unspecified — derive from the index list.
                for v in s.get("activity_indices", []):
                    try:
                        idx = int(v)
                    except (TypeError, ValueError):
                        continue
                    if 1 <= idx <= len(truncated_activities):
                        ids.append(truncated_activities[idx - 1]["id"])
                # Legacy fallback: accept activity_ids if present and valid.
                for v in s.get("activity_ids", []):
                    if isinstance(v, str) and v in valid_ids and v not in ids:
                        ids.append(v)

            cleaned.append(
                ScopeOption(
                    label=str(s.get("label", "Scope")).strip() or "Scope",
                    description=str(s.get("description", "")).strip(),
                    activity_ids=ids,
                    activity_count=len(ids),
                )
            )

        reasoning = result.get("reasoning", "")
        if was_truncated:
            reasoning = (
                f"(Note: Analysed first {MAX_ACTIVITIES} of "
                f"{len(payload.activities)} activities.) {reasoning}"
            )

        return IdentifyScopeResponse(
            scopes=cleaned,
            suggests_specific=bool(result.get("suggests_specific", False)),
            reasoning=reasoning,
        )
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


class EnhanceTiaRequest(BaseModel):
    project_id: str
    tia_result: dict


class EnhanceTiaResponse(BaseModel):
    executive_summary: str
    eot_recommendation: str
    risk_assessment: str
    per_event_narratives: list[dict]


@router.post("/enhance-tia", response_model=EnhanceTiaResponse)
def enhance_tia_endpoint(payload: EnhanceTiaRequest):
    """Generate AI-enhanced narratives for TIA results using DeepSeek."""
    try:
        tia_json = json.dumps(payload.tia_result, indent=2, default=str)

        prompt = (
            "You are an expert SCL Protocol delay analyst for EPC construction projects.\n"
            "Analyze the following Time Impact Analysis (TIA) results and provide:\n\n"
            "1. EXECUTIVE SUMMARY: A 3-4 sentence overview of the delay situation.\n"
            "2. EOT RECOMMENDATION: A formal recommendation for the EOT claim.\n"
            "3. RISK ASSESSMENT: Key risks going forward.\n"
            "4. PER-EVENT NARRATIVES: For each delay event, an enhanced narrative.\n\n"
            f"TIA Results:\n{tia_json}\n\n"
            "Respond in JSON: {\"executive_summary\": \"...\", \"eot_recommendation\": \"...\", "
            "\"risk_assessment\": \"...\", \"per_event_narratives\": [{\"event_name\": \"...\", \"enhanced_narrative\": \"...\"}]}"
        )

        deepseek = _get_deepseek()
        response = deepseek.chat.completions.create(
            # Thinking disabled: structured narrative output, not deep
            # reasoning. See /ai/suggest-activities for the rationale.
            model=DEEPSEEK_MODEL,
            messages=[{"role": "user", "content": prompt}],
            temperature=0.2,
            max_tokens=3000,
            response_format={"type": "json_object"},
            extra_body={"thinking": {"type": "disabled"}},
        )

        result = _parse_llm_json(
            response.choices[0].message.content,
            response.choices[0].finish_reason if response.choices else None,
            "/ai/enhance-tia",
        )

        return EnhanceTiaResponse(
            executive_summary=result.get("executive_summary", ""),
            eot_recommendation=result.get("eot_recommendation", ""),
            risk_assessment=result.get("risk_assessment", ""),
            per_event_narratives=result.get("per_event_narratives", []),
        )
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e

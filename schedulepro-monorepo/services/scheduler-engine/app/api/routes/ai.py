"""AI chat + RAG routes for schedule intelligence."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from app.services.rag_service import index_project, retrieve, chat, _get_xai, GROK_MODEL, GROK_REASONING_MODEL

router = APIRouter()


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
    """Chat about the schedule with Grok + RAG context."""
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
        import json

        # Cap activity list to keep prompt under token limits.
        # Each line is ~80-120 chars, so 800 ≈ 20-30k input tokens — well within Grok's context.
        MAX_ACTIVITIES = 800
        truncated_activities = payload.activities[:MAX_ACTIVITIES]
        was_truncated = len(payload.activities) > MAX_ACTIVITIES

        # Build compact activity list for the prompt
        activity_lines = "\n".join(
            f"- {a.get('code', '?')}: {a.get('name', '?')} [id={a['id']}]"
            for a in truncated_activities
        )

        prompt = (
            "You are an expert CPM scheduler for EPC construction projects.\n"
            f"A delay event has occurred: \"{payload.event_name}\" (category: {payload.category}).\n\n"
            "From the activity list below, select the activities that would MOST LIKELY be "
            "directly affected by this delay event. Consider:\n"
            "- Activities whose scope/discipline matches the delay type\n"
            "- Activities on or near the critical path that would be impacted\n"
            "- Predecessor/successor relationships (if an early activity is delayed, "
            "downstream activities in the same discipline are affected)\n\n"
            "Be selective — only pick activities with a clear causal link to this delay.\n"
            "Do NOT select every activity. Typically 5-30 activities are affected.\n\n"
            f"Activity list:\n{activity_lines}\n\n"
            "Respond in JSON:\n"
            '{"suggested_ids": ["id1", "id2", ...], "reasoning": "brief explanation"}'
        )

        xai = _get_xai()
        response = xai.chat.completions.create(
            model=GROK_REASONING_MODEL,  # reasoning model for accuracy
            messages=[{"role": "user", "content": prompt}],
            temperature=0.1,
            max_tokens=2000,
            response_format={"type": "json_object"},
        )

        result_text = response.choices[0].message.content
        result = json.loads(result_text)

        reasoning = result.get("reasoning", "")
        if was_truncated:
            reasoning = (
                f"(Note: Analysed first {MAX_ACTIVITIES} of "
                f"{len(payload.activities)} activities.) {reasoning}"
            )

        return SuggestActivitiesResponse(
            suggested_ids=result.get("suggested_ids", []),
            reasoning=reasoning,
        )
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
        import json

        MAX_ACTIVITIES = 800
        truncated_activities = payload.activities[:MAX_ACTIVITIES]
        was_truncated = len(payload.activities) > MAX_ACTIVITIES

        activity_lines = "\n".join(
            f"- {a.get('code', '?')}: {a.get('name', '?')} [id={a['id']}]"
            for a in truncated_activities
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
            "ALWAYS include a final 'Individual activities' option with an empty activity_ids "
            "list so the user can build their own selection from scratch.\n\n"
            "Set 'suggests_specific' to true when the event type implies a narrow scope "
            "(e.g. a specific location for site access), false for project-wide events.\n\n"
            f"Activity list ({len(truncated_activities)} activities):\n{activity_lines}\n\n"
            "Respond in JSON:\n"
            "{\n"
            '  "scopes": [\n'
            '    {"label": "Location: BOI", "description": "Activities at the BOI site",\n'
            '     "activity_ids": ["id1", "id2"], "activity_count": 45},\n'
            '    {"label": "Entire site", "description": "All incomplete activities",\n'
            '     "activity_ids": ["id1", "id2", "id3"], "activity_count": 247},\n'
            '    {"label": "Individual activities", "description": "Pick activities manually",\n'
            '     "activity_ids": [], "activity_count": 0}\n'
            "  ],\n"
            '  "suggests_specific": true,\n'
            '  "reasoning": "Site access restrictions typically impact a single location; pick the specific site affected."\n'
            "}\n\n"
            "Rules:\n"
            "- activity_count MUST equal the length of activity_ids.\n"
            "- Every id in activity_ids must come from the list above.\n"
            "- Do not return more than 6 scope options.\n"
            "- Order scopes from most specific to least specific, with 'Individual activities' last."
        )

        xai = _get_xai()
        response = xai.chat.completions.create(
            model=GROK_REASONING_MODEL,
            messages=[{"role": "user", "content": prompt}],
            temperature=0.1,
            max_tokens=3000,
            response_format={"type": "json_object"},
        )

        result_text = response.choices[0].message.content
        result = json.loads(result_text)

        # Validate ids against the truncated activity set
        valid_ids = {a["id"] for a in truncated_activities}
        raw_scopes = result.get("scopes", [])
        cleaned: list[ScopeOption] = []
        for s in raw_scopes:
            ids = [i for i in s.get("activity_ids", []) if i in valid_ids]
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
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


class SuggestEntitlementRequest(BaseModel):
    event_name: str
    category: str = ""
    responsibility: str = ""


class SuggestEntitlementResponse(BaseModel):
    entitlement: str  # "EOT" | "COST" | "BOTH"
    reasoning: str


@router.post("/suggest-entitlement", response_model=SuggestEntitlementResponse)
def suggest_entitlement_endpoint(payload: SuggestEntitlementRequest):
    """Use AI to suggest whether a delay event entitles EOT, cost, or both."""
    try:
        prompt = (
            "You are an expert SCL Protocol delay analyst for EPC construction projects.\n"
            "Based on industry best practice (FIDIC, NEC, SCL Protocol), determine the likely "
            "contractual entitlement for the following delay event.\n\n"
            f"Event Name: {payload.event_name}\n"
            f"Category: {payload.category}\n"
            f"Responsibility: {payload.responsibility}\n\n"
            "Respond in JSON with exactly two fields:\n"
            '- "entitlement": one of "EOT", "COST", or "BOTH"\n'
            '- "reasoning": a 1-2 sentence explanation of why this entitlement applies '
            "based on standard EPC contract provisions and SCL Protocol guidance.\n\n"
            "Rules:\n"
            "- Employer-caused delays typically entitle BOTH (time + cost)\n"
            "- Neutral/force majeure events typically entitle EOT only (no cost)\n"
            "- Contractor-caused delays typically entitle neither, but if asked, say COST "
            "(contractor bears the cost, no time relief)\n"
            "- Variations/changes of scope = BOTH\n"
            "- Weather delays = EOT only (unless exceptional)\n"
        )

        import json
        xai = _get_xai()
        response = xai.chat.completions.create(
            model=GROK_REASONING_MODEL,  # reasoning model for accuracy
            messages=[{"role": "user", "content": prompt}],
            temperature=0.1,
            max_tokens=300,
            response_format={"type": "json_object"},
        )

        result_text = response.choices[0].message.content
        result = json.loads(result_text)

        return SuggestEntitlementResponse(
            entitlement=result.get("entitlement", "EOT"),
            reasoning=result.get("reasoning", ""),
        )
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
    """Generate AI-enhanced narratives for TIA results using Grok."""
    try:
        import json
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

        xai = _get_xai()
        response = xai.chat.completions.create(
            model=GROK_REASONING_MODEL,  # reasoning model for accuracy
            messages=[{"role": "user", "content": prompt}],
            temperature=0.2,
            max_tokens=3000,
            response_format={"type": "json_object"},
        )

        result_text = response.choices[0].message.content
        result = json.loads(result_text)

        return EnhanceTiaResponse(
            executive_summary=result.get("executive_summary", ""),
            eot_recommendation=result.get("eot_recommendation", ""),
            risk_assessment=result.get("risk_assessment", ""),
            per_event_narratives=result.get("per_event_narratives", []),
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e

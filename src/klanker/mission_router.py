"""Deterministic-first mission grouping (klanker MISSION-2).

Missions are the durable curated project layer. The router decides —
deterministically, never model-guessed — whether one conversation event
belongs to a mission at all, and if so which one:

- Throwaway Q&A (one-shot questions, no artifact, no task, no follow-up
  chain) never mints a mission.
- A background delegation/task always attaches to a mission (auto-create
  when none exists yet).
- More than two connected turns in one session, or a produced artifact,
  promotes the session into a mission.
- An explicit pin always wins over every heuristic.

Grouping is store-first and exact-first: thread/task/repo/pr/issue refs
match only through their own link kinds (a task id never collides with a
thread id), across live non-dismissed active/waiting missions of the same
workspace. When no exact ref matches, a lightweight stdlib semantic
matcher may attach the event to the best-scoring mission — but only
above a high threshold; below it a fresh mission is minted. Delegation
and pinned routing never use the semantic path.

Grouping is store-first: once a thread/task is linked to a mission,
later events attach there through the link projection, so the in-memory
turn counter is only ever needed for the pre-mission tail.
"""
from __future__ import annotations

import difflib
import json
import os
import re
import time
import uuid
from typing import Any

from agents_store import mission_store

from .mission_distiller import emit_current_mission_changed

# Connected-turn promotion threshold: strictly more than two turns in one
# session inside the window means the conversation stopped being Q&A.
PROMOTE_TURN_COUNT = 2
TURN_WINDOW_SEC = 6 * 3600

# Semantic attach threshold: best mission must reach this score before an
# event without an exact ref match attaches to it instead of minting a
# fresh mission. Deliberately high — a weak guess is worse than a new row.
SEMANTIC_ATTACH_THRESHOLD = 0.6

# Mission statuses eligible for grouping: done/archived missions are
# closed books, blocked ones are not grouping targets either.
_GROUPABLE_STATUSES = {"active", "waiting"}

# (ws_id, session_id) -> [timestamps]; process-local, pre-mission only.
_TURN_CHAIN: dict[tuple[str, str], list[float]] = {}

_TOKEN_RE = re.compile(r"[^\W_]+")
_STOPWORDS = {
    "the", "and", "for", "with", "this", "that", "from", "have", "about",
    "can", "you", "your", "bitte", "und", "der", "die", "das", "mit",
    "ist", "ich", "nicht", "eine", "einen", "auch",
    # Request filler: shared by unrelated asks, so never topic evidence.
    "ein", "einem", "einer", "den", "dem", "des", "für", "von", "auf", "wie",
    "was", "mir", "mich", "dir", "mal", "noch", "jetzt", "soll", "kannst",
    "neu", "neue", "neuen", "neues", "neuer", "mach", "mache", "machen",
    "bau", "baue", "bauen", "erstelle", "erstellen",
    # Where something belongs is not what it is about.
    "workspace", "projekt", "project", "thema", "topic", "bereich",
    "please", "new", "make", "build", "create", "add", "need", "want",
}


def _now(now: float | None) -> float:
    return time.time() if now is None else float(now)


def reset_turn_chains() -> None:
    """Test hook: drop every in-memory pre-mission turn counter."""
    _TURN_CHAIN.clear()


def record_turn(ws_id: str, session_id: str, *, now: float | None = None) -> int:
    """Count one connected turn; returns the live chain length."""
    key = (str(ws_id), str(session_id))
    stamp = _now(now)
    chain = [t for t in _TURN_CHAIN.get(key, []) if stamp - t <= TURN_WINDOW_SEC]
    chain.append(stamp)
    _TURN_CHAIN[key] = chain
    return len(chain)


def chain_length(ws_id: str, session_id: str, *, now: float | None = None) -> int:
    stamp = _now(now)
    chain = [t for t in _TURN_CHAIN.get((str(ws_id), str(session_id)), []) if stamp - t <= TURN_WINDOW_SEC]
    return len(chain)


def _title_from(text: str, fallback: str = "mission") -> str:
    first = " ".join(str(text or "").strip().splitlines()[0].split()) if str(text or "").strip() else ""
    if not first:
        return fallback
    return (first[:72] + "…") if len(first) > 73 else first


def _tokens(text: str) -> set[str]:
    return {t for t in _TOKEN_RE.findall(str(text or "").lower())
            if len(t) >= 3 and t not in _STOPWORDS}


def _groupable(mission: dict, workspace_id: str = "") -> bool:
    meta = mission.get("meta") or {}
    if meta.get("dismissed"):
        return False
    if str(meta.get("status") or "") not in _GROUPABLE_STATUSES:
        return False
    if workspace_id and str(meta.get("workspace_id") or "") not in ("", str(workspace_id)):
        return False
    return True


def mission_for_ref(conn, ref: str, *, kind: str = "task",
                    workspace_id: str = "") -> dict | None:
    """First live groupable mission already linking ``ref`` under ``kind``.

    Kinds never cross: a task ref only matches ``task`` links, a thread
    only ``thread`` links — session/task namespace conflation is impossible
    because matching is always (kind, ref) exact.
    """
    ref = str(ref or "").strip()
    if not ref:
        return None
    try:
        for mission in mission_store.list_missions(conn):
            if not _groupable(mission, workspace_id):
                continue
            for link in mission.get("links") or []:
                if str(link.get("kind") or "") == kind and str(link.get("ref") or "") == ref:
                    return mission
    except Exception:  # noqa: BLE001 - projection failure means ungrouped
        return None
    return None


def mission_for_session(conn, session_id: str, *, workspace_id: str = "") -> dict | None:
    return mission_for_ref(conn, session_id, kind="thread", workspace_id=workspace_id)


def _mission_text(mission: dict) -> str:
    meta = mission.get("meta") or {}
    summary = mission.get("summary") or {}
    parts = [str(meta.get("title") or ""), str(meta.get("goal") or "")]
    for key in ("decisions", "outcomes", "open_questions"):
        parts.extend(str(x) for x in (summary.get(key) or []))
    parts.append(str(summary.get("next_action") or ""))
    return " ".join(parts)


def _score(text_tokens: set[str], mission: dict) -> float:
    """Query-token containment over one mission's title/goal/summary.

    Score is the fraction of query tokens present anywhere in the mission
    text: a full paraphrase hits 1.0, disjoint text floors at 0. Fewer
    than two shared tokens floor at 0 too — one keyword is noise.
    """
    if not text_tokens:
        return 0.0
    overlap = len(text_tokens & _tokens(_mission_text(mission)))
    if overlap < 2:
        # One shared keyword is noise, not evidence: otherwise a one-token
        # query reaches containment 1.0 and bypasses the high threshold.
        return 0.0
    return overlap / len(text_tokens)


def suggest_missions(conn, text: str, *, limit: int = 5,
                     workspace_id: str = "") -> list[dict]:
    """Top-N semantic mission suggestions for ``text`` (stdlib only).

    Scores title/goal/summary token containment over live non-dismissed
    active/waiting missions. Ordering is deterministic: score desc, then
    mission_id asc — same input, same ranking, no model anywhere.
    """
    tokens = _tokens(text)
    if not tokens:
        return []
    rows: list[tuple[float, str, dict]] = []
    try:
        missions = mission_store.list_missions(conn)
    except Exception:  # noqa: BLE001 - projection failure means no suggestions
        return []
    for mission in missions:
        if not _groupable(mission, workspace_id):
            continue
        score = _score(tokens, mission)
        if score <= 0.0:
            continue
        rows.append((score, str(mission.get("mission_id") or ""), mission))
    rows.sort(key=lambda row: (-row[0], row[1]))
    out = []
    for score, _mid, mission in rows[: max(1, int(limit))]:
        item = {"mission_id": mission["mission_id"], "score": round(score, 6),
                "title": str((mission.get("meta") or {}).get("title") or "")}
        out.append(item)
    return out


_QUOTED_RE = re.compile(r"[\u201e\u201c\u201d\u00ab\u00bb\"]([^\u201e\u201c\u201d\u00ab\u00bb\"]{3,120})[\u201e\u201c\u201d\u00ab\u00bb\"]")
_AFTER_TOPIC_RE = re.compile(r"\b(?:thema|topic)\s+(.{3,120})", re.IGNORECASE)
_NEW_CHAT_RE = re.compile(r"\b(?:neue[nrs]?|new|another|weitere[nr]?)\s+chat\b", re.IGNORECASE)
_NAME_MATCH = 0.85


def named_mission(conn, text: str, workspace_id: str = "") -> dict | None:
    """The topic the user calls by name, quoted or after "topic"/"Thema".

    A name may be mistyped or cut short, but it must cover the whole title or
    its first two words. Two equally good titles are no answer.
    """
    names = [name.casefold().split() for name in _QUOTED_RE.findall(str(text or ""))]
    for rest in _AFTER_TOPIC_RE.findall(str(text or "")):
        words = re.sub(r"[^\w\s-]", " ", rest.casefold()).split()
        names.extend(words[:n] for n in range(1, len(words) + 1))
    names = [name for name in names if name]
    if not names:
        return None
    best: list[tuple[int, float, dict]] = []
    for mission in mission_store.list_missions(conn):
        if not _groupable(mission, workspace_id):
            continue
        title = str((mission.get("meta") or {}).get("title") or "").casefold().split()
        hits = []
        for name in names:
            if not title or len(name) > len(title) or len(name) < min(2, len(title)):
                continue
            ratio = difflib.SequenceMatcher(
                None, " ".join(name), " ".join(title[:len(name)])).ratio()
            if ratio >= _NAME_MATCH:
                hits.append((len(name), ratio))
        if hits:
            best.append((*max(hits), mission))
    best.sort(key=lambda row: (-row[0], -row[1]))
    if not best or (len(best) > 1 and best[0][:2] == best[1][:2]):
        return None
    return best[0][2]


def _exact_refs(thread_id: str, task_ref: str, repo_ref: str,
                pr_ref: str, issue_ref: str) -> list[tuple[str, str]]:
    """All (kind, ref) exact grouping keys present on one event."""
    out: list[tuple[str, str]] = []
    for kind, ref in (("thread", thread_id), ("task", task_ref),
                      ("repo", repo_ref), ("pr", pr_ref), ("issue", issue_ref)):
        ref = str(ref or "").strip()
        if ref:
            out.append((kind, ref))
    return out


def route_event(
    conn,
    ws,
    *,
    text: str = "",
    session_id: str = "",
    thread_id: str = "",
    task_ref: str = "",
    repo_ref: str = "",
    pr_ref: str = "",
    issue_ref: str = "",
    artifact: bool = False,
    delegation: bool = False,
    compaction: bool = False,
    pinned: bool = False,
    now: float | None = None,
    record: bool = True,
    actor: str = "mission-router",
) -> dict[str, Any]:
    """Group one conversation event; returns the routing decision.

    Decision shape: ``{"mission_id": str|None, "created": bool,
    "attached": bool, "reason": str}``. ``mission_id=None`` means throwaway
    Q&A — no mission row is ever minted for it. ``session_id`` is the
    legacy alias of ``thread_id``; both group under ``thread`` links.
    """
    ws_id = str(getattr(ws, "id", "") or "")
    stamp = _now(now)
    thread_id = str(thread_id or "").strip() or str(session_id or "").strip()
    task_ref = str(task_ref or "").strip()
    refs = _exact_refs(thread_id, task_ref, repo_ref, pr_ref, issue_ref)

    # 1. Store-first exact grouping: any linked ref keeps its mission, and
    # every other exact ref of this event is folded into the same mission.
    for kind, ref in refs:
        existing = mission_for_ref(conn, ref, kind=kind, workspace_id=ws_id)
        if existing is not None:
            mission_id = str(existing["mission_id"])
            changed = False
            for k2, r2 in refs:
                if (k2, r2) != (kind, ref):
                    changed |= bool(attach_ref(conn, mission_id, r2, kind=k2, actor=actor).get("updated"))
            if changed:
                emit_current_mission_changed(conn, ws_id, mission_id, reason="existing-link")
            return {
                "mission_id": mission_id,
                "created": False,
                "attached": True,
                "reason": "existing-link",
            }

    chain_key = thread_id or task_ref or uuid.uuid4().hex
    turns = record_turn(ws_id, chain_key, now=stamp) if record else 0

    promote = False
    reason = "throwaway"
    if pinned:
        promote, reason = True, "pinned"
    elif delegation or task_ref:
        promote, reason = True, "delegation" if delegation else "background-task"
    elif artifact:
        promote, reason = True, "artifact"
    elif compaction:
        promote, reason = True, "compaction"
    elif thread_id and turns > PROMOTE_TURN_COUNT:
        promote, reason = True, "connected-turns"

    if not promote:
        return {"mission_id": None, "created": False, "attached": False, "reason": reason}

    # 2. Semantic attach: no exact ref matched, so the best-scoring live
    # mission may adopt the event — but only above the high threshold.
    # Delegation/pinned stay deterministic: exact-or-create, never semantic.
    if text and not delegation and not pinned:
        best = suggest_missions(conn, text, limit=1, workspace_id=ws_id)
        if best and float(best[0]["score"]) >= SEMANTIC_ATTACH_THRESHOLD:
            mission_id = str(best[0]["mission_id"])
            changed = False
            for k2, r2 in refs:
                changed |= bool(attach_ref(conn, mission_id, r2, kind=k2, actor=actor).get("updated"))
            if changed:
                emit_current_mission_changed(conn, ws_id, mission_id, reason="semantic-match")
            return {
                "mission_id": mission_id,
                "created": False,
                "attached": bool(refs),
                "reason": "semantic-match",
                "score": float(best[0]["score"]),
            }

    mission = mission_store.create_mission(
        conn,
        title=_title_from(text, fallback=f"mission {task_ref or thread_id or 'session'}"),
        goal=str(text or "")[:500],
        workspace_id=ws_id,
        auto_managed=not pinned,
        now=stamp,
        actor=actor,
    )
    mission_id = str(mission["mission_id"])
    for kind, ref in refs:
        mission_store.add_link(conn, mission_id, kind=kind, ref=ref, actor=actor)
    emit_current_mission_changed(conn, ws_id, mission_id, reason=reason)
    return {"mission_id": mission_id, "created": True, "attached": bool(refs), "reason": reason}


def attach_ref(conn, mission_id: str, ref: str, *, kind: str = "task",
               actor: str = "mission-router") -> dict:
    """Attach one task/artifact/evidence ref to a mission, dedupe-safe."""
    mission = mission_store.get_mission(conn, mission_id)
    if mission is None:
        raise mission_store.MissionNotFound(f"mission not found: {mission_id}")
    for link in mission.get("links") or []:
        if str(link.get("kind") or "") == str(kind) and str(link.get("ref") or "") == str(ref):
            return {"updated": False, "mission_id": mission["mission_id"], "link": link}
    return mission_store.add_link(conn, mission_id, kind=kind, ref=ref, actor=actor)



def primary_session_for_mission(mission: dict) -> str:
    """First linked ``thread`` ref for one mission, or ``""``."""
    for link in (mission or {}).get("links") or []:
        if str(link.get("kind") or "") == "thread":
            ref = str(link.get("ref") or "").strip()
            if ref:
                return ref
    return ""


def _orch_result(action: str, mission_id: str | None, mission_title: str,
                 session_id: str, reason: str, via: str) -> dict[str, Any]:
    return {
        "action": action,
        "mission_id": mission_id,
        "mission_title": mission_title,
        "session_id": session_id,
        "reason": reason,
        "via": via,
    }


def _live_groupable_mission(conn, mission_id: str, workspace_id: str) -> dict | None:
    try:
        mission = mission_store.get_mission(conn, str(mission_id or "").strip())
    except Exception:  # noqa: BLE001 - an unreadable projection is not groupable
        return None
    if mission is not None and _groupable(mission, workspace_id):
        return mission
    return None


def _ensure_thread_session(conn, mission: dict, *, actor: str) -> tuple[str, bool]:
    """Reuse or mint one ``thread`` session link for ``mission``."""
    session_id = primary_session_for_mission(mission)
    if session_id:
        return session_id, False
    session_id = f"ses_{uuid.uuid4().hex[:12]}"
    attach_ref(conn, str(mission["mission_id"]), session_id, kind="thread", actor=actor)
    return session_id, True


def _mission_title(mission: dict) -> str:
    return str(((mission or {}).get("meta") or {}).get("title") or "")


def _create_orchestrator_mission(conn, ws_id: str, text: str, *, title: str = "",
                                 now: float | None = None,
                                 actor: str = "orchestrator") -> dict[str, str]:
    clean_title = str(title or "").strip() or _title_from(text)
    mission = mission_store.create_mission(
        conn,
        title=clean_title,
        goal=str(text or "")[:500],
        workspace_id=ws_id,
        auto_managed=True,
        now=_now(now),
        actor=actor,
    )
    mission_id = str(mission["mission_id"])
    session_id = f"ses_{uuid.uuid4().hex[:12]}"
    mission_store.add_link(conn, mission_id, kind="thread", ref=session_id, actor=actor)
    emit_current_mission_changed(conn, ws_id, mission_id, reason="orchestrator-create")
    return {"mission_id": mission_id, "mission_title": clean_title, "session_id": session_id}


def _strip_json_fence(raw: str) -> str:
    text = str(raw or "").strip()
    if not text.startswith("```"):
        return text
    lines = text.splitlines()
    if lines and lines[0].strip().startswith("```"):
        lines = lines[1:]
    if lines and lines[-1].strip().startswith("```"):
        lines = lines[:-1]
    return "\n".join(lines).strip()


def _parse_router_json(raw: str) -> dict:
    text = _strip_json_fence(raw)
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        start = text.find("{")
        end = text.rfind("}")
        if start < 0 or end <= start:
            raise
        data = json.loads(text[start:end + 1])
    if not isinstance(data, dict):
        raise ValueError("router response must be a JSON object")
    return data


def _llm_orchestrator_route(conn, ws_id: str, *, text: str, provider: str,
                            model: str, now: float | None,
                            actor: str) -> dict[str, Any] | None:
    """Best-effort LLM triage; every failure returns ``None``."""
    provider_name = os.environ.get("KLANKER_ROUTER_PROVIDER", "").strip() or str(provider or "").strip()
    model_name = os.environ.get("KLANKER_ROUTER_MODEL", "").strip() or str(model or "").strip()
    if not provider_name or not model_name:
        return None
    try:
        from runner.providers import CompletionRequest, get_provider

        provider_obj = get_provider(provider_name)
        missions: list[tuple[str, str, str]] = []
        for mission in mission_store.list_missions(conn):
            if not _groupable(mission, ws_id):
                continue
            meta = mission.get("meta") or {}
            missions.append((
                str(mission.get("mission_id") or ""),
                str(meta.get("title") or ""),
                str(meta.get("goal") or "")[:100],
            ))
            if len(missions) >= 12:
                break
        catalog = "\n".join(
            f"- mission_id={mid} title={title} goal={goal}"
            for mid, title, goal in missions
        ) or "- none"
        system = (
            "Route one orchestrator user input. Return STRICT JSON only, with no markdown: "
            '{"action":"inline"|"attach"|"create","mission_id":"...","title":"..."}. '
            "Use inline for quick conversational replies, attach only when one listed mission "
            "clearly owns the work, and create for durable new work. mission_id must be empty "
            "unless action is attach; title is required only for create."
        )
        user = f"Active or waiting missions:\n{catalog}\n\nUser input:\n{text}"
        req = CompletionRequest(
            model=model_name,
            messages=[
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
            extra={"stream": False, "temperature": 0, "max_tokens": 120},
        )
        response = provider_obj.complete(req)
        if isinstance(response, dict):
            raw = str(response.get("text") or response.get("content") or "")
        else:
            raw = str(getattr(response, "text", "") or getattr(response, "content", "") or "")
        data = _parse_router_json(raw)
        action = str(data.get("action") or "").strip().lower()

        if action == "inline":
            return _orch_result("inline", None, "", "", "llm-inline", "llm")

        if action == "attach":
            mission_id = str(data.get("mission_id") or "").strip()
            mission = _live_groupable_mission(conn, mission_id, ws_id)
            if mission is None:
                return None
            session_id, changed = _ensure_thread_session(conn, mission, actor=actor)
            if changed:
                emit_current_mission_changed(conn, ws_id, str(mission["mission_id"]), reason="llm-attach")
            return _orch_result(
                "attach", str(mission["mission_id"]), _mission_title(mission),
                session_id, "llm-attach", "llm",
            )

        if action == "create":
            created = _create_orchestrator_mission(
                conn, ws_id, text,
                title=str(data.get("title") or ""),
                now=now,
                actor=actor,
            )
            return _orch_result(
                "create", created["mission_id"], created["mission_title"],
                created["session_id"], "llm-create", "llm",
            )
    except Exception:  # noqa: BLE001 - triage is explicitly fail-open
        return None
    return None


def route_orchestrator_input(
    conn,
    ws,
    *,
    text: str,
    has_attachments: bool = False,
    provider: str = "",
    model: str = "",
    use_llm: bool = True,
    now: float | None = None,
    actor: str = "orchestrator",
) -> dict[str, Any]:
    """Route one pre-turn orchestrator input in two deterministic/LLM stages.

    Stage 1 is deterministic: quick replies stay inline and a high-confidence
    semantic mission match attaches without consulting a model. Stage 2 is a
    compact strict-JSON LLM triage when configured. Stage 3 is the always-
    available deterministic fallback, so triage failures never raise.
    """
    ws_id = str(getattr(ws, "id", "") or "")
    stripped = str(text or "").strip()
    tokens = _tokens(stripped)
    words = stripped.split()

    # Stage 0: a topic called by name always wins.
    named = named_mission(conn, stripped, ws_id) if stripped else None
    if named is not None:
        mission_id = str(named["mission_id"])
        if _NEW_CHAT_RE.search(stripped):
            session_id, changed = f"ses_{uuid.uuid4().hex[:12]}", True
            attach_ref(conn, mission_id, session_id, kind="thread", actor=actor)
        else:
            session_id, changed = _ensure_thread_session(conn, named, actor=actor)
        if changed:
            emit_current_mission_changed(conn, ws_id, mission_id, reason="named-topic")
        return _orch_result(
            "attach", mission_id, _mission_title(named), session_id, "named-topic", "heuristic",
        )

    suggestions = suggest_missions(conn, stripped, limit=5, workspace_id=ws_id) if stripped else []
    strong = None
    if suggestions and float(suggestions[0].get("score") or 0.0) >= SEMANTIC_ATTACH_THRESHOLD:
        strong = suggestions[0]

    # Stage 1a: trivial fast-path.
    if not stripped or (not has_attachments and len(tokens) <= 2 and len(words) <= 3 and strong is None):
        return _orch_result("inline", None, "", "", "quick-reply", "heuristic")

    # Stage 1b: deterministic high-confidence mission match.
    if strong is not None:
        mission = _live_groupable_mission(conn, str(strong.get("mission_id") or ""), ws_id)
        if mission is not None:
            session_id, changed = _ensure_thread_session(conn, mission, actor=actor)
            if changed:
                emit_current_mission_changed(conn, ws_id, str(mission["mission_id"]), reason="semantic-match")
            return _orch_result(
                "attach", str(mission["mission_id"]), _mission_title(mission),
                session_id, "semantic-match", "heuristic",
            )

    # Stage 2: configurable strict-JSON LLM triage, fail-open by contract.
    if use_llm:
        routed = _llm_orchestrator_route(
            conn, ws_id,
            text=stripped,
            provider=provider,
            model=model,
            now=now,
            actor=actor,
        )
        if routed is not None:
            return routed

    # Stage 3: deterministic fallback.
    if has_attachments or len(stripped) >= 40 or len(tokens) >= 5:
        created = _create_orchestrator_mission(conn, ws_id, stripped, now=now, actor=actor)
        return _orch_result(
            "create", created["mission_id"], created["mission_title"],
            created["session_id"], "fallback-create", "fallback",
        )
    return _orch_result("inline", None, "", "", "fallback-inline", "fallback")

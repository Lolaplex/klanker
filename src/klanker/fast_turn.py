"""In-process fast turn path inside ``klanker serve``.

Eliminates the ~850–1,100 ms cold ``python -m klanker.turn`` subprocess spawn
and 4,000-token Cordis catalog prompt for turns that the structural auto-router
classifies as ``fast`` (greetings, acknowledgments, self-contained knowledge or
conversational questions).

Design invariants:
- **Zero ``os.environ`` mutation**: multiple concurrent turns across different
  workspaces share the ``klanker serve`` process safely; every store, workspace,
  trace, and provider lookup passes explicit paths/objects.
- **Static KV-cacheable system prefix**: ``messages[0]`` contains Klanker's
  lean fast persona identity, cached ``USER.md`` preferences, and cached
  ``HARD.md`` rules — never a per-second ``<clock>`` or the 223-module catalog.
- **Zero-tool vs single-sentinel escalation**: pure conversational prompts
  (e.g. ``"Hallöle"``, ``"Danke!"``) send ``tools=None`` and stream straight to
  ``sink.token``. Ambiguous short ``auto`` prompts attach ONE tiny sentinel tool
  (``escalate_to_agent``); if the model requests escalation before streaming
  prose, ``try_fast_turn`` returns ``False`` without settling the sink so
  ``RelayLoopTurnProvider._drive`` seamlessly falls through to the full
  ``iter_loop_stream_live`` agent runtime in the exact same turn.
- **Full trace & wire parity**: emits ``tier`` and ``usage`` events, records
  ``user``, ``llm_call``, and ``assistant`` trace events in ``<ws>/traces/``,
  honors ``cancel`` mid-stream, and bypasses cleanly for container workspaces,
  ACP agents, custom ``LOOP_CMD`` wrappers, attachments, room/ambient turns,
  and slash commands.
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
from collections import OrderedDict
from pathlib import Path
from typing import Any

from agents_workspace.fileoverlay import effective_file, read_projection_manifest

from . import __version__

log = logging.getLogger(__name__)

_FALSE_TOKENS = frozenset({"0", "false", "no", "off"})
_HISTORY_LIMIT_DEFAULT = 24
_SESSION_HIST_MAX = 128
_USER_MD_MAX_CHARS = 900
_HARD_RULES_MAX_CHARS = 2000

ESCALATE_TOOL_NAME = "escalate_to_agent"
ESCALATE_TOOL_SCHEMA: dict[str, Any] = {
    "type": "function",
    "function": {
        "name": ESCALATE_TOOL_NAME,
        "description": (
            "Hand off this turn to the full agent runtime with terminal, file, "
            "memory, web, calendar, and schedule tools whenever the user's "
            "request requires reading or editing files, running commands, "
            "searching memory/web/code, checking live state/calendar/inbox, "
            "or taking any host action."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "reason": {
                    "type": "string",
                    "description": "Brief reason why agent tools are needed.",
                }
            },
            "required": ["reason"],
        },
    },
}

_FILE_CACHE_LOCK = threading.Lock()
_FILE_CACHE: dict[str, tuple[int, int, str]] = {}

_HIST_LOCK = threading.Lock()
_SESSION_HIST: OrderedDict[tuple[str, str], dict[str, Any]] = OrderedDict()
_IDENT_LOCK = threading.Lock()

_TEXT_TOOL_TAG_RE = re.compile(r"<tool_call>\s*(\{.*?\})\s*</tool_call>", re.DOTALL)
_TEXT_TOOL_FUNC_RE = re.compile(
    r"<tool_call>\s*<function=([A-Za-z0-9_.\-]+)>\s*(.*?)</function>\s*</tool_call>",
    re.DOTALL,
)

_TS_MARKER_RE = re.compile(r"<ts>.*?</ts>\n?", re.DOTALL)


class _TsMarkerFilter:
    """Streaming remover of ``<ts>…</ts>`` metadata markers (plus one newline).

    Holds back only a tail that could still become the ``<ts>`` opening tag;
    unterminated marker text is flushed as literal text at end of stream.
    """

    _OPEN = "<ts>"
    _CLOSE = "</ts>"

    def __init__(self) -> None:
        self._buf = ""
        self._in_marker = False
        self._drop_nl = False

    def feed(self, piece: str) -> str:
        if not piece:
            return ""
        self._buf += piece
        return self._drain(final=False)

    def flush(self) -> str:
        return self._drain(final=True)

    def _drain(self, final: bool) -> str:
        out: list[str] = []
        buf = self._buf
        n = len(buf)
        pos = 0
        while pos < n:
            if self._drop_nl:
                self._drop_nl = False
                if buf[pos] == "\n":
                    pos += 1
                continue
            if self._in_marker:
                idx = buf.find(self._CLOSE, pos)
                if idx == -1:
                    break
                pos = idx + len(self._CLOSE)
                self._in_marker = False
                self._drop_nl = True
                continue
            lt = buf.find("<", pos)
            if lt == -1:
                out.append(buf[pos:])
                pos = n
                break
            if lt > pos:
                out.append(buf[pos:lt])
            rest = buf[lt:]
            if rest.startswith(self._OPEN):
                self._in_marker = True
                pos = lt + len(self._OPEN)
                continue
            if (
                len(rest) < len(self._OPEN)
                and self._OPEN.startswith(rest)
                and not final
            ):
                pos = lt
                break
            out.append("<")
            pos = lt + 1
        if final and pos < n:
            tail = buf[pos:]
            if self._in_marker:
                tail = self._OPEN + tail
            out.append(tail)
            pos = n
        self._buf = "" if final else buf[pos:]
        return "".join(out)


class _TurnCancelled(Exception):
    """Internal control-flow signal raised inside streaming callbacks on cancel."""


def clear_caches() -> None:
    """Clear process-local file and session history caches (primarily for tests)."""
    with _FILE_CACHE_LOCK:
        _FILE_CACHE.clear()
    with _HIST_LOCK:
        _SESSION_HIST.clear()


def _inproc_fast_enabled() -> bool:
    raw = os.environ.get("KLANKER_INPROC_FAST", "1").strip().lower()
    return raw not in _FALSE_TOKENS


def _read_cached_text(path: Path | None) -> str:
    """Read a UTF-8 file with an ``(mtime_ns, size)`` in-memory cache."""
    if path is None:
        return ""
    try:
        st = path.stat()
    except OSError:
        return ""
    if not path.is_file():
        return ""
    key = str(path)
    sig = (st.st_mtime_ns, st.st_size)
    with _FILE_CACHE_LOCK:
        hit = _FILE_CACHE.get(key)
        if hit is not None and hit[0] == sig[0] and hit[1] == sig[1]:
            return hit[2]
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    with _FILE_CACHE_LOCK:
        _FILE_CACHE[key] = (sig[0], sig[1], text)
    return text


def _session_freshness_sig(ws: Any) -> tuple[str, int, int, int, int]:
    """Cheap O(1)-ish stat signature over ``<ws>/traces/*.jsonl`` and ``store.db``."""
    newest_name = ""
    newest_size = 0
    newest_mtime = 0
    traces_dir = Path(ws.traces)
    try:
        with os.scandir(traces_dir) as entries:
            for entry in entries:
                if not entry.name.endswith(".jsonl"):
                    continue
                if entry.name >= newest_name:
                    st = entry.stat()
                    newest_name = entry.name
                    newest_size = st.st_size
                    newest_mtime = st.st_mtime_ns
    except OSError:
        pass
    store_size = 0
    store_mtime = 0
    try:
        st_db = Path(ws.store_db).stat()
        store_size = st_db.st_size
        store_mtime = st_db.st_mtime_ns
    except OSError:
        pass
    return (newest_name, newest_size, newest_mtime, store_size, store_mtime)


def _extract_user_context(ws: Any, host: Any, *, actor: object = None) -> str:
    """Compact profile summary for exactly the resolved actor plane.

    Per-actor fast turns never read owner memory by default.  With no actor
    this returns empty; the legacy solo fallback order is only for non-turn
    inspection helpers, not an ambient execution path.
    """
    del host  # host memory is only a legacy fallback inside userplane
    try:
        from .userplane import user_memory_candidates

        candidates = user_memory_candidates(ws, actor=actor) if actor is not None else []
    except Exception:  # noqa: BLE001 - private-memory resolution fails closed
        candidates = []
    raw = ""
    for candidate in candidates:
        raw = _read_cached_text(Path(candidate)).strip()
        if raw:
            break
    if not raw:
        return ""
    lines: list[str] = []
    for line in raw.splitlines():
        stripped = line.strip()
        if not stripped or stripped == "---":
            continue
        lines.append(stripped)
        if sum(len(x) + 1 for x in lines) >= _USER_MD_MAX_CHARS:
            break
    summary = "\n".join(lines).strip()
    if len(summary) > _USER_MD_MAX_CHARS:
        summary = summary[:_USER_MD_MAX_CHARS].rstrip() + "…"
    return summary


def _extract_speaker_context(ws: Any, user_id: str) -> str:
    """Bounded active-speaker card for shared workspaces, or empty.

    Mirrors ``runner.user_profile`` semantics: shared rooms never receive the
    owner's private profile, only this typed collaboration card.  Import or
    registry failures fail closed to no card.
    """
    try:
        if not ws.is_shared():
            return ""
        from runner.user_profile import format_speaker_profile_block, load_speaker_profile

        return format_speaker_profile_block(load_speaker_profile(ws, user_id))
    except Exception:  # noqa: BLE001 - untrusted speaker metadata is optional
        return ""


def _parse_hard_rule_file(path: Path | None) -> list[str]:
    """Canonical agents-memory parsing for one HARD.md, using the fast cache."""
    if path is None:
        return []
    text = _read_cached_text(path)
    if not text.strip():
        return []
    try:
        from agents_memory.rules import parse_rules

        return list(parse_rules(text))
    except Exception:  # noqa: BLE001 - hard dep missing in a minimal test double
        out: list[str] = []
        for raw in text.splitlines():
            line = raw.strip()
            if line and not line.startswith("#") and not line.startswith("<!--"):
                out.append(line.lstrip("-*+ ").strip())
        return [line for line in out if line]


def _parse_effective_hard_rules(root: Path) -> tuple[list[str], bool]:
    """Parse ``root/HARD.md`` through the source+sync union.

    The boolean is file-presence truth, not non-empty-rule truth: an existing
    empty canonical file suppresses the one-release legacy mirror, and a
    sync tombstone does the same so deletion cannot resurrect migration
    residue. ``projection`` itself is generated and never a write surface.
    """
    effective = effective_file(root, "HARD.md")
    if effective is not None:
        return _parse_hard_rule_file(effective), True
    if "HARD.md" in read_projection_manifest(root):
        return [], True
    return [], False


def _hard_rule_lines(ws: Any, *, actor: object = None) -> list[str]:
    """User+workspace hard rules with canonical layering and privacy gates.

    This replicates ``agents_memory.rules.load_rules()`` for one explicit
    workspace object. The public loader itself resolves through process env,
    which is unsafe in serve where concurrent fast turns span workspaces.
    ``hardened_workspace_env`` is therefore evaluated as a value (never
    exported) and the explicitly resolved actor's ``AGENTS_USER_DIR`` — not
    inherited ``os.environ`` or an owner fallback — is the user-plane source.
    Planeless and container turns read workspace rules only, with no legacy
    private fallback.
    """
    ws_rules, ws_present = _parse_effective_hard_rules(Path(ws.rules))
    try:
        from .userplane import hardened_workspace_env, is_container_workspace

        container = is_container_workspace(ws)
    except Exception:  # noqa: BLE001 - privacy gate fails closed
        container = True
    try:
        from .actorplane import resolve_actor_plane_uid

        plane_actor = resolve_actor_plane_uid(ws, actor)
    except Exception:  # noqa: BLE001
        plane_actor = ""
    if container or not plane_actor:
        return ws_rules

    user_rules: list[str] = []
    user_present = False
    user_memory: Path | None = None
    split_plane = False
    plane_available = False
    try:
        env = hardened_workspace_env(ws, actor=actor)
        raw_user_dir = str(env.get("AGENTS_USER_DIR") or "").strip()
        if raw_user_dir:
            user_dir = Path(raw_user_dir)
            if (user_dir / "user.json").is_file():
                plane_available = True
                candidate_memory = user_dir / "memory"
                # agents-memory's has_split_user_plane is a path fact, not
                # merely the presence of a user: a user plane pointing at the
                # legacy workspace memory is not a split plane and does not
                # layer. This distinction matters on legacy host-as-workspace
                # fixtures.
                split_plane = candidate_memory != Path(ws.memory)
                if split_plane:
                    user_memory = candidate_memory
                    user_rules, user_present = _parse_effective_hard_rules(
                        user_dir / "rules")
    except Exception:  # noqa: BLE001 - no user plane rather than a privacy guess
        user_memory = None
        split_plane = False
        plane_available = False
        user_rules = []
        user_present = False

    if not plane_available:
        # The member binding may name a plane that physically lives on another
        # device.  Execution here is planeless for private memory: workspace
        # rules still apply, but migration residue under workspace memory is
        # never reinterpreted as that actor's user plane.
        return ws_rules

    layered: list[str] = list(user_rules)
    for rule in ws_rules:
        if rule not in layered:
            layered.append(rule)
    if layered:
        return layered

    # Canonical one-release legacy read. Even on a split host, when both
    # canonical rule files are empty agents-memory falls through to its
    # legacy path; crucially that path is the *user-plane* memory mirror for
    # a split host. The old workspace mirror is migration residue and must
    # not resurrect merely because the split plane has no hard rules yet.
    # If either canonical HARD.md exists but is empty, it still wins over
    # either legacy mirror exactly as agents-memory's file-presence logic.
    # A ufile tombstone counts as presence: deletion must never fall through
    # to migration residue and resurrect the deleted rule text.
    if ws_present or user_present:
        return []
    legacy_memory = user_memory if split_plane and user_memory is not None \
        else Path(ws.memory)
    return _parse_hard_rule_file(legacy_memory / "rules" / "HARD.md")


def _extract_hard_rules(ws: Any, persona_id: str, *, actor: object = None) -> str:
    """Read layered actor/workspace ``HARD.md`` rules without subprocesses."""
    rules = _hard_rule_lines(ws, actor=actor)
    try:
        from runner.personas import memory_mode, persona_memory_root

        if persona_id and memory_mode(persona_id, workspace=ws) == "private":
            p_root = persona_memory_root(persona_id, workspace=ws)
            if p_root is not None:
                for rule in _parse_hard_rule_file(
                        Path(p_root) / "rules" / "HARD.md"):
                    if rule not in rules:
                        rules.append(rule)
    except Exception:  # noqa: BLE001
        pass
    if not rules:
        return ""
    merged = "\n".join(["<memory_rules>"]
                       + [f"- {rule}" for rule in rules]
                       + ["</memory_rules>"])
    if len(merged) > _HARD_RULES_MAX_CHARS:
        merged = merged[:_HARD_RULES_MAX_CHARS].rstrip() + "…"
    return merged


def _load_persona_prompt(ws: Any, persona_id: str) -> tuple[str, str]:
    """Return ``(persona_name, system_append)`` from local manifest or synced store."""
    name = ""
    append = ""
    try:
        from runner.personas import load_persona

        row = load_persona(persona_id, workspace=ws)
        if isinstance(row, dict):
            name = str(row.get("name") or "").strip()
            append = str(row.get("system_append") or "").strip()
    except Exception:  # noqa: BLE001
        row = None
    if not append:
        try:
            from agents_relay.workspaces import get_persona

            synced = get_persona(ws, persona_id)
            if isinstance(synced, dict):
                name = name or str(synced.get("name") or "").strip()
                append = str(synced.get("system_append") or "").strip()
        except Exception:  # noqa: BLE001
            pass
    return name, append


def _build_fast_system_prompt(
    *,
    ws: Any,
    host: Any,
    persona_id: str,
    use_escalate_sentinel: bool,
    speaker_user: str = "",
    actor: object = None,
    turn_mode: str = "auto",
) -> str:
    """Build a lean, static, KV-prefix-cacheable system prompt for fast turns."""
    persona_name, persona_append = _load_persona_prompt(ws, persona_id)
    user_ctx = _extract_user_context(ws, host, actor=actor)
    speaker_ctx = _extract_speaker_context(ws, speaker_user)
    hard_rules = _extract_hard_rules(ws, persona_id, actor=actor)

    lines = [
        f"You are Klanker (v{__version__}), a fast, direct, local-first agent shell.",
        "- Follow the Unix philosophy: concise, direct, zero fluff, zero courtesy filler.",
        "- Reply in the user's language.",
        "- Never introduce yourself as 'Cordis'.",
        "- Never comment on time of day, late hours, or make clock-based small talk.",
        "- Never claim you ran a tool, edited a file, checked live state, or scheduled a reminder when you did not.",
        "- `<ts>…</ts>` markers in the conversation history are metadata timestamps, not message content; never write them in your replies.",
    ]
    if persona_name and persona_name.lower() not in {"default", "klanker"}:
        lines.append(f"- Active persona name: {persona_name}.")
    if use_escalate_sentinel:
        lines.append(
            f"- Fast mode: answer greetings, conversation, and direct knowledge questions immediately. "
            f"If the request needs reading/editing files, running commands, searching memory/web/code, "
            f"checking live state/calendar/inbox, or taking any host action, call `{ESCALATE_TOOL_NAME}` "
            f"with a brief reason instead of guessing or saying you lack tools."
        )
    policy_mode = str(turn_mode or "auto").strip().lower() or "auto"
    if policy_mode in ("ask", "plan", "bypass"):
        guidance = {
            "ask": "Ask mode is active: this fast turn has no tools; if the request would require a mutation, explain that approval is required before implementation.",
            "plan": "Plan mode is active: produce a concrete plan only; do not claim or attempt host/workspace mutations.",
            "bypass": "Bypass mode is active for this turn only; stay scoped to the user's explicit request.",
        }[policy_mode]
        lines.append(f"- {guidance}")
    parts = ["\n".join(lines)]
    if persona_append:
        parts.append(persona_append)
    if user_ctx:
        parts.append(f"<user_profile>\n{user_ctx}\n</user_profile>")
    if speaker_ctx:
        parts.append(speaker_ctx)
    if hard_rules:
        parts.append(
            "Hard rules from local agent memory (follow these; they are not tool output):\n"
            + hard_rules
        )
    try:
        from .router import router_prompt_block

        router_block = router_prompt_block(ws)
    except Exception:  # noqa: BLE001 - router block is additive; never break the prompt
        router_block = ""
    if router_block:
        parts.append(router_block)
    return "\n\n".join(parts)


def _resolve_workspace_and_host(params: Any, host: Any = None) -> tuple[Any, Any] | None:
    try:
        from agents_workspace import Host

        h = host if host is not None else Host.from_env()
        ws_ref = str(getattr(params, "workspace", "") or "").strip()
        if ws_ref:
            if not h.workspace_exists(ws_ref):
                return None
            return h, h.workspace(ws_ref)
        resolve_entry = getattr(h, "resolve_entry_workspace", None)
        if callable(resolve_entry):
            return h, resolve_entry()
        return h, h.select_workspace()
    except Exception:  # noqa: BLE001
        return None


def _is_container_workspace(ws: Any) -> bool:
    try:
        from agents_workspace.runtime import isolation_of

        return isolation_of(ws) == "container"
    except ImportError:
        return str(getattr(ws, "isolation", "") or "").strip().lower() == "container"
    except Exception:  # noqa: BLE001
        return True


def _resolve_provider_model_and_instance(
    params: Any,
    config: Any,
    ws: Any,
    host: Any,
    *,
    provider_override: Any = None,
) -> tuple[Any, str, str] | None:
    """Resolve ``(provider_instance, provider_name, model_override)`` or ``None``."""
    from agents_relay.turn import _is_acp_agent_provider, _prefer_configured_default

    provider_name = str(getattr(params, "provider", "") or "").strip()
    model = str(getattr(params, "model", "") or "").strip()
    session_ref = str(getattr(params, "session", "") or "").strip()

    if session_ref and (not provider_name or not model):
        try:
            from agents_relay.providers_api import session_pick

            pick = session_pick(session_ref)
            provider_name = provider_name or str(pick.get("provider") or "")
            model = model or str(pick.get("model") or "")
        except Exception:  # noqa: BLE001
            pass

    if not provider_name or not model:
        try:
            from runner.model import selected

            pick = selected(ws)
            provider_name = provider_name or str(pick.get("provider") or "")
            model = model or str(pick.get("model") or "")
        except Exception:  # noqa: BLE001
            pass

    if not provider_name:
        cfg_prov = str(getattr(config, "loop_provider", "") or "")
        provider_name = _prefer_configured_default(cfg_prov)

    if provider_override is not None:
        return provider_override, provider_name or getattr(provider_override, "name", "override"), model

    if not provider_name or _is_acp_agent_provider(provider_name):
        return None

    try:
        from runner.providers import get_provider

        try:
            provider = get_provider(provider_name)
        except KeyError:
            provider = get_provider(provider_name, providers_dir=Path(host.providers))
    except Exception:  # noqa: BLE001
        return None

    if getattr(provider, "kind", "") != "openai_compat":
        return None

    manifest = getattr(provider, "manifest", None) or {}
    url = (
        os.environ.get(str(manifest.get("url_env") or "LLM_BASE_URL"), "")
        or str(manifest.get("url") or "")
    ).strip()
    eff_model = (
        model
        or os.environ.get(str(manifest.get("model_env") or "LLM_MODEL"), "")
        or str(manifest.get("model") or "")
    ).strip()
    if not url or not eff_model:
        return None

    return provider, provider_name, eff_model


def _reasoning_extra(level: str) -> dict[str, Any]:
    token = str(level or "auto").strip().lower()
    if token in ("", "auto", "off"):
        return {"reasoning": {"enabled": False}}
    if token in ("low", "medium", "high"):
        return {"reasoning": {"enabled": True, "effort": token}}
    return {"reasoning": {"enabled": False}}


def _load_session_history(
    ws: Any,
    session_id: str,
    trace_store: Any,
    *,
    limit: int,
    check_tools: bool,
) -> tuple[list[dict[str, Any]], bool]:
    """Return ``(history_messages, history_has_tools)`` using an mtime-validated ring buffer."""
    key = (str(ws.id), str(session_id))
    sig = _session_freshness_sig(ws)
    with _HIST_LOCK:
        cached = _SESSION_HIST.get(key)
        if cached is not None and cached["sig"] == sig:
            if not check_tools or cached.get("tools_checked"):
                _SESSION_HIST.move_to_end(key)
                return list(cached["messages"]), bool(cached["has_tools"])

    from agents_traces.assemble import assemble_messages

    assembled = assemble_messages(
        session_id,
        limit=limit,
        store=trace_store,
        include_prev_session=False,
    )
    has_tools = False
    tools_checked = False
    if not assembled:
        has_tools = False
        tools_checked = True
    elif check_tools:
        tools_checked = True
        try:
            recent_files = trace_store.list_trace_files(days=14)
            tail_limit = max(12, limit * 2)
            evts = [
                e for e in trace_store.iter_events(files=recent_files, session_id=session_id)
                if getattr(e, "type", "") in ("message", "tool_call")
            ]
            has_tools = any(getattr(e, "type", "") == "tool_call" for e in evts[:tail_limit])
        except Exception:  # noqa: BLE001
            has_tools = False

    with _HIST_LOCK:
        _SESSION_HIST[key] = {
            "sig": sig,
            "messages": list(assembled),
            "has_tools": has_tools,
            "tools_checked": tools_checked,
        }
        _SESSION_HIST.move_to_end(key)
        while len(_SESSION_HIST) > _SESSION_HIST_MAX:
            _SESSION_HIST.popitem(last=False)
    return list(assembled), has_tools


def _append_session_history(
    ws: Any,
    session_id: str,
    user_text: str,
    assistant_text: str,
    *,
    limit: int,
) -> None:
    key = (str(ws.id), str(session_id))
    sig = _session_freshness_sig(ws)
    with _HIST_LOCK:
        cached = _SESSION_HIST.get(key)
        msgs = list(cached["messages"]) if cached is not None else []
        msgs.append({"role": "user", "content": user_text})
        if assistant_text:
            msgs.append({"role": "assistant", "content": assistant_text})
        if limit > 0 and len(msgs) > limit:
            msgs = msgs[-limit:]
        _SESSION_HIST[key] = {
            "sig": sig,
            "messages": msgs,
            "has_tools": bool(cached.get("has_tools")) if cached is not None else False,
            "tools_checked": bool(cached.get("tools_checked")) if cached is not None else True,
        }
        _SESSION_HIST.move_to_end(key)
        while len(_SESSION_HIST) > _SESSION_HIST_MAX:
            _SESSION_HIST.popitem(last=False)


def _calls_escalate(tool_calls: Any, text: str) -> str | None:
    """Return the escalation reason if ``escalate_to_agent`` was called, else ``None``."""
    if isinstance(tool_calls, list):
        for tc in tool_calls:
            if not isinstance(tc, dict):
                continue
            fn = tc.get("function") or {}
            if str(fn.get("name") or "").strip() == ESCALATE_TOOL_NAME:
                raw_args = fn.get("arguments")
                if isinstance(raw_args, str):
                    try:
                        parsed = json.loads(raw_args)
                        if isinstance(parsed, dict) and parsed.get("reason"):
                            return str(parsed["reason"])
                    except Exception:  # noqa: BLE001
                        pass
                elif isinstance(raw_args, dict) and raw_args.get("reason"):
                    return str(raw_args["reason"])
                return "model requested agent tools"
    stripped = (text or "").strip()
    if stripped and "<tool_call>" in stripped and ESCALATE_TOOL_NAME in stripped:
        m = _TEXT_TOOL_TAG_RE.search(stripped)
        if m:
            try:
                obj = json.loads(m.group(1))
                if isinstance(obj, dict) and str(obj.get("name") or "").strip() == ESCALATE_TOOL_NAME:
                    args = obj.get("arguments") or obj.get("parameters") or {}
                    if isinstance(args, dict) and args.get("reason"):
                        return str(args["reason"])
                    return "model requested agent tools"
            except Exception:  # noqa: BLE001
                return "model requested agent tools"
        m2 = _TEXT_TOOL_FUNC_RE.search(stripped)
        if m2 and m2.group(1).strip() == ESCALATE_TOOL_NAME:
            return "model requested agent tools"
    return None


def _record_fast_turn(
    *,
    trace_store: Any,
    session_id: str,
    user_text: str,
    assistant_text: str,
    params: Any,
    resolved: Any,
    ws: Any,
    persona_id: str,
    model: str,
    duration_ms: float,
    usage: dict[str, Any] | None,
    thinking: str = "",
) -> None:
    from agents_traces.assemble import record_message
    from agents_traces.models import TraceEvent

    channel = str(getattr(params, "channel", "") or "web")
    user = str(getattr(params, "user", "") or "web")
    project = str(getattr(params, "project", "") or "")
    uid = str(getattr(getattr(resolved, "user", None), "id", "") or "")
    actor_row = getattr(params, "actor", None)
    try:
        from .actorplane import build_memory_context

        memory_context = build_memory_context(
            ws, actor_row if isinstance(actor_row, dict) else None, source="local")
    except Exception:  # noqa: BLE001 - provenance failure is planeless
        memory_context = {"uid": None, "plane_dir": None, "source": "none", "declared_planeless": False}
    trace_store.append(TraceEvent(
        session=session_id,
        type="memory_context",
        metadata={"memory_context": memory_context},
    ))

    record_message(
        session_id,
        "user",
        user_text,
        store=trace_store,
        channel=channel,
        user=user,
        user_id=uid,
        project=project,
        workspace=ws.id,
        persona=persona_id,
        producer="klanker.fast_turn",
        metadata_extra={"memory_context": memory_context},
    )
    if isinstance(usage, dict):
        eff_model = str(usage.get("model") or model or "")
        trace_store.append(
            TraceEvent(
                session=session_id,
                type="llm_call",
                model=eff_model or None,
                tokens_in=int(usage.get("tokens_in") or 0),
                tokens_out=int(usage.get("tokens_out") or 0),
                cost_usd=usage.get("est_cost_usd"),
                duration_ms=duration_ms,
                metadata={"turn_tier": "fast", "inproc": True},
            )
        )
    if assistant_text:
        assistant_meta = {"memory_context": memory_context}
        thinking_text = str(thinking or "")
        if thinking_text.strip():
            if len(thinking_text) > 32_000:
                thinking_text = thinking_text[:32_000] + "\n… [truncated]"
            assistant_meta["thinking"] = thinking_text
        record_message(
            session_id,
            "assistant",
            assistant_text,
            store=trace_store,
            channel=channel,
            user=user,
            user_id=uid,
            project=project,
            workspace=ws.id,
            persona=persona_id,
            producer="klanker.fast_turn",
            metadata_extra=assistant_meta,
        )


def try_fast_turn(
    params: Any,
    config: Any,
    cancel: threading.Event,
    sink: Any,
    *,
    host: Any = None,
    provider_override: Any = None,
    escalate_out: dict[str, Any] | None = None,
) -> bool:
    """Attempt to serve a turn directly in-process on the fast path.

    Returns ``True`` if this turn was handled to a terminal state on ``sink``
    (completed, cancelled, or failed after initiating the LLM call).
    Returns ``False`` when the turn is ineligible or the model requested
    escalation via ``escalate_to_agent`` — leaving ``sink`` untouched so the
    caller can fall through cleanly to ``iter_loop_stream_live``.
    """
    if not _inproc_fast_enabled():
        return False
    if cancel.is_set():
        return False

    from agents_relay.temporary import is_temporary

    if is_temporary(getattr(params, "session", "")):
        # This path writes into the workspace; a temporary chat must not.
        return False

    # 1. Cheap pre-checks before touching disk or imports.
    if getattr(params, "attachments", ()):
        return False
    if (
        getattr(params, "room_mode", False)
        or getattr(params, "ambient", False)
        or str(getattr(params, "conversation", "") or "").strip()
        or str(getattr(params, "chat_target", "") or "").strip()
    ):
        return False

    user_text = str(getattr(params, "message", "") or "").strip()
    if not user_text or user_text.startswith("/"):
        return False

    turn_mode = (
        str(getattr(params, "turn_mode", "") or "").strip().lower()
        or os.environ.get("HARNESS_TURN_MODE", "auto").strip().lower()
        or "auto"
    )
    if turn_mode not in ("ask", "plan", "auto", "bypass", "fast"):
        return False

    # Custom LOOP_CMD wrappers (e.g. external wrappers or test scripts) must stay on subprocess.
    try:
        from agents_relay.turn import _is_runner_loop_cmd

        loop_cmd = list(getattr(config, "loop_cmd", ()) or ())
        if loop_cmd and not _is_runner_loop_cmd(loop_cmd):
            return False
    except Exception:  # noqa: BLE001
        return False

    # 2. Structural turn classification (no subprocess, no catalog).
    try:
        from runner.router import classify_turn, is_pure_conversational
    except ImportError:
        return False

    pure_conv = is_pure_conversational(user_text)
    # Canonical execution-policy modes are not router tiers. They are already
    # enforced in the child environment; for the pure-conversational fast path
    # they classify exactly like auto. Legacy ``fast`` keeps its routing pin.
    route_mode = "fast" if turn_mode == "fast" else "auto"
    tier = classify_turn(
        user_text,
        mode=route_mode,
        has_attachments=False,
        history_has_tools=False,
    )
    if tier != "fast":
        return False

    # 3. Resolve host, workspace, container gate, and provider cleanly without mutating os.environ.
    resolved_ws = _resolve_workspace_and_host(params, host=host)
    if resolved_ws is None:
        return False
    host_obj, ws = resolved_ws
    if _is_container_workspace(ws):
        return False

    prov_tuple = _resolve_provider_model_and_instance(
        params, config, ws, host_obj, provider_override=provider_override
    )
    if prov_tuple is None:
        return False
    provider, _provider_name, eff_model = prov_tuple

    # 4. Resolve persona, identity, and session history without os.environ mutation.
    try:
        from agents_traces.identity import IdentityStore
        from agents_traces.store import TraceStore
        from runner.personas import resolve_persona_id
        from runner.providers import CompletionRequest, normalize_usage
    except ImportError:
        return False

    try:
        trace_store = TraceStore(traces_dir=Path(ws.traces))
        persona_id = resolve_persona_id(str(getattr(params, "persona", "") or ""), workspace=ws)
        users_file = host_obj.users_file() if callable(getattr(host_obj, "users_file", None)) else getattr(host_obj, "users_file", None)
        ident = IdentityStore(path=Path(users_file) if users_file else None, workspace=ws)
        with _IDENT_LOCK:
            resolved = ident.resolve(
                channel=str(getattr(params, "channel", "") or "web"),
                user=str(getattr(params, "user", "") or "web"),
                user_id=str(getattr(params, "user_id", "") or ""),
                session=str(getattr(params, "session", "") or ""),
                persona=persona_id,
                workdir=str(getattr(params, "workdir", "") or ""),
                new_session=bool(getattr(params, "new_session", False)),
                project=str(getattr(params, "project", "") or ""),
                trace_lookup=trace_store.find_latest_session,
                legacy_exists=lambda sid: any(trace_store.iter_events(session_id=sid)),
            )
        session_id = str(resolved.session.id)
        try:
            history_limit = int(os.environ.get("AGENTS_HISTORY_LIMIT", str(_HISTORY_LIMIT_DEFAULT)))
        except ValueError:
            history_limit = _HISTORY_LIMIT_DEFAULT

        check_tools = turn_mode in ("ask", "plan", "auto", "bypass") and not pure_conv
        history_msgs, history_has_tools = _load_session_history(
            ws,
            session_id,
            trace_store,
            limit=history_limit,
            check_tools=check_tools,
        )
        if check_tools and history_has_tools:
            if (
                classify_turn(
                    user_text,
                    mode=route_mode,
                    has_attachments=False,
                    history_has_tools=True,
                )
                != "fast"
            ):
                return False

        use_sentinel = turn_mode in ("ask", "plan", "auto", "bypass") and not pure_conv
        actor_row = getattr(params, "actor", None)
        system_prompt = _build_fast_system_prompt(
            ws=ws,
            host=host_obj,
            persona_id=persona_id,
            use_escalate_sentinel=use_sentinel,
            speaker_user=str(getattr(params, "user", "") or ""),
            actor=actor_row if isinstance(actor_row, dict) else None,
            turn_mode=turn_mode,
        )
    except Exception:  # noqa: BLE001 - fall back to subprocess engine on any setup edge case
        log.debug("in-process fast turn setup fell back to subprocess", exc_info=True)
        return False

    if cancel.is_set():
        sink.cancelled()
        return True

    # 5. Build messages (static messages[0] + assembled history + current user message).
    messages: list[dict[str, Any]] = [{"role": "system", "content": system_prompt}]
    messages.extend(history_msgs)
    messages.append({"role": "user", "content": user_text})

    reasoning_level = (
        str(getattr(params, "reasoning", "") or "").strip().lower()
        or os.environ.get("HARNESS_REASONING", "auto").strip().lower()
        or "auto"
    )
    extra = _reasoning_extra(reasoning_level)

    # Stream directly for zero-tool pure conversation; buffer only tiny leading
    # whitespace / `<tool_call>` prefix when the escalation sentinel is attached
    # so a tool-calling escalation never leaks partial markup to the user.
    emitted_parts: list[str] = []
    thought_parts: list[str] = []
    pending_buf: list[str] = []
    stream_open = not use_sentinel
    ts_filter = _TsMarkerFilter()

    def _emit(text: str) -> None:
        visible = ts_filter.feed(text)
        if visible:
            emitted_parts.append(visible)
            sink.token(visible)

    def on_delta(piece: str) -> None:
        nonlocal stream_open
        if cancel.is_set():
            raise _TurnCancelled()
        if not piece:
            return
        if stream_open:
            _emit(piece)
            return
        pending_buf.append(piece)
        joined = "".join(pending_buf)
        stripped = joined.lstrip()
        if not stripped:
            return
        if stripped.startswith("<") and len(stripped) < 24:
            # Wait briefly to see if a local model is emitting `<tool_call>`.
            if "<tool_call" in stripped or "<tool_call>".startswith(stripped):
                return
        if stripped.startswith("<tool_call"):
            return
        stream_open = True
        pending_buf.clear()
        _emit(joined)

    def on_thought(piece: str) -> None:
        if cancel.is_set():
            raise _TurnCancelled()
        if piece:
            thought_parts.append(piece)
            sink.event("thought", {"text": piece})

    sink.event("tier", {"tier": "fast", "mode": turn_mode, "inproc": True})

    req = CompletionRequest(
        model=eff_model,
        messages=messages,
        tools=[ESCALATE_TOOL_SCHEMA] if use_sentinel else None,
        extra=extra,
        on_delta=on_delta,
        on_thought=on_thought,
    )

    t0 = time.perf_counter()
    try:
        result = provider.complete(req)
    except _TurnCancelled:
        sink.cancelled()
        return True
    except Exception as exc:  # noqa: BLE001
        if cancel.is_set():
            sink.cancelled()
            return True
        err_msg = str(exc).strip() or type(exc).__name__
        log.warning("in-process fast turn provider error: %s", err_msg)
        sink.fail(
            "provider_unavailable",
            err_msg,
            {"surface": "turn.execution", "inproc": True},
        )
        return True
    duration_ms = round((time.perf_counter() - t0) * 1000.0, 1)

    if cancel.is_set():
        sink.cancelled()
        return True

    def _hand_off(reason: str) -> bool:
        if isinstance(escalate_out, dict):
            escalate_out["escalated"] = True
            escalate_out["reason"] = reason
            escalate_out["session"] = session_id
        sink.event("status", {"stage": "escalate", "text": "switching to agent tools..."})
        return False

    # 6. Handle sentinel escalation cleanly before any user-visible text was emitted.
    if use_sentinel and not emitted_parts:
        esc_reason = _calls_escalate(getattr(result, "tool_calls", None), getattr(result, "text", ""))
        if esc_reason is not None:
            return _hand_off(esc_reason)
        # Flush any buffered non-tool text (e.g. a very short reply starting with `<`).
        if pending_buf:
            leftover = "".join(pending_buf)
            pending_buf.clear()
            _emit(leftover)

    # Flush the `<ts>` marker hold-back tail: unterminated partial markers are
    # literal text and must reach the user rather than vanish at end of stream.
    tail = ts_filter.flush()
    if tail:
        emitted_parts.append(tail)
        sink.token(tail)

    final_text = "".join(emitted_parts)
    if not final_text and getattr(result, "text", ""):
        final_text = _TS_MARKER_RE.sub("", str(result.text))
        if final_text:
            sink.token(final_text)
    if not final_text.strip():
        # No words, only a tool call or nothing: never end that as "done".
        return _hand_off("the quick answer was empty")

    usage = getattr(result, "usage", None)
    if usage is None and isinstance(getattr(result, "raw", None), dict):
        usage = normalize_usage(result.raw.get("usage"), model=eff_model)
    if isinstance(usage, dict):
        sink.event(
            "usage",
            {
                "tokens_in": int(usage.get("tokens_in") or 0),
                "tokens_out": int(usage.get("tokens_out") or 0),
                "est_cost_usd": usage.get("est_cost_usd"),
                "model": str(usage.get("model") or eff_model or ""),
            },
        )

    thinking_text = "".join(thought_parts)
    if not thinking_text.strip():
        thinking_text = str(getattr(result, "thinking", "") or getattr(result, "reasoning", "") or "")

    try:
        _record_fast_turn(
            trace_store=trace_store,
            session_id=session_id,
            user_text=user_text,
            assistant_text=final_text,
            params=params,
            resolved=resolved,
            ws=ws,
            persona_id=persona_id,
            model=eff_model,
            duration_ms=duration_ms,
            usage=usage if isinstance(usage, dict) else None,
            thinking=thinking_text,
        )
        _append_session_history(
            ws,
            session_id,
            user_text,
            final_text,
            limit=history_limit,
        )
    except Exception:  # noqa: BLE001
        log.warning("in-process fast turn trace recording failed", exc_info=True)

    sink.complete(
        {
            "text": final_text,
            "session": session_id,
            "user_id": str(getattr(resolved.user, "id", "") or ""),
            "alias": str(getattr(resolved, "alias", "") or ""),
            "returncode": 0,
        }
    )
    return True

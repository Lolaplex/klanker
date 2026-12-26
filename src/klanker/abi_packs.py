"""abi/v1 Rev 1 §6 domain verb packs — capability-resolved core providers.

The kernel dispatcher does not grow one verb per domain operation.  Pack
verbs are *capabilities* (``memory.list``, ``voice.synthesize``, …) resolved
through the ordinary ``capability.resolve`` / ``capability.invoke`` path and
served by thin providers that delegate to the real suite adapters — the same
seams the legacy ``/v1/klanker/*`` and ``/v1/providers*`` wire routes call.
No pack reimplements an engine.

Honesty contract (megaplan wave A4):

- A verb whose suite seam is not importable is never registered, so
  ``capability.resolve`` answers ``missing`` and ``capability.invoke`` fails
  with ``missing_capability``.  Nothing emulates a provider.
- ``voice.duplex`` is declared-missing forever over abi/v1 SSE — the
  transport cannot carry live browser microphone upstream.
- ``secret.get`` is declared-forbidden: the spec has no read-back verb;
  secrets are host-mediated use only (``secret.set``/``secret.delete`` and
  name-only inventory exist).
- ``agents-memory``'s typed store (``search_memory``/``add_memory`` and the
  active-skills toggle) is ambient-workspace bound: it only operates on the
  workspace ``agents_workspace.Workspace.from_env()`` resolves.  When the
  verb scope names a different workspace the binding fails with
  ``missing_capability`` rather than silently querying the wrong store —
  ambient scope must never leak through an abi/v1 verb.
- Provider outputs never carry secret values, only names/status.  Provider
  rows themselves follow the ``_PRIVATE_ROW_KEYS`` convention: grant metadata
  never crosses the wire.

Every pack verb is operator control-plane mediated (``operator:control-plane``
grant) — the established convention for ``jobs.*``/``approval.*`` control
verbs.  Plugin caller classes can therefore never resolve them; granting
plugins domain access is a P4+ surface decision, not a pack default.
"""
from __future__ import annotations

import base64
import json
import os
import shutil
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable

from .kernel.errors import VerbError, missing_capability

_KERNEL_GRANT = "operator:control-plane"
_OBJECT_SCHEMA: dict[str, Any] = {"type": "object"}


def _provider_id(verb: str) -> str:
    return f"core.{verb}"


# ---------------------------------------------------------------------------
# scope + adapter plumbing


def _scope_workspace(kernel, scope: dict[str, Any]):
    """Resolve the scope workspace through the kernel's own authority check."""
    return kernel._workspace(str(scope.get("workspace_id") or ""))


def _ambient_store_workspace(kernel, scope: dict[str, Any], *, surface: str):
    """Return the scope workspace only when it IS the ambient agents-memory
    store; otherwise fail loud.

    ``agents_memory`` module-level query/write functions bind to
    ``Workspace.from_env()`` — there is no workspace-parameterized query seam
    in the suite yet.  Silently serving a different scope's ``memory.query``
    out of the ambient store would be the hidden ambient scope Rev 1 §3
    forbids, so a mismatch answers ``missing_capability``.
    """
    ws = _scope_workspace(kernel, scope)
    try:
        from agents_workspace import Workspace

        ambient = Workspace.from_env()
    except Exception as exc:  # noqa: BLE001
        raise missing_capability(
            "agents-memory typed store is ambient-workspace bound and the ambient workspace is not resolvable",
            wave="A4",
            surface=surface,
        ) from exc
    try:
        same = Path(ambient.dir).resolve() == Path(ws.dir).resolve()
    except Exception:  # noqa: BLE001
        same = False
    if not same:
        raise missing_capability(
            "agents-memory typed store serves only the ambient workspace; the scope workspace is not the ambient store",
            wave="A4",
            surface=surface,
        )
    return ws


def _adapter_call(fn, *, surface: str):
    """Map adapter failures onto the abi/v1 taxonomy: ValueError is a request
    problem, anything else is the provider failing — never an internal fault."""
    try:
        return fn()
    except VerbError:
        raise
    except ValueError as exc:
        raise VerbError("invalid_request", str(exc), {"surface": surface}) from exc
    except Exception as exc:  # noqa: BLE001
        raise VerbError(
            "provider_unavailable",
            f"pack provider adapter failed: {type(exc).__name__}: {exc}",
            {"surface": surface},
        ) from exc


def _require_str(params: dict[str, Any], key: str, surface: str) -> str:
    value = params.get(key)
    if not isinstance(value, str) or not value.strip():
        raise VerbError("invalid_request", f"{surface} requires a non-empty string param {key!r}")
    return value


def _importable(*modules: str) -> str | None:
    """Probe: return a missing-reason when any anchor module is absent."""
    import importlib.util

    for name in modules:
        try:
            if importlib.util.find_spec(name) is None:
                return f"suite adapter {name!r} is not installed"
        except (ImportError, ValueError):
            return f"suite adapter {name!r} is not importable"
    return None


def _groq_probe(kernel) -> str | None:
    missing = _importable("agents_relay.voice")
    if missing:
        return missing
    cfg = kernel.relay_config
    if not str(getattr(cfg, "groq_api_key", "") or "").strip():
        return "voice STT/TTS needs a configured GROQ_API_KEY in the relay config"
    return None


STT_PROVIDERS = ("groq", "openai", "local-whisper", "faster-whisper")
TTS_PROVIDERS = ("groq", "openai", "azure", "local")


def _secret_value(name: str) -> str:
    if os.environ.get(name, "").strip():
        return os.environ[name].strip()
    try:
        from agents_workspace import resolve_secret

        return resolve_secret(name, scope="host").strip()
    except Exception:  # noqa: BLE001
        return ""


def _ws_media_choice(ws, key: str, env_name: str, default: str) -> str:
    env = os.environ.get(env_name, "").strip().lower()
    if env:
        return env
    if ws is not None:
        try:
            data = json.loads(Path(ws.config).read_text(encoding="utf-8"))
            value = str(data.get(key) or "").strip().lower()
            if value:
                return value
        except Exception:  # noqa: BLE001
            pass
    try:
        from .onboarding import read_progress

        setup = read_progress(workspace=str(getattr(ws, "id", "") or "")).get("setup") or {}
        value = str(setup.get(key) or "").strip().lower()
        if value:
            return value
    except Exception:  # noqa: BLE001
        pass
    return default


def _canonical_stt(provider: str) -> str:
    return "local-whisper" if provider == "faster-whisper" else provider


def _stt_provider(ws=None) -> str:
    return _canonical_stt(_ws_media_choice(ws, "stt_provider", "KLANKER_STT_PROVIDER", "groq"))


def _tts_provider(ws=None) -> str:
    return _ws_media_choice(ws, "tts_provider", "KLANKER_TTS_PROVIDER", "groq")


def _agents_voice_key(provider: str) -> str:
    try:
        from agents_voice.config import load_config

        return load_config().get_key(provider).strip()
    except Exception:  # noqa: BLE001
        return ""


def _voice_probe(kernel, kind: str) -> str | None:
    provider = _stt_provider(None) if kind == "stt" else _tts_provider(None)
    if provider == "groq":
        return _groq_probe(kernel)
    if kind == "stt":
        if provider == "openai":
            return None if _secret_value("OPENAI_API_KEY") else "STT provider openai needs OPENAI_API_KEY in the host vault or environment"
        if provider == "local-whisper":
            missing = _importable("faster_whisper")
            return missing or None
        return f"unknown STT provider {provider!r}; expected one of {', '.join(STT_PROVIDERS)}"
    missing = _importable("agents_voice")
    if missing:
        return missing
    if provider == "openai":
        return None if (_secret_value("OPENAI_API_KEY") or _agents_voice_key("openai")) else "TTS provider openai needs OPENAI_API_KEY in the host vault or environment"
    if provider == "azure":
        return None if (_secret_value("AZURE_SPEECH_KEY") or _secret_value("AZURE_TTS_KEY") or _agents_voice_key("azure")) else "TTS provider azure needs AZURE_SPEECH_KEY in the host vault or environment"
    if provider == "local":
        try:
            from .onboarding import _local_tts_base_url, _openai_models_probe

            url = _local_tts_base_url()
            ok, detail = _openai_models_probe(url, timeout=0.8)
        except Exception as exc:  # noqa: BLE001
            return f"local TTS probe failed: {type(exc).__name__}: {exc}"
        return None if ok else f"TTS provider local endpoint {url} is not ready: {detail}"
    return f"unknown TTS provider {provider!r}; expected one of {', '.join(TTS_PROVIDERS)}"


def _probe_stt(kernel) -> str | None:
    return _voice_probe(kernel, "stt")


def _probe_tts(kernel) -> str | None:
    return _voice_probe(kernel, "tts")


def _confined(root: Path, rel: str, *, surface: str) -> Path:
    from .mgmt import _safe_write_rel

    target, status, err = _safe_write_rel(root, rel)
    if target is not None:
        return target
    code = {400: "invalid_request", 403: "forbidden"}.get(status, "not_found")
    raise VerbError(code, err or f"{surface}: path rejected", {"surface": surface})


def _store_conn(ws):
    """Open the workspace store, or None when the workspace has none yet."""
    from agents_store.db import connect

    store_db = Path(getattr(ws, "store_db", "") or (Path(ws.dir) / "store.db"))
    if not store_db.is_file():
        return None
    return connect(store_db, check_same_thread=False)


def _session_extra(conn, session_id: str) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for attr, value in conn.execute(
        "SELECT a, v FROM v_current WHERE e = ? AND a IN ('session:title','session:last_active','session:deleted')",
        (f"session:{session_id}",),
    ):
        key = attr.split(":", 1)[1]
        out[key] = value == "true" if key == "deleted" else value
    return out


# ---------------------------------------------------------------------------
# session.* — klanker.session / msgsync datoms + agents-relay notifications


def _b_session_list(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    conn = _store_conn(ws)
    if conn is None:
        return {"sessions": []}
    from .session import session_view

    include_deleted = bool(params.get("include_deleted"))
    try:
        sids = sorted(
            row[0]
            for row in conn.execute("SELECT DISTINCT substr(e, 9) FROM v_current WHERE e GLOB 'session:*'")
            if row[0]
        )
        rows = []
        for sid in sids:
            extra = _session_extra(conn, sid)
            if extra.get("deleted") and not include_deleted:
                continue
            rows.append({"session": sid, **session_view(conn, sid), **extra})
    finally:
        conn.close()
    return {"sessions": rows}


def _b_session_get(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    sid = _require_str(params, "session_id", "session.get")
    conn = _store_conn(ws)
    if conn is not None:
        from .session import session_view

        try:
            exists = conn.execute("SELECT 1 FROM v_current WHERE e = ? LIMIT 1", (f"session:{sid}",)).fetchone()
            if exists:
                return {"session": sid, "workspace": str(getattr(ws, "id", "") or ""), **session_view(conn, sid), **_session_extra(conn, sid)}
        finally:
            conn.close()
    raise VerbError("not_found", "session not found in this workspace store", {"session_id": sid})


def _b_session_fork(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    source = _require_str(params, "source_session", "session.fork")
    new_id = params.get("new_session")
    if new_id is not None and not isinstance(new_id, str):
        raise VerbError("invalid_request", "session.fork new_session must be a string")
    through = params.get("through_message")
    if through is not None and (not isinstance(through, int) or isinstance(through, bool)):
        raise VerbError("invalid_request", "session.fork through_message must be an integer")
    from .fork import fork_session

    try:
        sid = fork_session(source, new_id or "", traces_dir=Path(ws.traces), through_message=through)
    except ValueError as exc:
        msg = str(exc)
        code = "not_found" if "unknown or empty" in msg else "invalid_request"
        raise VerbError(code, msg, {"surface": "session.fork"}) from exc
    return {"session": sid, "source_session": source, "workspace": str(getattr(ws, "id", "") or "")}


def _b_session_switch(kernel, params, _caller, scope):
    """The same checkpoint → rebind → cleanup projection ``klanker session
    switch`` performs; failover/takeover stays explicit (``force``)."""
    ws = _scope_workspace(kernel, scope)
    sid = _require_str(params, "session_id", "session.switch")
    new_host = _require_str(params, "host_id", "session.switch")
    force = bool(params.get("force"))
    from .session import _switch_checkout, remove_worktree, session_view, switch_host
    from .session import _notify_sync

    conn = _store_conn(ws)
    if conn is None:
        raise VerbError("not_found", "workspace has no session store", {"session_id": sid})
    try:
        view = session_view(conn, sid)
        checkout = _switch_checkout(ws, view)
        old = str(view.get("host") or "")
        if old == new_host:
            return {"ok": True, "session": sid, "host": new_host, "already_bound": True}
        res = switch_host(conn, sid, new_host, repo=checkout, old_host=old, ws_id=str(getattr(ws, "id", "") or ""), force=force)
    finally:
        conn.close()
    if not res.get("bound"):
        status = int(res.get("status") or 0)
        code = "lease_conflict" if status == 409 and res.get("holder") else ("wip_unpushed" if status == 409 else "conflict")
        raise VerbError(code, str(res.get("error") or "session host switch refused"), {"session_id": sid, **{k: res.get(k) for k in ("status", "holder") if res.get(k)}})
    if checkout is not None and res.get("checkpoint") and not res["checkpoint"].get("unpushed"):
        remove_worktree(checkout, sid)
    return {"ok": True, "session": sid, "host": new_host, "checkpoint": res.get("checkpoint")}


def _b_session_notifications(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    from agents_relay.notifications import list_notifications

    limit = params.get("limit", 50)
    if not isinstance(limit, int) or isinstance(limit, bool) or limit < 1:
        raise VerbError("invalid_request", "session.notifications limit must be a positive integer")
    return list_notifications(
        kernel.relay_config,
        workspace=str(getattr(ws, "id", "") or scope.get("workspace_id") or ""),
        unread_only=bool(params.get("unread_only")),
        notif_type=str(params.get("notif_type") or ""),
        include_dismissed=bool(params.get("include_dismissed")),
        limit=min(limit, 500),
    )


# ---------------------------------------------------------------------------
# memory.* — workspace memory files + ambient-bound typed store


def _b_memory_list(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    from .mgmt import _memory_rows

    query = str(params.get("q") or "")
    return {"files": _memory_rows(ws, query)}


def _b_memory_read(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    rel = _require_str(params, "path", "memory.read")
    target = _confined(Path(ws.memory), rel, surface="memory.read")
    if not target.is_file():
        raise VerbError("not_found", "unknown memory file", {"path": rel})
    return {"path": rel, "content": target.read_text(encoding="utf-8", errors="replace")}


def _b_memory_write(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    rel = _require_str(params, "path", "memory.write")
    content = params.get("content")
    if not isinstance(content, str):
        raise VerbError("invalid_request", "memory.write requires string content")
    from .mgmt import _MAX_MEMORY_WRITE_BYTES, _write_text_atomic

    if len(content.encode("utf-8")) > _MAX_MEMORY_WRITE_BYTES:
        raise VerbError("invalid_request", "memory content too large", {"surface": "memory.write"})
    target = _confined(Path(ws.memory), rel, surface="memory.write")
    written = _write_text_atomic(target, content)
    return {"path": rel, "bytes": written}


def _b_memory_delete(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    rel = _require_str(params, "path", "memory.delete")
    from .mgmt import _safe_rel

    target = _safe_rel(Path(ws.memory), rel)
    if target is None or not target.is_file():
        raise VerbError("not_found", "unknown memory file", {"path": rel})
    target.unlink()
    return {"deleted": True, "path": rel}


def _recall_config_path(ws) -> Path:
    return Path(ws.config)


def _b_memory_recall_get(kernel, _params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    from .mgmt import _load_config

    cfg = _load_config(ws)
    recall = cfg.get("recall") if isinstance(cfg.get("recall"), dict) else {}
    return {"recall": {"enabled": bool(recall.get("enabled"))}}


def _b_memory_recall_set(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    import json

    if "enabled" not in params:
        raise VerbError("invalid_request", "memory.recall.set requires enabled")
    from .mgmt import _load_config

    cfg = _load_config(ws)
    recall = cfg.get("recall") if isinstance(cfg.get("recall"), dict) else {}
    recall["enabled"] = bool(params.get("enabled"))
    cfg["recall"] = recall
    target = _recall_config_path(ws)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
    return {"recall": {"enabled": recall["enabled"]}}


def _b_memory_query(kernel, params, _caller, scope):
    _ambient_store_workspace(kernel, scope, surface="memory.query")
    query = _require_str(params, "query", "memory.query")
    project = str(params.get("project") or "")
    limit = params.get("limit", 20)
    if not isinstance(limit, int) or isinstance(limit, bool) or limit < 1:
        raise VerbError("invalid_request", "memory.query limit must be a positive integer")
    from agents_memory.store import search_memory

    return {"hits": search_memory(query, project=project, limit=min(limit, 100))}


def _b_memory_add(kernel, params, _caller, scope):
    _ambient_store_workspace(kernel, scope, surface="memory.add")
    fact = _require_str(params, "fact", "memory.add")
    from agents_memory.store import add_memory

    receipt = add_memory(
        fact,
        kind=str(params.get("kind") or ""),
        name=str(params.get("name") or ""),
        project=str(params.get("project") or ""),
        collection=str(params.get("collection") or ""),
    )
    out = {"memory_id": str(receipt)}
    for field in ("sha256", "bytes", "written_at", "verified", "secrets_redacted"):
        value = getattr(receipt, field, None)
        if value is not None:
            out[field] = value
    return out


# ---------------------------------------------------------------------------
# skills.* — workspace skills dir + ambient active-skills toggle


def _b_skills_list(kernel, _params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    from .mgmt import _skills_rows

    return {"skills": _skills_rows(ws)}


def _b_skills_get(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    name = _require_str(params, "name", "skills.get")
    from .mgmt import _skill_md_read_path

    target, status, err = _skill_md_read_path(ws, name)
    if target is None:
        if status == 200:
            raise VerbError("not_found", "unknown skill", {"name": name})
        code = {400: "invalid_request", 403: "forbidden"}.get(status, "not_found")
        raise VerbError(code, err or "invalid skill name", {"name": name})
    if not target.is_file():
        raise VerbError("not_found", "unknown skill", {"name": name})
    return {"name": name, "content": target.read_text(encoding="utf-8", errors="replace")}


def _b_skills_write(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    name = _require_str(params, "name", "skills.write")
    content = params.get("content")
    if not isinstance(content, str):
        raise VerbError("invalid_request", "skills.write requires string content")
    from .mgmt import _MAX_SKILL_WRITE_BYTES, _skill_md_path, _write_text_atomic

    if len(content.encode("utf-8")) > _MAX_SKILL_WRITE_BYTES:
        raise VerbError("invalid_request", "skill content too large", {"surface": "skills.write"})
    target, status, err = _skill_md_path(ws, name)
    if target is None:
        code = {400: "invalid_request", 403: "forbidden"}.get(status, "not_found")
        raise VerbError(code, err or "invalid skill name", {"name": name})
    from .surface import WORKSPACE_SURFACE, validate_write

    issues = validate_write(f"skills/{name}/SKILL.md", content, WORKSPACE_SURFACE)
    errors = [i for i in issues if i.severity == "error"]
    if errors:
        raise VerbError(
            "invalid_request",
            errors[0].message,
            {"name": name, "issues": [i.to_dict() for i in issues]},
        )
    written = _write_text_atomic(target, content)
    return {"name": name, "bytes": written}


def _b_skills_delete(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    name = _require_str(params, "name", "skills.delete")
    from .mgmt import _skill_effective_entry, _skill_md_path

    skill_md, status, err = _skill_md_path(ws, name)
    target = skill_md.parent if skill_md is not None else None
    effective = _skill_effective_entry(ws, name)
    if effective is not None and effective.origin == "projection":
        raise VerbError(
            "conflict",
            "skill is a newer replicated projection; delete the source on its owning host",
            {"name": name},
        )
    if effective is None or target is None or not target.is_dir() or not (target / "SKILL.md").is_file():
        raise VerbError("not_found", "unknown skill", {"name": name})
    shutil.rmtree(target)
    return {"deleted": True, "name": name}


def _b_skills_enable(kernel, params, _caller, scope):
    _ambient_store_workspace(kernel, scope, surface="skills.enable")
    name = _require_str(params, "name", "skills.enable")
    from agents_memory.skills import enable_skill

    intensity = params.get("intensity")
    return enable_skill(name, str(intensity) if intensity else None)


def _b_skills_disable(kernel, params, _caller, scope):
    _ambient_store_workspace(kernel, scope, surface="skills.disable")
    name = _require_str(params, "name", "skills.disable")
    from agents_memory.skills import disable_skill

    return disable_skill(name)


# ---------------------------------------------------------------------------
# mcp.* — agents-harness runner mcp client + agents-relay acp/a2a


def _b_mcp_list(kernel, _params, _caller, _scope):
    from runner.mcp_client import load_mcp_config, server_map

    cfg = load_mcp_config()
    servers = server_map(cfg) if cfg else {}
    rows = []
    for name, spec in sorted(servers.items()):
        spec = spec if isinstance(spec, dict) else {}
        transport = "stdio" if spec.get("command") else ("http" if spec.get("url") else "unknown")
        rows.append({"name": name, "transport": transport, "disabled": bool(spec.get("disabled"))})
    return {"servers": rows}


def _b_mcp_describe(kernel, params, _caller, _scope):
    server = _require_str(params, "server", "mcp.describe")
    from runner.mcp_client import remote_modules

    tools = [
        {
            "name": str(row.get("mcp_tool") or ""),
            "verb": str(row.get("name") or ""),
            "description": str(row.get("rests_on") or ""),
            "read_only": bool(row.get("readOnlyHint")),
        }
        for row in remote_modules()
        if str(row.get("mcp_server") or "") == server
    ]
    return {"server": server, "tools": tools}


def _b_mcp_call(kernel, params, _caller, _scope):
    server = _require_str(params, "server", "mcp.call")
    tool = _require_str(params, "tool", "mcp.call")
    arguments = params.get("arguments")
    if arguments is not None and not isinstance(arguments, dict):
        raise VerbError("invalid_request", "mcp.call arguments must be an object")
    from runner.mcp_client import RemoteToolError, call_remote

    result = call_remote(server, tool, arguments or {})
    if isinstance(result, RemoteToolError):
        raise VerbError("provider_unavailable", str(result), {"server": server, "tool": tool})
    return {"server": server, "tool": tool, "result": str(result)}


def _b_mcp_agents(kernel, _params, _caller, _scope):
    from agents_relay.providers_api import acp_agent_candidates

    return {"agents": acp_agent_candidates()}


def _board_or_unavailable(result: dict[str, Any], *, surface: str) -> dict[str, Any]:
    if isinstance(result, dict) and result.get("ok") is False:
        raise VerbError(
            "provider_unavailable",
            str(result.get("error") or "a2a board request failed"),
            {"surface": surface},
        )
    return result


def _b_mcp_peers(kernel, params, _caller, _scope):
    from agents_relay.a2a import list_peers

    return _board_or_unavailable(
        list_peers(project=str(params.get("project") or ""), config=kernel.relay_config),
        surface="mcp.peers",
    )


def _b_mcp_mail(kernel, params, _caller, _scope):
    from agents_relay.a2a import handle_a2a_mail

    return _board_or_unavailable(handle_a2a_mail(dict(params), config=kernel.relay_config), surface="mcp.mail")


# ---------------------------------------------------------------------------
# usage.* — agents-traces instance ledger


def _usage_store(ws):
    from agents_traces.store import TraceStore

    return TraceStore(Path(ws.traces))


def _b_usage_stats(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    sid = str(params.get("session") or "").strip()
    if sid:
        from .session import validate_session_id

        try:
            sid = validate_session_id(sid)
        except ValueError as exc:
            raise VerbError("invalid_request", str(exc)) from exc
    days = params.get("days", 7)
    if not isinstance(days, int) or isinstance(days, bool) or days < 1 or days > 365:
        raise VerbError("invalid_request", "usage.stats days must be an integer in [1, 365]")
    from agents_traces.stats import compute_stats

    store = _usage_store(ws)
    if sid:
        events = store.get_events_for_session(sid)
    else:
        events = list(store.iter_events(files=store.list_trace_files(days=days)))
    return {"workspace": str(getattr(ws, "id", "") or ""), "stats": compute_stats(events)}


def _b_usage_sessions(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    days = params.get("days", 1)
    limit = params.get("limit", 50)
    for key, value in (("days", days), ("limit", limit)):
        if not isinstance(value, int) or isinstance(value, bool) or value < 1:
            raise VerbError("invalid_request", f"usage.sessions {key} must be a positive integer")
    return {"sessions": _usage_store(ws).list_sessions(days=min(days, 365), limit=min(limit, 500))}


# ---------------------------------------------------------------------------
# keyring.*/secret.* — host vault mediation; names/status only, never values


def _b_keyring_list(kernel, _params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    from agents_workspace import list_secret_names, secret_inventory

    return {
        "names": list_secret_names(host=kernel.host, ws=ws, scope="all"),
        "inventory": secret_inventory(host=kernel.host, ws=ws),
    }


def _b_secret_set(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    key = _require_str(params, "key", "secret.set")
    value = params.get("value")
    if not isinstance(value, str) or not value:
        raise VerbError("invalid_request", "secret.set requires a non-empty string value")
    vault_scope = str(params.get("scope") or "host")
    if vault_scope not in ("host", "workspace"):
        raise VerbError("invalid_request", "secret.set scope must be 'host' or 'workspace'")
    from agents_workspace import write_secret

    # The value crosses the wire once into the vault; the result carries only
    # the key name and target scope — no read-back ever leaves this provider.
    write_secret(key, value, host=kernel.host, ws=ws, scope=vault_scope)
    return {"key": key, "scope": vault_scope, "stored": True}


def _b_secret_delete(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    key = _require_str(params, "key", "secret.delete")
    vault_scope = str(params.get("scope") or "host")
    if vault_scope not in ("host", "workspace"):
        raise VerbError("invalid_request", "secret.delete scope must be 'host' or 'workspace'")
    from agents_workspace import delete_secret

    removed = delete_secret(key, host=kernel.host, ws=ws, scope=vault_scope)
    return {"key": key, "scope": vault_scope, "deleted": bool(removed)}


def _mediate_caller_gate(caller: dict[str, Any], verb: str) -> None:
    """secret.mediate* is the one pack surface a plugin may legitimately
    touch: a board/connector provider holds ``cap:secret.use`` (§12.5's
    `secret.use` need), operators hold the control-plane grant, and
    everything else — including remote ws_member devices — is refused."""
    from .kernel.callers import grant_allowed, is_plugin

    if is_plugin(caller):
        if not grant_allowed(caller, "cap:secret.use"):
            raise VerbError("forbidden", f"{verb} requires cap:secret.use for plugin callers")
    elif not grant_allowed(caller, _KERNEL_GRANT):
        raise VerbError("forbidden", f"{verb} requires {_KERNEL_GRANT}")


def _b_secret_mediate(kernel, params, caller, scope):
    _mediate_caller_gate(caller, "secret.mediate")
    key = _require_str(params, "key", "secret.mediate")
    purpose = _require_str(params, "purpose", "secret.mediate")
    vault_scope = str(params.get("scope") or "auto")
    if vault_scope not in ("auto", "host", "workspace"):
        raise VerbError("invalid_request", "secret.mediate scope must be 'auto', 'host', or 'workspace'")
    ttl = params.get("ttl_sec", 300)
    if not isinstance(ttl, int) or isinstance(ttl, bool):
        raise VerbError("invalid_request", "secret.mediate ttl_sec must be an integer")
    ws_id = str(params.get("workspace_id") or scope.get("workspace_id") or "")
    row = kernel.mediations.mint(
        key=key,
        purpose=purpose,
        scope=vault_scope,
        workspace_id=ws_id,
        ttl_sec=ttl,
        issuer=str(caller.get("id") or ""),
    )
    kernel._capability_audit(
        "secret-mediate",
        workspace_id=ws_id,
        key=key,
        scope=vault_scope,
        purpose=purpose,
        mediation_id=row["mediation_id"],
        issuer=str(caller.get("id") or ""),
    )
    return row


def _b_secret_mediate_revoke(kernel, params, caller, scope):
    _mediate_caller_gate(caller, "secret.mediate.revoke")
    mid = _require_str(params, "mediation_id", "secret.mediate.revoke")
    revoked = kernel.mediations.revoke(mid)
    kernel._capability_audit(
        "secret-mediate-revoke",
        mediation_id=mid,
        issuer=str(caller.get("id") or ""),
    )
    return {"mediation_id": mid, "revoked": bool(revoked)}


# ---------------------------------------------------------------------------
# secret.redact/detect — names-only prompt-protection helpers


def _known_secret_values(kernel, scope) -> dict[str, str]:
    ws = _scope_workspace(kernel, scope)
    from agents_workspace import list_secret_names, resolve_secret

    values: dict[str, str] = {}
    for name in list_secret_names(host=kernel.host, ws=ws, scope="all"):
        try:
            value = resolve_secret(name, host=kernel.host, ws=ws, scope="auto")
        except Exception:  # noqa: BLE001 - unavailable identities stay absent, never guessed
            continue
        if isinstance(value, str) and len(value) >= 8:
            values[str(name)] = value
    return values


def _b_secret_redact(kernel, params, _caller, scope):
    text = _require_str(params, "text", "secret.redact")
    from .secret_prompts import redact_known_secrets_by_name

    redacted, names = redact_known_secrets_by_name(text, _known_secret_values(kernel, scope))
    return {"redacted_text": redacted, "names": names, "count": len(names)}


def _b_secret_detect(kernel, params, _caller, _scope):
    text = _require_str(params, "text", "secret.detect")
    from .secret_prompts import detect_unsaved_secrets

    return detect_unsaved_secrets(text)


# ---------------------------------------------------------------------------
# workshop.* — bounded workspace+host+presence aggregate + map:* datoms (A5)


def _b_workshop_snapshot(kernel, params, _caller, _scope):
    from . import workshop as _workshop

    limit = params.get("workspace_limit")
    if limit is None:
        limit = _workshop.WORKSHOP_WORKSPACE_LIMIT
    if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 512:
        raise VerbError("invalid_request", "workshop.snapshot workspace_limit must be an int in [1, 512]")
    return _workshop.workshop_state(
        kernel.host,
        workspace_limit=limit,
        rpc_devices=kernel.host_rpc.devices(),
    )


def _b_workshop_hosts(kernel, _params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    from . import workshop as _workshop

    return _workshop.hosts_payload(ws, kernel.host_id)


def _workshop_map_conn(kernel, scope):
    """The scoped workspace's store.db, domains ensured — the only lawful
    map:* substrate (never a side file)."""
    ws = _scope_workspace(kernel, scope)
    from agents_store.db import connect as _connect

    from . import store_domains

    conn = _connect(ws.dir / "store.db")
    try:
        store_domains.ensure_domains(conn)
    except Exception:
        conn.close()
        raise
    return ws, conn


def _b_workshop_map_get(kernel, _params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    if not (ws.dir / "store.db").is_file():
        return {"workspace_id": ws.id, "objects": {}, "truncated": False}
    from . import workshop as _workshop

    ws, conn = _workshop_map_conn(kernel, scope)
    try:
        objects, truncated = _workshop.map_objects_map(conn)
        return {"workspace_id": ws.id, "objects": objects, "truncated": truncated}
    finally:
        conn.close()


def _emit_workshop_map_delta(kernel, ws_id: str, object_row: dict[str, Any]) -> None:
    def mutate(state: dict[str, Any]) -> None:
        row = (state.get("workspaces") or {}).get(ws_id)
        if row is not None:
            row.setdefault("map", {})[str(object_row["id"])] = object_row

    kernel.hub.publish_delta(
        "workshop", "patch",
        {"kind": "map.object", "workspace_id": ws_id, "object": object_row},
        mutate,
    )


def _b_workshop_map_set(kernel, params, _caller, scope):
    object_id = _require_str(params, "object_id", "workshop.map.set")
    if "\x00" in object_id or object_id != object_id.strip():
        raise VerbError("invalid_request", "workshop.map.set object_id is malformed")
    from . import workshop as _workshop

    fields = {k: params[k] for k in ("kind", "ref", "x", "y", "dock", "archived") if k in params}
    ws, conn = _workshop_map_conn(kernel, scope)
    try:
        result = _workshop.map_place(conn, object_id=object_id, **fields)
    finally:
        conn.close()
    row = result["object"]
    _emit_workshop_map_delta(kernel, ws.id, row)
    return {"workspace_id": ws.id, "object": row, "applied": result["applied"]}


def _b_workshop_map_remove(kernel, params, _caller, scope):
    object_id = _require_str(params, "object_id", "workshop.map.remove")
    from . import workshop as _workshop

    ws, conn = _workshop_map_conn(kernel, scope)
    try:
        objects, _ = _workshop.map_objects_map(conn)
        existing = objects.get(object_id)
        if existing is None:
            raise VerbError("not_found", "map object not found", {"workspace_id": ws.id, "object_id": object_id})
        result = _workshop.map_remove(conn, object_id=object_id)
    finally:
        conn.close()
    row = result["object"]
    _emit_workshop_map_delta(kernel, ws.id, row)
    return {"workspace_id": ws.id, "object": row, "applied": result["applied"]}


# ---------------------------------------------------------------------------
# board.* — the plugin.issues early slice: mediated-secret connector + pins
#
# The bearer never crosses the wire.  ``board.issues`` mints a mediation
# ticket in-process, redeems it via ``kernel.mediated_secret`` for exactly
# the duration of one streamable-HTTP MCP ``tools/call``, and revokes it —
# verb output carries metadata only.  ``board.pin``/``board.unpin`` are the
# synced ``board:project`` datom on the ``ws:<id>`` entity.


def _b_board_status(kernel, _params, _caller, scope):
    """Honest board-connector status: endpoint, pin, and whether the
    mediation key resolves — names/booleans only, never values."""
    ws = _scope_workspace(kernel, scope)
    from . import board as _board

    pin = None
    if (ws.dir / "store.db").is_file():
        ws2, conn = _workshop_map_conn(kernel, scope)
        try:
            pin = _board.read_pin(conn, ws.id)
        finally:
            conn.close()
    cfg = kernel.relay_config
    return {
        "workspace_id": ws.id,
        "configured": bool(_board.configured_url(kernel)),
        "board_url": _board.configured_url(kernel),
        "default_project": _board.default_project(kernel),
        "pinned_project": pin,
        "bearer": ("resolves" if _board.bearer_resolves(kernel, workspace_id=ws.id) else "missing"),
        "secret_key": _board.BOARD_SECRET_KEY,
        # live (unexpired, unrevoked) tickets — a revoked ticket is dead,
        # not pending
        "pending_tickets": sum(1 for t in kernel.mediations.pending() if not t["revoked"]),
        "transport": "streamable-http-mcp",
        "config_present": cfg is not None,
    }


def _b_board_issues(kernel, params, _caller, scope):
    """``issue_list`` over a mediated bearer — the Rev 4 §12.5 proof path.

    The MCP endpoint is ``{BOARD_URL}/mcp`` (streamable HTTP); the
    ``Authorization: Bearer`` header is built in-process from a minted+
    redeemed mediation ticket and never appears in params/results.  The
    tool's contract is ``{project: slug, deleted?: bool}`` — ``project``
    resolves param > BOARD_PROJECT > the workspace's synced pin."""
    ws = _scope_workspace(kernel, scope)
    from . import board as _board

    project = str(params.get("project") or "").strip()
    if not project:
        project = _board.default_project(kernel)
    if not project and (ws.dir / "store.db").is_file():
        ws2, conn = _workshop_map_conn(kernel, scope)
        try:
            project = _board.read_pin(conn, ws.id) or ""
        finally:
            conn.close()
    if not project:
        raise VerbError(
            "invalid_request",
            "board.issues needs a project — pass 'project', set BOARD_PROJECT, or board.pin the workspace",
            {"surface": "board.issues"},
        )
    arguments: dict[str, Any] = {"project": project}
    if "deleted" in params:
        arguments["deleted"] = bool(params["deleted"])
    result = _board.board_call(
        kernel,
        tool="issue_list",
        arguments=arguments,
        workspace_id=ws.id,
        issuer="board.issues",
    )
    return {
        "workspace_id": ws.id,
        "project": project,
        "result": result,
        "mediated": True,
    }


def _board_pin_scope(kernel, scope):
    """``board.pin`` writes to the scoped workspace's store only — pinning
    is scoped by construction, never ambient."""
    return _workshop_map_conn(kernel, scope)


def _emit_workshop_board_delta(kernel, ws_id: str, project: str | None) -> None:
    """Fold a pin write into the workshop projection — same mutate seam as
    ``map.object`` deltas; ``board_project`` is the ws-row field snapshot
    readers see."""

    def mutate(state: dict[str, Any]) -> None:
        row = (state.get("workspaces") or {}).get(ws_id)
        if row is not None:
            row["board_project"] = project

    kernel.hub.publish_delta(
        "workshop", "patch",
        {"kind": "board.pin", "workspace_id": ws_id, "project": project},
        mutate,
    )


def _b_board_pin(kernel, params, _caller, scope):
    project = _require_str(params, "project", "board.pin")
    from . import board as _board

    ws, conn = _board_pin_scope(kernel, scope)
    try:
        result = _board.pin(conn, workspace_id=ws.id, project=project)
    finally:
        conn.close()
    _emit_workshop_board_delta(kernel, ws.id, project)
    return {"workspace_id": ws.id, "project": project, "applied": result["applied"]}


def _b_board_unpin(kernel, _params, _caller, scope):
    from . import board as _board

    ws, conn = _board_pin_scope(kernel, scope)
    try:
        result = _board.unpin(conn, workspace_id=ws.id)
    finally:
        conn.close()
    _emit_workshop_board_delta(kernel, ws.id, None)
    return {"workspace_id": ws.id, "project": None, "applied": result["applied"]}


def _probe_board_connector(kernel) -> str | None:
    """Outbound verb probe: transport seam importable AND a configured
    endpoint — an unconfigured board is missing, never a fake target."""
    missing = _importable("klanker.board", "runner.mcp_client")
    if missing:
        return missing
    from . import board as _board

    return _board.available(kernel)


# ---------------------------------------------------------------------------
# files.*/docs.* — workspace workdir (agents-terminal readonly) + artifacts


def _workdir_root(ws, *, surface: str) -> Path:
    wd = getattr(ws, "workdir", None)
    if not wd or not Path(wd).is_dir():
        raise VerbError("not_found", "workspace workdir unavailable", {"surface": surface})
    return Path(wd).resolve()


def _readonly_call(fn, *, surface: str):
    from agents_terminal.readonly import ReadonlyError

    from .mgmt import _readonly_error_status

    try:
        return fn()
    except ReadonlyError as exc:
        status, message = _readonly_error_status(exc)
        code = {400: "invalid_request", 403: "forbidden", 404: "not_found", 413: "invalid_request"}.get(status, "invalid_request")
        raise VerbError(code, message, {"surface": surface}) from exc


def _b_files_list(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    root = _workdir_root(ws, surface="files.list")
    from agents_terminal.readonly import list_directory

    return _readonly_call(lambda: list_directory(root, str(params.get("path") or ".")), surface="files.list")


def _b_files_read(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    rel = _require_str(params, "path", "files.read")
    root = _workdir_root(ws, surface="files.read")
    from agents_terminal.readonly import read_file

    def run():
        try:
            offset = int(params.get("offset") or 1)
            limit = int(params.get("limit") or 2000)
        except (TypeError, ValueError) as exc:
            raise VerbError("invalid_request", "files.read offset/limit must be integers") from exc
        return read_file(root, rel, offset=offset, limit=limit)

    return _readonly_call(run, surface="files.read")


def _b_files_grep(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    query = _require_str(params, "q", "files.grep")
    root = _workdir_root(ws, surface="files.grep")
    from agents_terminal.readonly import grep_files

    def run():
        try:
            max_matches = int(params.get("max_matches") or 200)
        except (TypeError, ValueError) as exc:
            raise VerbError("invalid_request", "files.grep max_matches must be an integer") from exc
        return grep_files(
            root,
            query,
            str(params.get("path") or "."),
            glob=str(params.get("glob")) if params.get("glob") else None,
            ignore_case=bool(params.get("ignore_case")),
            max_matches=max_matches,
        )

    return _readonly_call(run, surface="files.grep")


def _b_files_git(kernel, params, _caller, scope):
    """Same payload as ``GET /v1/klanker/git`` — the shared projection lives in
    ``mgmt._git_status_payload`` so the ABI and legacy surfaces cannot drift."""
    ws = _scope_workspace(kernel, scope)
    from .mgmt import _git_status_payload, _workspace_git_target

    payload, error = _git_status_payload(_workspace_git_target(ws), str(params.get("file") or "").strip())
    if error is not None:
        status, message = error
        code = {400: "invalid_request", 403: "forbidden", 404: "not_found"}.get(status, "invalid_request")
        raise VerbError(code, message, {"surface": "files.git"})
    return payload


def _b_docs_artifacts(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    from agents_relay.artifacts import list_workspace_artifacts

    return {
        "artifacts": list_workspace_artifacts(
            ws,
            session=str(params.get("session") or ""),
            run=str(params.get("run") or ""),
        )
    }


# ---------------------------------------------------------------------------
# onboarding.* — klanker.onboarding first-run machinery + provider choices


def _onboarding_error(exc: Exception, *, surface: str) -> VerbError:
    from .onboarding import OnboardingError

    if isinstance(exc, OnboardingError):
        code = "not_found" if str(exc) == "The workspace is not on this host." else "invalid_request"
        return VerbError(code, str(exc), {"surface": surface})
    return VerbError("provider_unavailable", f"onboarding adapter failed: {type(exc).__name__}: {exc}", {"surface": surface})


def _b_onboarding_get(kernel, params, _caller, scope):
    _scope_workspace(kernel, scope)
    from .onboarding import read_progress

    try:
        return read_progress(workspace=str(scope.get("workspace_id") or ""), user=str(params.get("user") or ""))
    except Exception as exc:  # noqa: BLE001
        raise _onboarding_error(exc, surface="onboarding.get") from exc


def _b_onboarding_apply(kernel, params, _caller, scope):
    _scope_workspace(kernel, scope)
    action = _require_str(params, "action", "onboarding.apply")
    answers = params.get("answers")
    if answers is not None and not isinstance(answers, dict):
        raise VerbError("invalid_request", "onboarding.apply answers must be an object")
    from .onboarding import apply_progress

    try:
        return apply_progress(
            action,
            workspace=str(scope.get("workspace_id") or ""),
            user=str(params.get("user") or ""),
            page=str(params.get("page") or ""),
            answers=answers,
        )
    except Exception as exc:  # noqa: BLE001
        raise _onboarding_error(exc, surface="onboarding.apply") from exc


def _b_onboarding_providers(kernel, _params, _caller, _scope):
    from agents_relay.providers_api import provider_rows

    # provider_rows carries name/kind/models/key_configured booleans only —
    # never secret values — matching the legacy /v1/providers wire contract.
    return {"providers": provider_rows()}


# ---------------------------------------------------------------------------
# voice.* — agents-relay Groq batch seams; duplex stays honestly missing


def _b_voice_status(kernel, _params, _caller, _scope):
    cfg = kernel.relay_config
    groq = bool(str(getattr(cfg, "groq_api_key", "") or "").strip())
    out: dict[str, Any] = {
        "stt": groq,
        "tts": groq,
        "duplex": False,
        "duplex_reason": "abi/v1 SSE cannot carry live browser microphone upstream; v1 voice is push-to-talk/batch",
    }
    try:
        from agents_voice.config import load_config

        voice_cfg = load_config()
        out["provider"] = str(getattr(voice_cfg, "provider", "") or "")
        out["model"] = str(getattr(voice_cfg, "model", "") or "")
        out["voice"] = str(getattr(voice_cfg, "voice", "") or "")
    except Exception:  # noqa: BLE001 - voice.json may not exist yet
        out["provider"] = ""
    return out


def _transcribe_openai(target: Path, key: str) -> str:
    from agents_relay.voice import _multipart

    body, boundary = _multipart({"model": os.environ.get("KLANKER_OPENAI_STT_MODEL", "whisper-1"), "response_format": "json"}, "file", target)
    req = urllib.request.Request(
        "https://api.openai.com/v1/audio/transcriptions",
        data=body,
        headers={
            "Authorization": f"Bearer {key}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return str(data.get("text") or "").strip()


def _transcribe_local_whisper(target: Path) -> str:
    try:
        from faster_whisper import WhisperModel
    except ImportError as exc:
        raise VerbError(
            "provider_unavailable",
            "STT provider local-whisper requires the faster-whisper package",
            {"provider": "local-whisper", "surface": "voice.transcribe"},
        ) from exc
    model_name = os.environ.get("KLANKER_STT_MODEL", "").strip() or os.environ.get("KLANKER_WHISPER_MODEL", "").strip() or "small"
    model = WhisperModel(model_name, device="cpu", compute_type="int8")
    segments, _info = model.transcribe(str(target))
    return " ".join(str(getattr(seg, "text", "") or "").strip() for seg in segments).strip()


def _ears_eureka_url() -> str:
    """Configured eureka --ear base URL for STT, or '' when unset/uninstalled."""
    try:
        from agents_ears.config import load_config

        cfg = load_config()
        if cfg.stt_backend.lower() == "eureka" and cfg.eureka_url.strip():
            return cfg.eureka_url.strip()
    except Exception:  # noqa: BLE001 — agents-ears absent or config unreadable
        pass
    return ""


def _b_voice_transcribe(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    rel = _require_str(params, "path", "voice.transcribe")
    target = _confined(Path(ws.dir), rel, surface="voice.transcribe")
    if not target.is_file():
        raise VerbError("not_found", "audio file not found in workspace", {"path": rel})
    eureka_url = _ears_eureka_url()
    if eureka_url:
        from agents_ears.engine import EurekaAsr

        try:
            text = EurekaAsr(eureka_url).transcribe_file(target)
        except Exception as e:  # noqa: BLE001 — surface the real lane failure
            raise VerbError("unavailable", f"eureka ASR lane failed: {e}", {"surface": "voice.transcribe"})
        return {"text": text, "path": rel, "engine": "eureka-ear"}
    provider = _stt_provider(ws)
    if provider not in STT_PROVIDERS:
        raise VerbError(
            "provider_unavailable",
            f"unknown STT provider {provider!r}; configure KLANKER_STT_PROVIDER or onboarding stt_provider",
            {"provider": provider, "surface": "voice.transcribe"},
        )
    if provider == "groq":
        from agents_relay.voice import transcribe_audio

        key = str(kernel.relay_config.groq_api_key or "").strip()
        if not key:
            raise VerbError("provider_unavailable", "STT provider groq needs a configured GROQ_API_KEY", {"provider": provider})
        text = transcribe_audio(target, key)
        if not text:
            raise VerbError("provider_unavailable", "Groq transcription failed", {"provider": provider, "surface": "voice.transcribe"})
    elif provider == "openai":
        key = _secret_value("OPENAI_API_KEY")
        if not key:
            raise VerbError("provider_unavailable", "STT provider openai needs OPENAI_API_KEY in the host vault or environment", {"provider": provider})
        try:
            text = _transcribe_openai(target, key)
        except Exception as exc:  # noqa: BLE001
            raise VerbError("provider_unavailable", f"OpenAI transcription failed: {exc}", {"provider": provider, "surface": "voice.transcribe"}) from exc
    else:
        text = _transcribe_local_whisper(target)
    if not text:
        raise VerbError("provider_unavailable", f"STT provider {provider} returned no transcript", {"provider": provider, "surface": "voice.transcribe"})
    return {"text": text, "path": rel, "provider": provider}


def _tts_audio_format(blob: bytes) -> str:
    if blob.startswith(b"RIFF"):
        return "wav"
    if blob.startswith(b"ID3") or (len(blob) > 2 and blob[0] == 0xFF and (blob[1] & 0xE0) == 0xE0):
        return "mp3"
    return "bin"


def _synthesize_with_agents_voice(text: str, provider: str, *, model: str = "", voice: str = "") -> bytes:
    try:
        from agents_voice.config import PROVIDER_DEFAULTS, load_config
        from agents_voice.providers import synthesize_azure, synthesize_openai_compatible
    except ImportError as exc:
        raise VerbError("provider_unavailable", "TTS provider routing requires agents-voice", {"provider": provider, "surface": "voice.synthesize"}) from exc
    cfg = load_config()
    target = "custom" if provider == "local" else provider
    defaults = PROVIDER_DEFAULTS.get(target, PROVIDER_DEFAULTS["openai"])
    saved_for_target = str(cfg.provider or "").strip().lower() == target
    saved_model = str(cfg.model or "") if saved_for_target else ""
    saved_voice = str(cfg.voice or "") if saved_for_target else ""
    saved_base_url = str(cfg.base_url or "") if saved_for_target else ""
    cfg.provider = target
    cfg.model = model or saved_model or str(defaults.get("model") or "")
    cfg.voice = voice or saved_voice or str(defaults.get("voice") or "")
    cfg.base_url = (
        os.environ.get("KLANKER_TTS_BASE_URL", "").strip()
        or os.environ.get("VOICE_BASE_URL", "").strip()
        or saved_base_url
        or str(defaults.get("base_url") or "")
    ).rstrip("/")
    if target == "azure":
        cfg.azure_region = os.environ.get("KLANKER_AZURE_SPEECH_REGION", "").strip() or cfg.azure_region or str(defaults.get("region") or "")
    if target != "custom" and not cfg.get_key(target):
        raise VerbError(
            "provider_unavailable",
            f"TTS provider {provider} is missing its API key in the host vault or environment",
            {"provider": provider, "surface": "voice.synthesize"},
        )
    try:
        if target == "azure":
            return synthesize_azure(text, cfg)
        return synthesize_openai_compatible(text, cfg, provider_override=target)
    except VerbError:
        raise
    except Exception as exc:  # noqa: BLE001
        raise VerbError("provider_unavailable", f"TTS provider {provider} failed: {exc}", {"provider": provider, "surface": "voice.synthesize"}) from exc


def _b_voice_synthesize(kernel, params, _caller, scope):
    text = _require_str(params, "text", "voice.synthesize")
    ws = _scope_workspace(kernel, scope)
    provider = _tts_provider(ws)
    if provider not in TTS_PROVIDERS:
        raise VerbError(
            "provider_unavailable",
            f"unknown TTS provider {provider!r}; configure KLANKER_TTS_PROVIDER or onboarding tts_provider",
            {"provider": provider, "surface": "voice.synthesize"},
        )
    model = str(params.get("model") or "")
    voice = str(params.get("voice") or "")
    if provider == "groq":
        from agents_relay.voice import TTS_MODEL, TTS_VOICE, synthesize_speech

        key = str(kernel.relay_config.groq_api_key or "").strip()
        if not key:
            raise VerbError("provider_unavailable", "TTS provider groq needs a configured GROQ_API_KEY", {"provider": provider, "surface": "voice.synthesize"})
        blob = synthesize_speech(text, key, model=model or TTS_MODEL, voice=voice or TTS_VOICE)
    else:
        blob = _synthesize_with_agents_voice(text, provider, model=model, voice=voice)
    if not blob:
        raise VerbError("provider_unavailable", f"TTS provider {provider} returned no audio", {"provider": provider, "surface": "voice.synthesize"})
    fmt = "mp3" if provider == "groq" else _tts_audio_format(blob)
    return {"audio_base64": base64.b64encode(blob).decode("ascii"), "format": fmt, "bytes": len(blob), "provider": provider}


def _probe_voice_local(kernel) -> str | None:
    """Available when ANY local lane is usable: sherpa pack, or the
    qwentts sidecar lane (exes + GGUF pack, or an already-running server)."""
    missing = _importable("agents_voice.local", "agents_voice.models", "agents_voice.config")
    if missing:
        return missing
    from agents_voice.config import load_config, resolve_models_dir
    from agents_voice.models import list_packs

    models_dir = resolve_models_dir(load_config())
    packs = list_packs(models_dir)
    reasons = []
    try:
        import sherpa_onnx  # noqa: F401
    except ImportError:
        reasons.append("sherpa-onnx is not installed on this host (agents-voice local lane)")
    else:
        if any(p["present"] for k, p in packs.items() if k != "tts-qwentts"):
            return None
        reasons.append("no local tts pack present (agents-voice models fetch tts-melo)")
    # qwentts lane: a live server answers, or exes + GGUFs can spawn one
    try:
        from agents_voice.qwentts import _bin_dir, _ggufs

        _ggufs(models_dir)
        if _bin_dir() is not None:
            return None
        reasons.append("tts-qwentts GGUFs present but no exes (AGENTS_QWENTTS_BIN unset)")
    except Exception as e:  # noqa: BLE001
        reasons.append(f"qwentts lane unavailable: {e}")
    return "; ".join(reasons)


def _b_voice_speak(kernel, params, _caller, _scope):
    """Local TTS — sherpa-onnx OfflineTts over a fetched pack; pack
    'tts-qwentts' routes to the qwentts.cpp HTTP sidecar lane,
    'tts-llbspeak' to the native eureka-protocol worker. Wav bytes out."""
    text = _require_str(params, "text", "voice.speak")
    from agents_voice.config import load_config, resolve_models_dir
    from agents_voice.local import synthesize_local

    pack = str(params.get("pack") or "tts-melo")
    raw_voice = params.get("voice")
    sid, voicepack = 0, ""
    if raw_voice not in (None, ""):
        s = str(raw_voice)
        if s.lstrip("-").isdigit():
            sid = int(s)
        else:
            voicepack = s  # a cached clone name (agents-voice voicepack add) — needs pack=tts-zipvoice
    speed = float(params.get("speed") or 1.0)
    steps = int(params.get("steps") or 4)  # zipvoice decoder steps; ~linear cost, 2 = fast/low quality
    try:
        if pack == "tts-llbspeak":
            from agents_voice.llbspeak import synthesize_llbspeak

            wav = synthesize_llbspeak(
                text, resolve_models_dir(load_config()), voice=voicepack,
            )
        elif pack == "tts-qwentts":
            from agents_voice.qwentts import synthesize_qwentts

            wav = synthesize_qwentts(
                text, resolve_models_dir(load_config()), voice=voicepack,
            )
        else:
            wav = synthesize_local(
                text, resolve_models_dir(load_config()), pack=pack,
                sid=sid, speed=speed, voicepack=voicepack, num_steps=steps,
            )
    except VerbError:
        raise
    except Exception as e:  # noqa: BLE001
        raise VerbError("provider_unavailable", f"{type(e).__name__}: {e}", {"surface": "voice.speak"})
    return {
        "audio_base64": base64.b64encode(wav).decode("ascii"),
        "format": "wav",
        "bytes": len(wav),
        "provider": {"tts-qwentts": "qwentts-sidecar", "tts-llbspeak": "llbspeak-worker"}.get(pack, "sherpa-local"),
        "pack": pack,
        "voicepack": voicepack or None,
    }


# ---------------------------------------------------------------------------
# ears.* / meeting.* / stt.* — agents-ears local media/voice input pack
#
# Detection never captures: meeting.watch only reports ConsentStore
# mic-holders and emits meeting.detected notifications. Audio capture is a
# separate, explicit verb — the popup flow the UI shows is the user's
# decision point, not a hidden pre-roll.


def _probe_ears(_kernel) -> str | None:
    return _importable("agents_ears")


def _probe_ears_engine(kernel) -> str | None:
    missing = _importable("agents_ears.engine")
    if missing:
        return missing
    from agents_ears.config import load_config
    from agents_ears.engine import engine_available

    if not engine_available():
        return "sherpa-onnx is not installed on this host (agents-ears[engine])"
    cfg = load_config()
    if cfg.models_path() is None:
        return "ears models_dir is not configured (agents-ears config --models-dir)"
    return None


def _b_ears_status(kernel, _params, _caller, _scope):
    from agents_ears.capture import SESSION as CAPTURE
    from agents_ears.config import load_config
    from agents_ears.engine import engine_available, probe
    from agents_ears.watch import STATE as WATCH

    cfg = load_config()
    out = probe(cfg.models_path())
    out.update(
        engine_installed=engine_available(),
        keyword=cfg.keyword,
        watch_enabled=cfg.watch_enabled,
        watch_running=WATCH.running(),
        capture=CAPTURE.status(),
    )
    return out


def _b_stt_transcribe(kernel, params, _caller, scope):
    ws = _scope_workspace(kernel, scope)
    rel = _require_str(params, "path", "stt.transcribe")
    target = _confined(Path(ws.dir), rel, surface="stt.transcribe")
    if not target.is_file():
        raise VerbError("not_found", "audio file not found in workspace", {"path": rel})
    from agents_ears.config import load_config
    from agents_ears.engine import EurekaAsr, OfflineAsr, StreamingAsr, read_wav_16k
    from agents_ears.topics import emit

    cfg = load_config()
    lane = str(params.get("lane") or "offline")
    eureka_lane = lane != "streaming" and cfg.stt_backend.lower() == "eureka"
    models = cfg.models_path()
    if models is None and not eureka_lane:
        raise VerbError("missing_capability", "ears models_dir is not configured", {"surface": "stt.transcribe"})
    samples = read_wav_16k(target)
    if lane == "streaming":
        text = StreamingAsr(models, num_threads=cfg.num_threads).transcribe(samples)
        engine = "sherpa-onnx"
    elif eureka_lane:
        text = EurekaAsr(cfg.eureka_url).transcribe(samples)
        engine = "eureka-ear"
    else:
        text = OfflineAsr(models, num_threads=cfg.num_threads).transcribe(samples)
        engine = "sherpa-onnx"
    emit("transcript.delta", source="stt.transcribe", workspace=ws.id, path=rel, text=text, final=True)
    return {"text": text, "path": rel, "lane": lane, "engine": engine}


def _probe_ears_listen(kernel) -> str | None:
    missing = _probe_ears_engine(kernel)
    if missing:
        return missing
    from agents_ears.capture import capture_available

    if not capture_available():
        return "pyaudiowpatch is not installed on this host (agents-ears[capture])"
    return None


def _b_stt_listen(kernel, params, _caller, _scope):
    """Attach/detach the live transcript lane on the capture session.

    ``stt.listen`` is a second explicit verb beside ``ears.capture``:
    starting it attaches a streaming-ASR consumer to the running capture
    (or opens one when idle) and emits ``transcript.delta`` topic rows —
    speaker labels are the honest ``SPEAKER`` placeholder while
    ``speaker.diarize`` stays declared-missing.
    """
    action = str(params.get("action") or "status")
    from agents_ears.listen import LISTEN

    if action == "start":
        res = LISTEN.start(str(params.get("source") or "loopback"), vad=bool(params.get("vad")))
        if not res.get("ok"):
            raise VerbError("provider_unavailable", str(res.get("error") or "listen start failed"), {"surface": "stt.listen"})
        return res
    if action == "stop":
        res = LISTEN.stop()
        if not res.get("ok"):
            raise VerbError("invalid_request", str(res.get("error") or "no live transcript running"), {"surface": "stt.listen"})
        return res
    if action == "status":
        return LISTEN.status()
    raise VerbError("invalid_request", f"unknown stt.listen action {action!r}", {"surface": "stt.listen"})


def _probe_ears_wake(kernel) -> str | None:
    missing = _probe_ears_listen(kernel)
    if missing:
        return missing
    from agents_ears.config import load_config

    if load_config().keywords_path() is None:
        return "ears keywords file is not configured (agents-ears config --keywords-file)"
    return None


def _probe_ears_diarize(kernel) -> str | None:
    missing = _probe_ears_engine(kernel)
    if missing:
        return missing
    from agents_ears.config import load_config
    from agents_ears.models import list_packs

    packs = list_packs(load_config().models_path())
    needed = [n for n in ("vad", "speaker") if not packs[n]["present"]]
    if needed:
        return f"speaker.diarize needs model packs {needed} (agents-ears models fetch {' '.join(needed)})"
    return None


def _b_speaker_diarize(kernel, params, _caller, scope):
    """Diarize a captured meeting wav: VAD segments -> embeddings -> clusters."""
    ws = _scope_workspace(kernel, scope)
    rel = _require_str(params, "wav", "speaker.diarize")
    target = _confined(Path(ws.dir), rel, surface="speaker.diarize")
    if not target.is_file():
        raise VerbError("not_found", "audio file not found in workspace", {"path": rel})
    from agents_ears.diarize import diarize_wav

    try:
        res = diarize_wav(target, threshold=float(params.get("threshold") or 0.55))
    except VerbError:
        raise
    except Exception as e:  # noqa: BLE001
        raise VerbError("provider_unavailable", f"{type(e).__name__}: {e}", {"surface": "speaker.diarize"})
    if not res.get("ok"):
        raise VerbError("provider_unavailable", str(res.get("error") or "diarize failed"), {"surface": "speaker.diarize"})
    return res


def _b_ears_wake(kernel, params, _caller, _scope):
    """Wake-word lane: attach a sherpa KeywordSpotter to the capture
    session — ``wake.detected`` topic rows on keyword hits."""
    action = str(params.get("action") or "status")
    from agents_ears.wake import WAKE

    if action == "start":
        res = WAKE.start(str(params.get("source") or "mic"))
        if not res.get("ok"):
            raise VerbError("provider_unavailable", str(res.get("error") or "wake start failed"), {"surface": "ears.wake"})
        return res
    if action == "stop":
        res = WAKE.stop()
        if not res.get("ok"):
            raise VerbError("invalid_request", str(res.get("error") or "no wake listener running"), {"surface": "ears.wake"})
        return res
    if action == "status":
        return WAKE.status()
    raise VerbError("invalid_request", f"unknown ears.wake action {action!r}", {"surface": "ears.wake"})


def _b_meeting_status(kernel, _params, _caller, _scope):
    from agents_ears.config import load_config
    from agents_ears.watch import STATE as WATCH, meeting_holders

    cfg = load_config()
    out = {
        "watch_running": WATCH.running(),
        "watch_enabled_config": cfg.watch_enabled,
        "allowlist": cfg.meeting_allowlist,
        "active": [],
        "recent_events": [e.to_dict() for e in WATCH.events[-20:]],
    }
    try:
        out["active"] = meeting_holders(cfg.meeting_allowlist)
    except Exception:  # noqa: BLE001 — registry read failing is not a fault
        pass
    return out


def _b_meeting_watch(kernel, params, _caller, scope):
    action = str(params.get("action") or "status")
    from agents_ears.config import load_config
    from agents_ears.topics import emit
    from agents_ears.watch import STATE as WATCH

    cfg = load_config()
    if action == "stop":
        WATCH.stop()
        emit("voice.state", watch=False)
        return {"watch_running": False}
    if action != "start":
        return _b_meeting_status(kernel, params, _caller, scope)

    ws = _scope_workspace(kernel, scope)

    def on_event(ev):
        emit(ev.kind, process=ev.process, since_s=ev.since_s)
        if ev.kind == "meeting.detected":
            from agents_relay.notifications import emit_notification

            emit_notification(
                kernel.relay_config,
                type="meeting.detected",
                title=f"Meeting detected: {ev.process}",
                body="A call process is holding the microphone. Record + transcribe?",
                severity="info",
                workspace=ws.id,
                source="agents-ears",
                dedupe_key=f"meeting.detected:{ev.process}:{int(ev.ts // 900)}",
            )

    WATCH.start(
        cfg.meeting_allowlist,
        float(params.get("interval_s") or cfg.watch_interval_s),
        on_event=on_event,
    )
    emit("voice.state", watch=True)
    return {"watch_running": True, "interval_s": float(params.get("interval_s") or cfg.watch_interval_s)}


def _b_meeting_events(kernel, params, _caller, _scope):
    from agents_ears.topics import tail

    n = int(params.get("n") or 50)
    topic = str(params.get("topic") or "meeting.detected")
    return {"topic": topic, "events": tail(topic, n=n)}


def _b_ears_capture(kernel, params, _caller, scope):
    action = str(params.get("action") or "status")
    from agents_ears.capture import SESSION as CAPTURE, capture_available
    from agents_ears.topics import emit

    if action == "status":
        return CAPTURE.status()
    if action == "start":
        if not capture_available():
            raise VerbError("missing_capability", "pyaudiowpatch is not installed on this host (agents-ears[capture])", {"surface": "ears.capture"})
        source = str(params.get("source") or "loopback")
        CAPTURE.start(source)
        emit("capture.state", running=True, source=source)
        return {"running": True, "source": source}
    if action == "stop":
        ws = _scope_workspace(kernel, scope)
        import time as _time

        target = Path(ws.dir) / "captures" / f"capture-{int(_time.time())}.wav"
        res = CAPTURE.stop_to_wav(target)
        emit("capture.state", running=False, **{k: v for k, v in res.items() if k != "ok"})
        if res.get("ok"):
            res["workspace_path"] = str(target.relative_to(Path(ws.dir)))
        return res
    raise VerbError("invalid_request", f"unknown ears.capture action {action!r}", {"surface": "ears.capture"})


def _b_meeting_archive(kernel, params, _caller, scope):
    """Land a finished meeting in the workspace: note + artifact cards.

    Writes ``meetings/<ts>-<process>.md`` (metadata + transcript, speaker
    labels stay the honest SPEAKER placeholder) and registers the wav and
    the note through ``runner.artifacts`` — the index rows are what sync
    projects into ``artifact:*`` datoms. No LLM summary here: the note is
    the honest record; richer summarization is the attachable flow path.
    """
    ws = _scope_workspace(kernel, scope)
    rel = _require_str(params, "wav", "meeting.archive")
    wav = _confined(Path(ws.dir), rel, surface="meeting.archive")
    if not wav.is_file():
        raise VerbError("not_found", "audio file not found in workspace", {"path": rel})
    transcript = str(params.get("transcript") or "").strip()
    process = str(params.get("process") or "meeting").strip() or "meeting"
    proc_slug = "".join(c if c.isalnum() else "-" for c in process.lower()).strip("-") or "meeting"
    title = str(params.get("title") or "").strip()
    duration_s = params.get("duration_s")
    if duration_s is not None and not isinstance(duration_s, (int, float)):
        raise VerbError("invalid_request", "meeting.archive duration_s must be a number")

    import time as _time

    stamp = _time.strftime("%Y%m%d-%H%M%S", _time.localtime())
    note_rel = f"meetings/{stamp}-{proc_slug}.md"
    note = _confined(Path(ws.dir), note_rel, surface="meeting.archive")
    lines = [
        f"# {title or f'Meeting — {process}'}",
        "",
        f"- captured: {stamp}",
        f"- process: {process}",
        f"- audio: {rel}",
    ]
    if duration_s is not None:
        lines.append(f"- duration: {float(duration_s):.1f}s")

    speakers, diarize_err = None, None
    try:
        from agents_ears.diarize import diarize_wav
        from agents_ears.models import list_packs
        from agents_ears.config import load_config

        packs = list_packs(load_config().models_path())
        if packs["speaker"]["present"] and packs["vad"]["present"]:
            res = diarize_wav(wav)
            if res.get("ok"):
                speakers = res["rows"]
            else:
                diarize_err = res.get("error")
        else:
            diarize_err = "speaker/vad model packs absent (agents-ears models fetch)"
    except Exception as e:  # noqa: BLE001 — degrade honestly: note records why
        diarize_err = f"{type(e).__name__}: {e}"
    if speakers:
        lines.append(f"- speakers: {len({r['speaker'] for r in speakers})} (diarized)")
        lines += ["", "## Speaker turns", ""]
        for r in speakers:
            lines.append(f"- {r['t0']:.1f}s–{r['t1']:.1f}s {r['speaker']}")
    else:
        lines.append(f"- speakers: SPEAKER (placeholder — {diarize_err})")
    lines += ["", "## Transcript", "", transcript or "(no transcript)"]
    note.parent.mkdir(parents=True, exist_ok=True)
    note.write_text("\n".join(lines) + "\n", encoding="utf-8")

    # register_artifact_bytes (not _file): captures/ and meetings/ are the
    # caller-confined spool dirs, not one of the harness's artifact source
    # roots — the bytes path is the same one tools use for generated output.
    from runner.artifacts import register_artifact_bytes

    refs = [
        register_artifact_bytes(wav.read_bytes(), ws=ws, name=wav.name, mime="audio/wav", module="builtin.meet", tool="meeting.archive"),
        register_artifact_bytes(note.read_bytes(), ws=ws, name=note.name, mime="text/markdown", module="builtin.meet", tool="meeting.archive"),
    ]
    from agents_ears.topics import emit

    emit("meeting.ended", process=process, note=note_rel, artifacts=[r.get("id") for r in refs])
    return {
        "note": note_rel,
        "wav": rel,
        "artifacts": [{"id": r.get("id"), "name": r.get("name"), "size": r.get("size")} for r in refs],
    }


# ---------------------------------------------------------------------------
# pack catalog
#
# ``binding`` names a callable in this module.  ``probe`` gates registration:
# a verb whose probe reports a reason is catalogued but never registered, so
# resolution answers ``missing`` honestly.  ``declared`` rows with no binding
# (duplex, secret.get) are the spec-level absences.

def _probe_modules(*modules: str) -> Callable[[Any], str | None]:
    def probe(_kernel) -> str | None:
        return _importable(*modules)

    return probe


def _probe_groq(kernel) -> str | None:
    return _groq_probe(kernel)


def _probe_voice_transcribe(kernel) -> str | None:
    # Local-first: a configured eureka --ear lane satisfies STT; otherwise
    # the STT provider registry probe decides (groq, openai, local-whisper).
    if _ears_eureka_url():
        return None
    return _probe_stt(kernel)


def _probe_always(_kernel) -> str | None:
    return None


_VERB = Callable[[Any, dict[str, Any], dict[str, Any], dict[str, Any]], Any]

PACKS: list[dict[str, Any]] = [
    {
        "name": "session",
        "version": "v1",
        "verbs": [
            {
                "verb": "session.list",
                "binding": _b_session_list,
                "probe": _probe_modules("agents_store.db", "klanker.session"),
                "description": "List session bindings + titles from the workspace store datoms.",
                "signature": {"type": "object", "properties": {"include_deleted": {"type": "boolean"}}},
            },
            {
                "verb": "session.get",
                "binding": _b_session_get,
                "probe": _probe_modules("agents_store.db", "klanker.session"),
                "description": "Current session:host binding view (host, branch, repo, wip_unpushed, title, deleted).",
                "signature": {"type": "object", "required": ["session_id"], "properties": {"session_id": {"type": "string"}}},
            },
            {
                "verb": "session.fork",
                "binding": _b_session_fork,
                "probe": _probe_modules("klanker.fork", "agents_traces.store"),
                "description": "Fork a session's trace history into a new session id.",
                "signature": {
                    "type": "object",
                    "required": ["source_session"],
                    "properties": {
                        "source_session": {"type": "string"},
                        "new_session": {"type": "string"},
                        "through_message": {"type": "integer"},
                    },
                },
            },
            {
                "verb": "session.switch",
                "binding": _b_session_switch,
                "probe": _probe_modules("klanker.session"),
                "description": "Explicit session:host switch: checkpoint, rebind, orphan-worktree cleanup.",
                "signature": {
                    "type": "object",
                    "required": ["session_id", "host_id"],
                    "properties": {"session_id": {"type": "string"}, "host_id": {"type": "string"}, "force": {"type": "boolean"}},
                },
            },
            {
                "verb": "session.notifications",
                "binding": _b_session_notifications,
                "probe": _probe_modules("agents_relay.notifications"),
                "description": "Notifications inbox for the scope workspace.",
                "signature": {
                    "type": "object",
                    "properties": {
                        "unread_only": {"type": "boolean"},
                        "notif_type": {"type": "string"},
                        "include_dismissed": {"type": "boolean"},
                        "limit": {"type": "integer"},
                    },
                },
            },
        ],
    },
    {
        "name": "memory",
        "version": "v1",
        "verbs": [
            {
                "verb": "memory.list",
                "binding": _b_memory_list,
                "probe": _probe_always,
                "description": "List workspace memory files (optional substring filter q).",
                "signature": {"type": "object", "properties": {"q": {"type": "string"}}},
            },
            {
                "verb": "memory.read",
                "binding": _b_memory_read,
                "probe": _probe_always,
                "description": "Read a workspace-confined memory file.",
                "signature": {"type": "object", "required": ["path"], "properties": {"path": {"type": "string"}}},
            },
            {
                "verb": "memory.write",
                "binding": _b_memory_write,
                "probe": _probe_always,
                "description": "Atomic workspace-confined memory file write.",
                "signature": {"type": "object", "required": ["path", "content"], "properties": {"path": {"type": "string"}, "content": {"type": "string"}}},
            },
            {
                "verb": "memory.delete",
                "binding": _b_memory_delete,
                "probe": _probe_always,
                "description": "Delete a workspace-confined memory file.",
                "signature": {"type": "object", "required": ["path"], "properties": {"path": {"type": "string"}}},
            },
            {
                "verb": "memory.recall.get",
                "binding": _b_memory_recall_get,
                "probe": _probe_always,
                "description": "Read the workspace recall-enabled flag.",
                "signature": _OBJECT_SCHEMA,
            },
            {
                "verb": "memory.recall.set",
                "binding": _b_memory_recall_set,
                "probe": _probe_always,
                "description": "Set the workspace recall-enabled flag.",
                "signature": {"type": "object", "required": ["enabled"], "properties": {"enabled": {"type": "boolean"}}},
            },
            {
                "verb": "memory.query",
                "binding": _b_memory_query,
                "probe": _probe_modules("agents_memory.store"),
                "description": "Typed memory search; the suite seam is ambient-workspace bound and fails missing_capability for other scopes.",
                "signature": {"type": "object", "required": ["query"], "properties": {"query": {"type": "string"}, "project": {"type": "string"}, "limit": {"type": "integer"}}},
            },
            {
                "verb": "memory.add",
                "binding": _b_memory_add,
                "probe": _probe_modules("agents_memory.store"),
                "description": "Append a durable fact; ambient-workspace bound like memory.query.",
                "signature": {
                    "type": "object",
                    "required": ["fact"],
                    "properties": {
                        "fact": {"type": "string"},
                        "kind": {"type": "string"},
                        "name": {"type": "string"},
                        "project": {"type": "string"},
                        "collection": {"type": "string"},
                    },
                },
            },
        ],
    },
    {
        "name": "skills",
        "version": "v1",
        "verbs": [
            {
                "verb": "skills.list",
                "binding": _b_skills_list,
                "probe": _probe_always,
                "description": "List installed workspace skills.",
                "signature": _OBJECT_SCHEMA,
            },
            {
                "verb": "skills.get",
                "binding": _b_skills_get,
                "probe": _probe_always,
                "description": "Read one skill's SKILL.md.",
                "signature": {"type": "object", "required": ["name"], "properties": {"name": {"type": "string"}}},
            },
            {
                "verb": "skills.write",
                "binding": _b_skills_write,
                "probe": _probe_always,
                "description": "Atomic write of a workspace skill's SKILL.md.",
                "signature": {"type": "object", "required": ["name", "content"], "properties": {"name": {"type": "string"}, "content": {"type": "string"}}},
            },
            {
                "verb": "skills.delete",
                "binding": _b_skills_delete,
                "probe": _probe_always,
                "description": "Delete an installed workspace skill (destructive; approval UX lands in P4).",
                "signature": {"type": "object", "required": ["name"], "properties": {"name": {"type": "string"}}},
            },
            {
                "verb": "skills.enable",
                "binding": _b_skills_enable,
                "probe": _probe_modules("agents_memory.skills"),
                "description": "Enable a skill in the ambient store's active-skills config (ambient-gated).",
                "signature": {"type": "object", "required": ["name"], "properties": {"name": {"type": "string"}, "intensity": {"type": "string"}}},
            },
            {
                "verb": "skills.disable",
                "binding": _b_skills_disable,
                "probe": _probe_modules("agents_memory.skills"),
                "description": "Disable a skill in the ambient store's active-skills config (ambient-gated).",
                "signature": {"type": "object", "required": ["name"], "properties": {"name": {"type": "string"}}},
            },
        ],
    },
    {
        "name": "mcp",
        "version": "v1",
        "verbs": [
            {
                "verb": "mcp.list",
                "binding": _b_mcp_list,
                "probe": _probe_modules("runner.mcp_client"),
                "description": "Configured MCP servers (name/transport/disabled only — host config stays host-only).",
                "signature": _OBJECT_SCHEMA,
            },
            {
                "verb": "mcp.describe",
                "binding": _b_mcp_describe,
                "probe": _probe_modules("runner.mcp_client"),
                "description": "Tool descriptors discovered for one configured MCP server.",
                "signature": {"type": "object", "required": ["server"], "properties": {"server": {"type": "string"}}},
            },
            {
                "verb": "mcp.call",
                "binding": _b_mcp_call,
                "probe": _probe_modules("runner.mcp_client"),
                "description": "Invoke a tool on a configured MCP connector.",
                "signature": {
                    "type": "object",
                    "required": ["server", "tool"],
                    "properties": {"server": {"type": "string"}, "tool": {"type": "string"}, "arguments": {"type": "object"}},
                },
            },
            {
                "verb": "mcp.agents",
                "binding": _b_mcp_agents,
                "probe": _probe_modules("agents_relay.providers_api"),
                "description": "Discovered ACP agent candidates.",
                "signature": _OBJECT_SCHEMA,
            },
            {
                "verb": "mcp.peers",
                "binding": _b_mcp_peers,
                "probe": _probe_modules("agents_relay.a2a"),
                "description": "A2A board peers for the configured project.",
                "signature": {"type": "object", "properties": {"project": {"type": "string"}}},
            },
            {
                "verb": "mcp.mail",
                "binding": _b_mcp_mail,
                "probe": _probe_modules("agents_relay.a2a"),
                "description": "A2A mail put/get against the configured board.",
                "signature": {
                    "type": "object",
                    "properties": {
                        "verb": {"type": "string"},
                        "to": {"type": "string"},
                        "body": {"type": "object"},
                        "project": {"type": "string"},
                    },
                },
            },
        ],
    },
    {
        "name": "usage",
        "version": "v1",
        "verbs": [
            {
                "verb": "usage.stats",
                "binding": _b_usage_stats,
                "probe": _probe_modules("agents_traces.stats", "agents_traces.store"),
                "description": "Instance usage ledger: tokens/cost/tool-call stats over workspace traces.",
                "signature": {"type": "object", "properties": {"session": {"type": "string"}, "days": {"type": "integer"}}},
            },
            {
                "verb": "usage.sessions",
                "binding": _b_usage_sessions,
                "probe": _probe_modules("agents_traces.store"),
                "description": "Recent session summaries from the workspace trace store.",
                "signature": {"type": "object", "properties": {"days": {"type": "integer"}, "limit": {"type": "integer"}}},
            },
        ],
    },
    {
        "name": "keyring",
        "version": "v1",
        "verbs": [
            {
                "verb": "keyring.list",
                "binding": _b_keyring_list,
                "probe": _probe_modules("agents_workspace"),
                "description": "Secret key names + per-vault inventory; never values.",
                "signature": _OBJECT_SCHEMA,
            },
        ],
    },
    {
        "name": "secret",
        "version": "v1",
        "verbs": [
            {
                "verb": "secret.set",
                "binding": _b_secret_set,
                "probe": _probe_modules("agents_workspace"),
                "description": "Write a secret into the host/workspace vault; no read-back exists.",
                "signature": {
                    "type": "object",
                    "required": ["key", "value"],
                    "properties": {"key": {"type": "string"}, "value": {"type": "string"}, "scope": {"type": "string", "enum": ["host", "workspace"]}},
                },
            },
            {
                "verb": "secret.delete",
                "binding": _b_secret_delete,
                "probe": _probe_modules("agents_workspace"),
                "description": "Delete a secret key from the targeted vault.",
                "signature": {"type": "object", "required": ["key"], "properties": {"key": {"type": "string"}, "scope": {"type": "string", "enum": ["host", "workspace"]}}},
            },
            {
                "verb": "secret.get",
                "binding": None,
                "declared": "forbidden",
                "reason": "no secret read-back verb exists; secrets are host-mediated use only (abi/v1 §6)",
                "description": "Deliberately absent: raw secret values never cross the wire.",
                "signature": _OBJECT_SCHEMA,
            },
            {
                "verb": "secret.redact",
                "binding": _b_secret_redact,
                "probe": _probe_modules("agents_workspace"),
                "description": "Redact occurrences of already-vaulted secret values back to stable [secret:NAME] labels; returns names only, never values.",
                "signature": {"type": "object", "required": ["text"], "properties": {"text": {"type": "string"}}},
            },
            {
                "verb": "secret.detect",
                "binding": _b_secret_detect,
                "probe": _probe_modules("agents_workspace"),
                "description": "Detect credential-shaped spans in prompt text and return a redacted preview plus suggested names for a save-as-secret flow.",
                "signature": {"type": "object", "required": ["text"], "properties": {"text": {"type": "string"}}},
            },
            {
                "verb": "secret.substitute",
                "binding": None,
                "declared": "forbidden",
                "reason": "explicit {{secret:NAME}} substitution is host-mediated execution only; resolved values never cross abi/v1",
                "description": "Deliberately absent as a wire verb: klanker.secret_prompts.substitute_secret_refs is confined to in-process mediated execution.",
                "signature": _OBJECT_SCHEMA,
            },
            {
                # §12.5 `secret.use`: mediated release for connector
                # providers.  No requires_grant on the provider row — the
                # dual gate lives in the binding (plugins: cap:secret.use
                # via plugin_requires_grant; everyone else:
                # operator:control-plane) — and the result is a ticket,
                # never a value.
                "verb": "secret.mediate",
                "binding": _b_secret_mediate,
                "probe": _probe_modules("agents_workspace"),
                "grant": None,
                "plugin_grant": "cap:secret.use",
                "description": "Mint a purpose/workspace/TTL-bound mediation ticket; the host-side connector redeems it in-process and the secret value never crosses the wire.",
                "signature": {
                    "type": "object",
                    "required": ["key", "purpose"],
                    "properties": {
                        "key": {"type": "string"},
                        "purpose": {"type": "string"},
                        "scope": {"type": "string", "enum": ["auto", "host", "workspace"]},
                        "workspace_id": {"type": "string"},
                        "ttl_sec": {"type": "integer", "minimum": 15, "maximum": 900},
                    },
                },
            },
            {
                "verb": "secret.mediate.revoke",
                "binding": _b_secret_mediate_revoke,
                "probe": _probe_modules("agents_workspace"),
                "grant": None,
                "plugin_grant": "cap:secret.use",
                "description": "Revoke a live mediation ticket.",
                "signature": {"type": "object", "required": ["mediation_id"], "properties": {"mediation_id": {"type": "string"}}},
            },
        ],
    },
    {
        "name": "files",
        "version": "v1",
        "verbs": [
            {
                "verb": "files.list",
                "binding": _b_files_list,
                "probe": _probe_modules("agents_terminal.readonly"),
                "description": "List the workspace workdir (constrained to the workspace root).",
                "signature": {"type": "object", "properties": {"path": {"type": "string"}}},
            },
            {
                "verb": "files.read",
                "binding": _b_files_read,
                "probe": _probe_modules("agents_terminal.readonly"),
                "description": "Read a workdir file with offset/limit pagination.",
                "signature": {"type": "object", "required": ["path"], "properties": {"path": {"type": "string"}, "offset": {"type": "integer"}, "limit": {"type": "integer"}}},
            },
            {
                "verb": "files.grep",
                "binding": _b_files_grep,
                "probe": _probe_modules("agents_terminal.readonly"),
                "description": "Workdir content search with glob/ignore-case/max-matches.",
                "signature": {
                    "type": "object",
                    "required": ["q"],
                    "properties": {
                        "q": {"type": "string"},
                        "path": {"type": "string"},
                        "glob": {"type": "string"},
                        "ignore_case": {"type": "boolean"},
                        "max_matches": {"type": "integer"},
                    },
                },
            },
            {
                "verb": "files.git",
                "binding": _b_files_git,
                "probe": _probe_always,
                "description": "Workspace git projection — identical payload to the legacy /v1/klanker/git route.",
                "signature": {"type": "object", "properties": {"file": {"type": "string"}}},
            },
        ],
    },
    {
        "name": "docs",
        "version": "v1",
        "verbs": [
            {
                "verb": "docs.artifacts",
                "binding": _b_docs_artifacts,
                "probe": _probe_modules("agents_relay.artifacts"),
                "description": "List workspace turn artifacts (docs/uploads projections).",
                "signature": {"type": "object", "properties": {"session": {"type": "string"}, "run": {"type": "string"}}},
            },
        ],
    },
    {
        "name": "onboarding",
        "version": "v1",
        "verbs": [
            {
                "verb": "onboarding.get",
                "binding": _b_onboarding_get,
                "probe": _probe_modules("klanker.onboarding"),
                "description": "Read first-run onboarding progress for a user.",
                "signature": {"type": "object", "properties": {"user": {"type": "string"}}},
            },
            {
                "verb": "onboarding.apply",
                "binding": _b_onboarding_apply,
                "probe": _probe_modules("klanker.onboarding"),
                "description": "Apply one onboarding action (same state machine as POST /v1/onboarding).",
                "signature": {
                    "type": "object",
                    "required": ["action"],
                    "properties": {"action": {"type": "string"}, "user": {"type": "string"}, "page": {"type": "string"}, "answers": {"type": "object"}},
                },
            },
            {
                "verb": "onboarding.providers",
                "binding": _b_onboarding_providers,
                "probe": _probe_modules("agents_relay.providers_api", "runner.providers"),
                "description": "Provider/model choice rows for first-run setup; key status booleans only, never secrets.",
                "signature": _OBJECT_SCHEMA,
            },
        ],
    },
    {
        "name": "voice",
        "version": "v1",
        "verbs": [
            {
                "verb": "voice.status",
                "binding": _b_voice_status,
                "probe": _probe_always,
                "description": "Voice configuration status (stt/tts configured, provider, duplex=false).",
                "signature": _OBJECT_SCHEMA,
            },
            {
                "verb": "voice.transcribe",
                "binding": _b_voice_transcribe,
                "probe": _probe_voice_transcribe,
                "affordances": ["sync", "batch"],
                "description": "Batch STT over a workspace-confined audio file — eureka --ear lane when configured, else the configured provider registry (groq, openai, or local-whisper). Loudly refuses missing providers instead of falling back.",
                "signature": {"type": "object", "required": ["path"], "properties": {"path": {"type": "string"}}},
            },
            {
                "verb": "voice.synthesize",
                "binding": _b_voice_synthesize,
                "probe": _probe_tts,
                "affordances": ["sync", "batch"],
                "description": "Batch TTS returning audio bytes as base64 through the configured provider registry (groq, openai, azure, or local). Loudly refuses missing providers instead of falling back.",
                "signature": {
                    "type": "object",
                    "required": ["text"],
                    "properties": {"text": {"type": "string"}, "voice": {"type": "string"}, "model": {"type": "string"}},
                },
            },
            {
                "verb": "voice.speak",
                "binding": _b_voice_speak,
                "probe": _probe_voice_local,
                "affordances": ["sync", "batch"],
                "description": "Local TTS — sherpa-onnx OfflineTts over a fetched pack (agents-voice models fetch), returns wav bytes as base64. voice=<name> selects a cached clone (agents-voice voicepack add) with pack=tts-zipvoice — zero-shot, no training. The offline counterpart to voice.synthesize (Groq cloud).",
                "signature": {
                    "type": "object",
                    "required": ["text"],
                    "properties": {"text": {"type": "string"}, "pack": {"type": "string"}, "voice": {"type": "string"}, "speed": {"type": "number"}, "steps": {"type": "integer"}},
                },
            },
            {
                "verb": "voice.duplex",
                "binding": None,
                "declared": "missing",
                "reason": "no duplex transport exists over abi/v1 SSE — it cannot carry live browser microphone upstream",
                "description": "Live duplex voice session. Stays missing until a real bidirectional transport exists.",
                "signature": _OBJECT_SCHEMA,
            },
        ],
    },
    {
        # agents-ears (local ears/voice-input pack): KWS wake, streaming +
        # offline sherpa STT, ConsentStore meeting detection, WASAPI loopback
        # capture, JSONL topic spool. Detection never captures — the popup a
        # plugin renders on meeting.detected is the user's decision point;
        # ears.capture is the explicit second verb.
        "name": "ears",
        "version": "v1",
        "verbs": [
            {
                "verb": "ears.status",
                "binding": _b_ears_status,
                "probe": _probe_ears,
                "description": "Ears engine/model/watcher/capture readiness — booleans and paths, never secrets.",
                "signature": _OBJECT_SCHEMA,
            },
            {
                "verb": "stt.transcribe",
                "binding": _b_stt_transcribe,
                "probe": _probe_ears_engine,
                "affordances": ["sync", "batch", "local"],
                "description": "Local STT over a workspace-confined audio file via sherpa-onnx (offline whisper lane default, 'streaming' for the zipformer online recognizer). Emits transcript.delta.",
                "signature": {"type": "object", "required": ["path"], "properties": {"path": {"type": "string"}, "lane": {"type": "string"}}},
            },
            {
                "verb": "meeting.status",
                "binding": _b_meeting_status,
                "probe": _probe_ears,
                "description": "Meeting detection state: watcher on/off, allowlisted mic-holders right now, recent detected/ended events.",
                "signature": _OBJECT_SCHEMA,
            },
            {
                "verb": "meeting.watch",
                "binding": _b_meeting_watch,
                "probe": _probe_ears,
                "description": "Start/stop the ConsentStore mic watcher. meeting.detected emits a notification (the popup path) + topic row — detection only, never captures audio.",
                "signature": {"type": "object", "properties": {"action": {"type": "string"}, "interval_s": {"type": "number"}}},
            },
            {
                "verb": "meeting.events",
                "binding": _b_meeting_events,
                "probe": _probe_ears,
                "description": "Tail an ears topic spool (meeting.detected/ended, transcript.delta, voice.state, capture.state).",
                "signature": {"type": "object", "properties": {"topic": {"type": "string"}, "n": {"type": "integer"}}},
            },
            {
                "verb": "ears.capture",
                "binding": _b_ears_capture,
                "probe": _probe_ears,
                "description": "Explicit host audio capture: start mic/loopback recording, stop and write a 16kHz wav into the workspace captures/ dir. Never fires from detection alone.",
                "signature": {"type": "object", "properties": {"action": {"type": "string"}, "source": {"type": "string"}}},
            },
            {
                "verb": "stt.listen",
                "binding": _b_stt_listen,
                "probe": _probe_ears_listen,
                "affordances": ["sync", "local"],
                "description": "Live transcript lane: attach an ASR consumer to the capture session (or open one) and emit transcript.delta topic rows while it runs. vad=true gates on silero utterance segments decoded by the offline whisper lane (bounded final rows, no partial deltas). Speaker labels are the SPEAKER placeholder until speaker.diarize exists.",
                "signature": {"type": "object", "properties": {"action": {"type": "string"}, "source": {"type": "string"}, "vad": {"type": "boolean"}}},
            },
            {
                "verb": "meeting.archive",
                "binding": _b_meeting_archive,
                "probe": _probe_modules("agents_ears", "runner.artifacts"),
                "description": "Land a finished meeting in the workspace: writes meetings/<ts>-<process>.md (metadata + transcript) and registers wav + note as workspace artifacts — the rows sync projects into artifact:* datoms.",
                "signature": {
                    "type": "object",
                    "required": ["wav"],
                    "properties": {
                        "wav": {"type": "string"},
                        "transcript": {"type": "string"},
                        "process": {"type": "string"},
                        "title": {"type": "string"},
                        "duration_s": {"type": "number"},
                    },
                },
            },
            {
                "verb": "ears.wake",
                "binding": _b_ears_wake,
                "probe": _probe_ears_wake,
                "description": "Wake-word lane: attach the sherpa KeywordSpotter to the capture session (mic default) — wake.detected topic rows on keyword hits. Detection only; routing the hit is the caller's decision.",
                "signature": {"type": "object", "properties": {"action": {"type": "string"}, "source": {"type": "string"}}},
            },
            {
                "verb": "speaker.diarize",
                "binding": _b_speaker_diarize,
                "probe": _probe_ears_diarize,
                "description": "Speaker diarization over a captured meeting wav: silero segments -> speaker-embedding clusters -> SPEAKER_N rows (generic vectors, no enrollment).",
                "signature": {"type": "object", "properties": {"wav": {"type": "string"}, "threshold": {"type": "number"}}, "required": ["wav"]},
            },
        ],
    },
    {
        # Wave A5 (docs/plans/klanker-workshop.md): the workbench's
        # workshop — one bounded workspace+host+presence aggregate plus
        # the map:* placement datoms.  Every row is derived from seams the
        # kernel already owns (channel links, device registry, lease book,
        # host-rpc registry, store.db) — the pack invents no storage.
        "name": "workshop",
        "version": "v1",
        "verbs": [
            {
                "verb": "workshop.snapshot",
                "binding": _b_workshop_snapshot,
                "probe": _probe_modules("agents_relay.channel", "agents_relay.devices", "agents_relay.leases", "klanker.workshop", "klanker.mgmt"),
                "description": "Bounded workspace+host+presence aggregate: workspaces with members annotated for online/offline/busy plus live leases; hub_offline only on a genuinely dead configured uplink.",
                "signature": {"type": "object", "properties": {"workspace_limit": {"type": "integer", "minimum": 1, "maximum": 512}}},
            },
            {
                "verb": "workshop.hosts",
                "binding": _b_workshop_hosts,
                "probe": _probe_modules("agents_relay.channel", "agents_relay.devices", "agents_relay.leases", "agents_relay.http_adapter", "klanker.workshop"),
                "description": "Host-picker rows for the scoped workspace (the /v1/workspaces/<ws>/hosts contract): online = live channel link, stale presence forced offline, live leases attached; spoke callers get the hub's own map relayed through one bounded call.",
                "signature": _OBJECT_SCHEMA,
            },
            {
                "verb": "workshop.map.get",
                "binding": _b_workshop_map_get,
                "probe": _probe_modules("agents_store.db", "klanker.workshop"),
                "description": "The workspace's map:<id> placement rows from store.db — the synced layout every share peer renders.",
                "signature": _OBJECT_SCHEMA,
            },
            {
                "verb": "workshop.map.set",
                "binding": _b_workshop_map_set,
                "probe": _probe_modules("agents_store.db", "agents_store.ingest", "klanker.workshop"),
                "description": "Place/update one map node as synced map:* datoms through the store.db op-log (position, kind, ref, dock, archive flag).",
                "signature": {
                    "type": "object",
                    "required": ["object_id"],
                    "properties": {
                        "object_id": {"type": "string"},
                        "kind": {"type": "string"},
                        "ref": {"type": "string"},
                        "x": {"type": "number"},
                        "y": {"type": "number"},
                        "dock": {"type": "string"},
                        "archived": {"type": "boolean"},
                    },
                },
            },
            {
                "verb": "workshop.map.remove",
                "binding": _b_workshop_map_remove,
                "probe": _probe_modules("agents_store.db", "agents_store.ingest", "klanker.workshop"),
                "description": "Unplace a map node — a restorable map:archived=true tombstone, never a physical delete.",
                "signature": {"type": "object", "required": ["object_id"], "properties": {"object_id": {"type": "string"}}},
            },
        ],
    },
    {
        # Wave P5 (workshop §12.5 early slice): the plugin.issues connector
        # as a kernel-side provider.  ``board.issues`` consumes
        # ``secret.mediate`` -> ``kernel.mediated_secret`` in-process; the
        # bearer attaches to the outbound streamable-HTTP MCP call and
        # never enters a verb result, stream frame, or plugin state.
        # ``board.pin``/``board.unpin`` assert/retract the synced
        # ``board:project`` datom on the ``ws:<id>`` entity — the pin
        # travels with sync, the bearer never does.
        "name": "board",
        "version": "v1",
        "verbs": [
            {
                "verb": "board.status",
                "binding": _b_board_status,
                "probe": _probe_modules("klanker.board", "agents_store.db", "agents_workspace"),
                "description": "Board connector status: endpoint configuration, workspace pin, and whether the mediation key resolves — booleans/names only, never values.",
                "signature": _OBJECT_SCHEMA,
            },
            {
                "verb": "board.issues",
                "binding": _b_board_issues,
                "probe": _probe_board_connector,
                "description": "Issue list from {BOARD_URL}/mcp over a mediated bearer (secret.mediate -> kernel.mediated_secret, revoked after the call). Missing until BOARD_URL is configured.",
                "signature": {
                    "type": "object",
                    "properties": {
                        "project": {"type": "string"},
                        "deleted": {"type": "boolean"},
                    },
                },
            },
            {
                "verb": "board.pin",
                "binding": _b_board_pin,
                "probe": _probe_modules("klanker.board", "agents_store.db", "agents_store.ingest"),
                "description": "Pin a board project slug to the scoped workspace as the synced board:project datom.",
                "signature": {"type": "object", "required": ["project"], "properties": {"project": {"type": "string"}}},
            },
            {
                "verb": "board.unpin",
                "binding": _b_board_unpin,
                "probe": _probe_modules("klanker.board", "agents_store.db", "agents_store.ingest"),
                "description": "Retract the workspace's board:project pin — an op-log retraction, never a physical delete.",
                "signature": _OBJECT_SCHEMA,
            },
        ],
    },
]

# Spec §6 packs the kernel does not mediate in this wave: kept visible in
# system.describe so the catalog is complete and honestly marked.
_DECLARED_ONLY_PACKS: list[dict[str, Any]] = [
    {"name": "host", "version": "v1", "mediation": "reverse-rpc"},
    {"name": "workspace", "version": "v1", "mediation": "missing", "reason": "pack absorbed into the Rev 1 workspace-lifecycle review"},
]


def register_verb_packs(kernel) -> list[dict[str, Any]]:
    """Register every pack verb whose suite seam is genuinely present.

    Returns the describe-catalog rows: each declared verb with its honest
    availability (``ok`` when a provider registered, ``missing``/``forbidden``
    with the declared or probe-derived reason).
    """
    report: list[dict[str, Any]] = []
    for pack in PACKS:
        verb_rows: list[dict[str, Any]] = []
        for spec in pack["verbs"]:
            verb = spec["verb"]
            row: dict[str, Any] = {"verb": verb, "description": spec.get("description", "")}
            declared = spec.get("declared")
            binding = spec.get("binding")
            probe = spec.get("probe")
            if declared == "forbidden":
                row["availability"] = "forbidden"
                row["reason"] = spec.get("reason") or "declared forbidden"
            elif declared == "missing" or binding is None:
                row["availability"] = "missing"
                row["reason"] = spec.get("reason") or "no provider binding declared"
            else:
                probe_reason = probe(kernel) if probe is not None else None
                if probe_reason is not None:
                    row["availability"] = "missing"
                    row["reason"] = probe_reason
                else:
                    signature = spec.get("signature") if isinstance(spec.get("signature"), dict) else dict(_OBJECT_SCHEMA)
                    kernel.capabilities.register(
                        verb,
                        provider_id=_provider_id(verb),
                        rank=10,
                        origin="core",
                        affordances=list(spec.get("affordances") or ["sync"]),
                        requires_grant=spec.get("grant", _KERNEL_GRANT),
                        plugin_requires_grant=spec.get("plugin_grant"),
                        signature=signature,
                        invoker=_make_invoker(kernel, verb, binding),
                    )
                    row["availability"] = "ok"
                    row["provider_id"] = _provider_id(verb)
            verb_rows.append(row)
        report.append({"name": pack["name"], "version": pack["version"], "verbs": verb_rows})
    return report


def _make_invoker(kernel, verb: str, binding: _VERB):
    """Close over ``kernel``: the invoker reacquires its host/relay config and
    workspace authority from the kernel it was registered on — there is no
    ambient kernel."""

    def invoke(params: dict[str, Any], caller: dict[str, Any], scope: dict[str, Any]) -> Any:
        if not isinstance(params, dict):
            raise VerbError("invalid_request", f"{verb} params must be an object")
        return _adapter_call(lambda: binding(kernel, params, caller, scope), surface=verb)

    return invoke


def describe_rows(verb_packs_report: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """system.describe ``verb_packs``: mediated packs plus declared-only rows."""
    rows = [dict(pack) for pack in verb_packs_report]
    present = {pack["name"] for pack in rows}
    for declared in _DECLARED_ONLY_PACKS:
        if declared["name"] not in present:
            rows.append(dict(declared))
    rows.sort(key=lambda pack: pack["name"])
    return rows

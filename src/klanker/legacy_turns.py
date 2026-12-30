"""Legacy turn-wire adapters over the abi/v1 kernel execution registry.

Wave P1a keeps the legacy HTTP/SSE wire formats byte-compatible while removing
the split execution registry behind them.  The relay still owns validation,
authentication, remote dispatch, and the outer run-lock lease.  Once a turn is
admitted, this module submits it to the in-process kernel with
``lease.acquire=false`` and projects kernel stream events back into the exact
legacy frame shapes.

The legacy wire has execution fields that abi/v1 Rev 1.1 cannot yet represent
(provider/model/workdir/turn-mode/ACP options, legacy session/workspace
resolution, and buffered unary behavior).  They are carried in
``input._klanker_legacy`` as an explicit in-process migration-mediation object.
It is deliberately not part
of the public schema and exists only so the adapter can execute the exact
legacy contract instead of silently dropping fields.  This is a documented
contract gap to be resolved before the legacy surface is retired.
"""
from __future__ import annotations

import json
import logging
import os
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from . import interrupted_turns
from .abi_wiring import _LEGACY_INPUT_KEY
from .actorplane import merge_actor_tuple, resolve_request_actor

log = logging.getLogger(__name__)

_DISABLED = {"0", "false", "no", "off"}


def abi_turns_enabled() -> bool:
    """Wave-local escape hatch; absent/default means kernel-backed execution."""
    return str(os.environ.get("KLANKER_ABI_TURNS", "1") or "").strip().lower() not in _DISABLED


def _sse(payload: dict[str, Any]) -> bytes:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n".encode("utf-8")


def _kernel_for(handler):
    from .abi_http import kernel_for_handler

    return kernel_for_handler(handler)


def _transport_caller(handler) -> dict[str, Any] | None:
    from .abi_http import _caller_from_transport

    try:
        return _caller_from_transport(handler)
    except Exception:  # noqa: BLE001 - kernel will derive the in-process caller
        return None


def _default_workspace_id() -> str:
    try:
        from agents_workspace import Host

        host = Host.from_env()
        try:
            return str(host.select_workspace().id or "")
        except ValueError:
            # Legacy clients may omit workspace.  The kernel scope cannot, so
            # use the daemon's documented deterministic entry-workspace rule
            # rather than failing a wire case the legacy surface accepts.
            return str(host.resolve_entry_workspace().id or "")
    except Exception:  # noqa: BLE001
        return ""


def _workspace_id(raw: str) -> str:
    return str(raw or "").strip() or _default_workspace_id()


def _legacy_fields_from_params(params, *, surface: str, timeout_sec: int) -> dict[str, Any]:
    """Explicit legacy execution mediation carried inside turn.submit input."""
    return {
        "surface": surface,
        "session": str(getattr(params, "session", "") or ""),
        "channel": str(getattr(params, "channel", "") or ""),
        "user": str(getattr(params, "user", "") or ""),
        "user_id": str(getattr(params, "user_id", "") or ""),
        "new_session": bool(getattr(params, "new_session", False)),
        "provider": str(getattr(params, "provider", "") or ""),
        "model": str(getattr(params, "model", "") or ""),
        "persona": str(getattr(params, "persona", "") or ""),
        "project": str(getattr(params, "project", "") or ""),
        "workspace": str(getattr(params, "workspace", "") or ""),
        "workdir": str(getattr(params, "workdir", "") or ""),
        "turn_mode": str(getattr(params, "turn_mode", "") or ""),
        "reasoning": str(getattr(params, "reasoning", "") or ""),
        "acp_mode": str(getattr(params, "acp_mode", "") or ""),
        "thought_level": str(getattr(params, "thought_level", "") or ""),
        "speed": str(getattr(params, "speed", "") or ""),
        "unbounded": bool(getattr(params, "unbounded", False)),
        "attachments": [str(item) for item in (getattr(params, "attachments", ()) or ())],
        "conversation": str(getattr(params, "conversation", "") or ""),
        "chat_target": str(getattr(params, "chat_target", "") or ""),
        "actor": dict(getattr(params, "actor", {}) or {}),
        "platform_message_id": str(getattr(params, "platform_message_id", "") or ""),
        "room_mode": bool(getattr(params, "room_mode", False)),
        "ambient": bool(getattr(params, "ambient", False)),
        "timeout_sec": int(timeout_sec or 0),
    }


def _legacy_fields_from_kwargs(turn_kwargs: dict[str, Any], *, surface: str = "turn") -> dict[str, Any]:
    keys = (
        "session", "channel", "user", "user_id", "provider", "model", "persona",
        "project", "workspace", "workdir", "turn_mode", "reasoning", "acp_mode", "thought_level",
        "speed", "conversation", "chat_target", "platform_message_id", "interrupt_file",
    )
    row = {key: str(turn_kwargs.get(key) or "") for key in keys}
    row.update({
        "surface": surface,
        "new_session": bool(turn_kwargs.get("new_session", False)),
        "attachments": [str(item) for item in (turn_kwargs.get("attachments") or [])],
        "actor": dict(turn_kwargs.get("actor") or {}),
        "room_mode": bool(turn_kwargs.get("room_mode", False)),
        "ambient": bool(turn_kwargs.get("ambient", False)),
        "unbounded": bool(turn_kwargs.get("unbounded", False)),
        "timeout_sec": int(turn_kwargs.get("timeout_sec") or 0),
    })
    extra_env = turn_kwargs.get("extra_env")
    if isinstance(extra_env, dict):
        row["extra_env"] = dict(extra_env)
    return row


def _resolve_legacy_actor(handler, workspace_id: str, raw_actor) -> dict[str, Any]:
    """Resolve/sanitize plane identity once for one legacy edge request."""
    try:
        from agents_workspace import Host

        ws_obj = Host.from_env().workspace(workspace_id)
    except Exception:  # noqa: BLE001 - unknown workspace means no actor
        ws_obj = None
    try:
        resolved = resolve_request_actor(
            ws_obj,
            handler,
            fallback_actor=raw_actor if isinstance(raw_actor, dict) else {},
        )
    except Exception:  # noqa: BLE001 - actor resolution failure is planeless
        resolved = {}
    return merge_actor_tuple(raw_actor, resolved)


def mediate_params_actor(handler, params):
    """Sanitize a mutable relay ``TurnParams`` actor in place and return it."""
    try:
        workspace_id = _workspace_id(str(getattr(params, "workspace", "") or ""))
        params.actor = _resolve_legacy_actor(
            handler, workspace_id, getattr(params, "actor", {}))
    except Exception:  # noqa: BLE001 - failure to prove identity is planeless
        try:
            params.actor = merge_actor_tuple(getattr(params, "actor", {}), {})
        except Exception:  # noqa: BLE001
            pass
    return params


def _strip_client_user_plane_env(row: dict[str, Any]) -> dict[str, Any]:
    """Remove user-plane identity claims from caller-controlled extra_env.

    ``AGENTS_USER``/``AGENTS_USER_DIR`` are execution-plane outputs of actor
    resolution, not request parameters.  runner.loop children reconcile them
    again in ``klanker.turn``, but foreign ACP executions do not pass through
    that choke point; strip them at the HTTP edge in every path.
    """
    extra = row.get("extra_env")
    if isinstance(extra, dict):
        cleaned = dict(extra)
        cleaned.pop("AGENTS_USER", None)
        cleaned.pop("AGENTS_USER_DIR", None)
        row["extra_env"] = cleaned
    return row


def _forwarded_hop(handler) -> bool:
    try:
        return int(getattr(handler, "headers", {}).get("X-Klanker-Hop") or 0) > 0
    except (TypeError, ValueError):
        return False


def mediate_turn_kwargs_actor(handler, turn_kwargs: dict[str, Any]) -> dict[str, Any]:
    """Return a copy of relay ``turn_kwargs`` with authoritative actor plane keys.

    This seam covers the legacy-driver escape hatch and custom turn hooks as
    well as the normal kernel path: even when execution bypasses abi/v1, a
    client body can never assert ``uid``/``member_id`` directly.
    """
    out = dict(turn_kwargs or {})
    body = getattr(handler, "_klanker_last_body", None)
    if isinstance(body, dict) and body.get("unbounded") is not None:
        raw_unbounded = body.get("unbounded")
        out["unbounded"] = (
            raw_unbounded if isinstance(raw_unbounded, bool)
            else str(raw_unbounded).strip().lower() in {"1", "true", "yes", "on"}
        )
    workspace_id = _workspace_id(str(out.get("workspace") or ""))
    out["actor"] = _resolve_legacy_actor(handler, workspace_id, out.get("actor"))
    out = _strip_client_user_plane_env(out)
    if _forwarded_hop(handler):
        extra = dict(out.get("extra_env") or {})
        extra["KLANKER_TURN_ROUTED"] = "1"
        out["extra_env"] = extra
    return out


def _submit_legacy_turn(
    handler,
    *,
    text: str,
    workspace: str,
    session: str,
    persona: str,
    legacy: dict[str, Any],
):
    """Subscribe first, then invoke turn.submit with the outer lease disabled.

    The relay route has already resolved forwarding and acquired the legacy
    run-lock lease.  ``host_id`` pins this submit to the local kernel so the
    kernel cannot perform a second routing hop for a request the legacy seam
    has already routed to the executing host.
    """
    kernel = _kernel_for(handler)
    workspace_id = _workspace_id(workspace)
    legacy = dict(legacy or {})
    body = getattr(handler, "_klanker_last_body", None)
    body_actor = body.get("actor") if isinstance(body, dict) else None
    raw_actor = body_actor if isinstance(body_actor, dict) else legacy.get("actor")
    legacy["actor"] = _resolve_legacy_actor(handler, workspace_id, raw_actor)
    if _forwarded_hop(handler):
        extra = dict(legacy.get("extra_env") or {})
        extra["KLANKER_TURN_ROUTED"] = "1"
        legacy["extra_env"] = extra
    scope_session = str(session or "").strip() or f"legacy-unbound-{uuid.uuid4().hex}"
    input_obj = {"text": str(text or ""), _LEGACY_INPUT_KEY: dict(legacy)}
    envelope = {
        "schema": "abi/v1",
        "verb": "turn.submit",
        "scope": {"workspace_id": workspace_id, "session_id": scope_session},
        "params": {
            "session_id": scope_session,
            "persona_id": str(persona or ""),
            "host_id": kernel.host_id,
            "input": input_obj,
            "lease": {"acquire": False},
        },
    }
    sub = kernel.subscribe(["turn"])
    response = kernel.invoke(
        envelope,
        transport="legacy-http",
        transport_caller=_transport_caller(handler),
    )
    return kernel, sub, response, workspace_id, scope_session


def _error_from_response(response: dict[str, Any]) -> dict[str, Any]:
    error = response.get("error") if isinstance(response, dict) else None
    return dict(error) if isinstance(error, dict) else {"code": "internal", "message": "kernel submission failed"}


def _result_from_response(response: dict[str, Any]) -> dict[str, Any]:
    result = response.get("result") if isinstance(response, dict) else None
    return dict(result) if isinstance(result, dict) else {}


def _invoke_cancel(kernel, workspace_id: str, record: dict[str, Any], handler) -> dict[str, Any]:
    envelope = {
        "schema": "abi/v1",
        "verb": "turn.cancel",
        "scope": {"workspace_id": workspace_id},
        "params": {"turn_id": str(record.get("turn_id") or "")},
    }
    return kernel.invoke(
        envelope,
        transport="legacy-http",
        transport_caller=_transport_caller(handler),
    )


def _invoke_steer(kernel, workspace_id: str, record: dict[str, Any], text: str, handler) -> dict[str, Any]:
    envelope = {
        "schema": "abi/v1",
        "verb": "turn.steer",
        "scope": {"workspace_id": workspace_id},
        "params": {
            "turn_id": str(record.get("turn_id") or ""),
            "operation_id": str(record.get("operation_id") or ""),
            "input": {"text": str(text or "")},
        },
    }
    return kernel.invoke(
        envelope,
        transport="legacy-http",
        transport_caller=_transport_caller(handler),
    )


def _kernel_active_entries() -> dict[str, tuple[str, dict[str, Any]]]:
    """operation id -> (legacy client run id, meta) for kernel-backed chat entries."""
    try:
        import agents_relay.web as web
    except Exception:  # noqa: BLE001
        return {}
    out: dict[str, tuple[str, dict[str, Any]]] = {}
    with web._ACTIVE_LOCK:  # in-process compatibility registry, not a wire import cycle
        for key, entry in list(web._ACTIVE.items()):
            op = str(entry.get("kernel_operation_id") or "")
            if op:
                out[op] = (str(key), dict(entry.get("meta") or {}))
    return out


def _kernel_active_runs() -> dict[str, str]:
    """operation id -> legacy client run id for kernel-backed chat entries."""
    return {op: row[0] for op, row in _kernel_active_entries().items()}


def _stream_event(kind: str, payload: dict[str, Any]):
    from agents_relay.turn import StreamEvent

    data = {
        key: value
        for key, value in dict(payload or {}).items()
        if key not in {"operation_id", "turn_id", "kind"}
    }
    text = str(data.pop("text", "") or "")
    return StreamEvent(type=kind, text=text, data=data)


def _trailer_event(trailer: dict[str, Any]):
    from agents_relay.turn import StreamEvent

    row = dict(trailer or {})
    return StreamEvent(
        type="trailer",
        session=str(row.get("session") or ""),
        user_id=str(row.get("user_id") or ""),
        alias=str(row.get("alias") or ""),
        returncode=int(row.get("returncode") or 0),
        data=row,
    )


def _delta_payload(entry: dict[str, Any], event: dict[str, Any]) -> dict[str, Any] | None:
    import agents_relay.web as web

    payload = event.get("payload")
    if not isinstance(payload, dict):
        return None
    kind = str(payload.get("kind") or "")
    if kind == "token":
        return {"type": "delta", "text": str(payload.get("token") or "")}
    if kind == "steer":
        return {
            "type": "steer",
            "text": str(payload.get("text") or ""),
            "session": str((entry.get("meta") or {}).get("session") or ""),
        }
    if not kind:
        return None
    stream_event = _stream_event(kind, payload)
    out = web._event_payload(entry, stream_event)
    if kind == "error" and out is not None:
        entry["_legacy_last_error"] = str(out.get("text") or "")
    return out


def _terminal_payloads(entry: dict[str, Any], event: dict[str, Any]) -> list[dict[str, Any]]:
    import agents_relay.web as web

    error = event.get("error")
    if isinstance(error, dict):
        code = str(error.get("code") or "")
        if code == "cancelled":
            # iter_loop_stream_live exits silently on cancel in the legacy
            # driver: no synthetic trailer/error frame is invented here.
            return []
        details = error.get("details") if isinstance(error.get("details"), dict) else {}
        trailer = details.get("trailer") if isinstance(details, dict) else None
        if isinstance(trailer, dict):
            out = web._event_payload(entry, _trailer_event(trailer))
            return [out] if out is not None else []
        text = str(error.get("message") or "turn failed")
        if str(entry.get("_legacy_last_error") or "") == text:
            return []
        return [{"type": "error", "text": text}]
    result = event.get("result")
    if isinstance(result, dict):
        out = web._event_payload(entry, _trailer_event(result))
        return [out] if out is not None else []
    return []


def _finalize_kernel_run(run: str, entry: dict[str, Any], *, status: str = "done") -> None:
    import agents_relay.web as web

    with entry["cond"]:
        entry["done"] = True
        entry["done_at"] = time.monotonic()
        entry["cond"].notify_all()
    steer_raw = str(entry.get("steer_path") or "")
    if steer_raw:
        steer_path = Path(steer_raw)
        interrupt_path = steer_path.with_name(steer_path.name.replace(".steer.jsonl", ".interrupt"))
        for path in (steer_path, interrupt_path):
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
    if web.run_done_hook is not None:
        try:
            web.run_done_hook(run, entry)
        except Exception:  # noqa: BLE001 - lease release never kills reap
            pass
    supervisor = entry.get("supervisor")
    if supervisor is not None:
        journal = entry.get("journal")
        last_seq = 0
        if journal is not None:
            try:
                last_seq = journal.latest_seq(run)
            except Exception:  # noqa: BLE001
                last_seq = 0
        try:
            supervisor.mark_finished(
                run,
                status=status,
                exit_code=(0 if status == "done" else 1),
                last_seq=last_seq,
            )
        except Exception as exc:  # noqa: BLE001
            log.warning("run supervisor finish update failed for %s: %s", run, exc)
    web._schedule_reap(run, entry)


def _drive_kernel_chat_run(
    run: str,
    entry: dict[str, Any],
    *,
    sub,
    submit_response: dict[str, Any],
    operation_id: str,
) -> None:
    import agents_relay.web as web

    saw_output = False
    saw_terminal = False
    saw_error = False
    submitted = bool(submit_response.get("ok"))
    try:
        web._publish(entry, {"type": "start", "run": run})
        for note in entry.pop("pending_notes", []) or []:
            web._publish(entry, note)
        if not submitted:
            error = _error_from_response(submit_response)
            text = str(error.get("message") or "turn failed")
            web._publish(entry, {"type": "error", "text": text})
            saw_terminal = True
            saw_error = True
        else:
            while True:
                try:
                    event = sub.next_event(timeout_ms=1000)
                except TimeoutError:
                    continue
                except RuntimeError:
                    break
                if event.get("event") == "baseline" or event.get("topic") != "turn":
                    continue
                if event.get("event") == "terminal":
                    if str(event.get("operation_id") or "") != operation_id:
                        continue
                    terminal_error = event.get("error") if isinstance(event.get("error"), dict) else {}
                    if str(terminal_error.get("code") or "") == "cancelled":
                        # Cross-surface turn.cancel is the same cancellation
                        # fact as /v1/chat/stop setting the legacy entry event;
                        # mirror it so the legacy no-terminal-on-cancel rule
                        # below does not invent an error frame.
                        entry["cancel"].set()
                    for payload in _terminal_payloads(entry, event):
                        if payload.get("type") == "delta":
                            saw_output = True
                        if payload.get("type") in ("trailer", "error"):
                            saw_terminal = True
                        if payload.get("type") == "error":
                            saw_error = True
                        web._publish(entry, payload)
                    break
                if event.get("event") != "delta":
                    continue
                raw = event.get("payload") if isinstance(event.get("payload"), dict) else {}
                if str(raw.get("operation_id") or "") != operation_id:
                    continue
                payload = _delta_payload(entry, event)
                if payload is None:
                    continue
                if payload.get("type") == "delta":
                    saw_output = True
                if payload.get("type") in ("trailer", "error"):
                    saw_terminal = True
                if payload.get("type") == "error":
                    saw_error = True
                web._publish(entry, payload)
        if submitted and not saw_terminal and not saw_output and not entry["cancel"].is_set():
            web._publish(entry, {"type": "error", "text": "turn ended before completing"})
    except Exception as exc:  # noqa: BLE001
        log.exception("kernel-backed web turn failed (run %s)", run)
        saw_error = True
        web._publish(entry, {"type": "error", "text": str(exc) or exc.__class__.__name__})
    finally:
        if entry["cancel"].is_set():
            status = "canceled"
        elif saw_error or (not saw_terminal and not saw_output):
            status = "failed"
        else:
            status = "done"
        try:
            sub.close()
        finally:
            interrupted_turns.settle(run, entry, status=status)
            try:
                from agents_workspace import Host

                from . import teams

                meta = entry.get("meta") or {}
                workspace = str(meta.get("workspace") or "")
                session = str(meta.get("session") or "")
                if workspace and session and Host.from_env().workspace_exists(workspace):
                    teams.after_turn(
                        Host.from_env(), Host.from_env().workspace(workspace), session, status,
                        request=entry.get("turn_request") if isinstance(entry.get("turn_request"), dict) else None)
            except Exception:  # noqa: BLE001 - a team follow-up never changes the finished turn
                log.debug("team follow-up failed", exc_info=True)
            if status == "canceled":
                # Without an end frame the browser takes a stop for a lost
                # connection and re-attaches for half a minute.
                web._publish(entry, {"type": "run_canceled", "run": run})
            _finalize_kernel_run(run, entry, status=status)
            # An open journal keeps Windows from moving the workspace folder.
            if entry.get("journal") is not None:
                entry["journal"].mark_done(run)


def chat_driver_factory(run: str, entry: dict[str, Any], params, config, handler) -> threading.Thread:
    """Start the legacy chat run through turn.submit, or legacy when escaped."""
    import agents_relay.web as web

    params = mediate_params_actor(handler, params)
    try:
        from agents_workspace import Host

        from . import teams

        workspace = str(getattr(params, "workspace", "") or "")
        text = str(getattr(params, "message", "") or "")
        if workspace and not text.startswith("[team] ") and Host.from_env().workspace_exists(workspace):
            speaker = teams.prepare_turn(
                Host.from_env().workspace(workspace),
                str(getattr(params, "session", "") or ""),
                text,
            )
            if speaker:
                params.persona = speaker
                meta = entry.get("meta")
                if isinstance(meta, dict):
                    meta["persona"] = speaker
    except Exception:  # noqa: BLE001 - a chat without team metadata costs only this lookup
        log.debug("team speaker lookup failed", exc_info=True)
    if not abi_turns_enabled():
        return web._start_run_driver(run, entry, params, config)

    legacy = _legacy_fields_from_params(params, surface="chat.stream", timeout_sec=900)
    # Approval tokens in the legacy browser surface are bound to the client
    # supplied run id; the kernel operation id is internal identity only.
    legacy["run_id"] = str(run or "")
    interrupted_turns.remember(run, entry, params, getattr(handler, "_klanker_last_body", None))
    kernel, sub, response, _workspace, _scope_session = _submit_legacy_turn(
        handler,
        text=params.message,
        workspace=params.workspace,
        session=params.session,
        persona=params.persona,
        legacy=legacy,
    )
    result = _result_from_response(response)
    operation_id = str(result.get("operation_id") or "")
    turn_id = str(result.get("turn_id") or "")
    if operation_id:
        entry["kernel_operation_id"] = operation_id
        entry["kernel_turn_id"] = turn_id
        try:
            provider = kernel.turns.provider
            cfg = getattr(provider, "_config", None) or config
            state = provider._state_dir(_workspace_id(params.workspace), cfg) if provider is not None else None
            if state is not None:
                entry["steer_path"] = str(Path(state) / "interrupts" / f"abi-{operation_id}.steer.jsonl")
        except Exception:  # noqa: BLE001 - steering falls back to the kernel verb
            pass
    thread = threading.Thread(
        target=_drive_kernel_chat_run,
        args=(run, entry),
        kwargs={
            "sub": sub,
            "submit_response": response,
            "operation_id": operation_id,
        },
        name=f"web-turn-{run[:8]}",
        daemon=True,
    )
    entry["thread"] = thread
    thread.start()
    return thread


def _stream_trailer_payload(params, trailer: dict[str, Any]) -> dict[str, Any]:
    payload = {
        "type": "trailer",
        "session": str(trailer.get("session") or ""),
        "user_id": str(trailer.get("user_id") or ""),
        "alias": str(trailer.get("alias") or ""),
        "returncode": int(trailer.get("returncode") or 0),
    }
    error = str(trailer.get("error") or "")
    if error:
        payload["error"] = error
    try:
        from agents_relay.artifacts import sanitize_artifact_refs
        from agents_relay.http_adapter import _turn_artifact_rows

        rows = sanitize_artifact_refs(params.workspace, trailer.get("artifacts")) or _turn_artifact_rows(
            params.workspace, payload["session"]
        )
        if rows:
            payload["artifacts"] = rows
    except Exception:  # noqa: BLE001 - artifact projection is additive legacy metadata
        pass
    return payload


def _stream_client_detached(handler) -> bool:
    """Non-wire peek for an HTTP client close while an idle SSE turn waits.

    Legacy iter_loop_stream notices disconnect only when the next frame write
    fails.  That is correct for wire compatibility but needlessly leaves an
    otherwise silent kernel turn running; this peek preserves the bytes while
    making cancellation prompt.  Any socket/probe uncertainty fails open (the
    write path remains the authoritative detach detector).
    """
    try:
        import select
        import socket

        conn = getattr(handler, "connection", None)
        if conn is None:
            return False
        readable, _w, _x = select.select([conn], [], [], 0)
        if not readable:
            return False
        try:
            return conn.recv(1, socket.MSG_PEEK) == b""
        except BlockingIOError:
            return False
        except OSError:
            return True
    except Exception:  # noqa: BLE001 - probing is best-effort only
        return False


def legacy_stream_hook(handler, params, attachment_notes: list[str]) -> bool:
    """Kernel-backed replacement for the synchronous legacy /v1/stream loop."""
    params = mediate_params_actor(handler, params)
    if not abi_turns_enabled():
        return False
    legacy = _legacy_fields_from_params(params, surface="stream", timeout_sec=600)
    kernel, sub, response, workspace_id, _scope_session = _submit_legacy_turn(
        handler,
        text=params.message,
        workspace=params.workspace,
        session=params.session,
        persona=params.persona,
        legacy=legacy,
    )
    result = _result_from_response(response)
    operation_id = str(result.get("operation_id") or "")
    turn_id = str(result.get("turn_id") or "")
    record = {"turn_id": turn_id, "operation_id": operation_id}

    handler.send_response(200)
    handler.send_header("Content-Type", "text/event-stream")
    handler.send_header("Cache-Control", "no-cache")
    handler.send_header("Connection", "close")
    handler.end_headers()

    detached = False
    try:
        if attachment_notes:
            handler.wfile.write(_sse({"type": "delta", "text": "\n\n".join(attachment_notes) + "\n\n"}))
            handler.wfile.flush()
        if not response.get("ok"):
            error = _error_from_response(response)
            text = str(error.get("message") or "turn failed")
            handler.wfile.write(_sse({"type": "error", "text": text, "error": text}))
            handler.wfile.flush()
            return True
        while True:
            try:
                event = sub.next_event(timeout_ms=1000)
            except TimeoutError:
                if _stream_client_detached(handler):
                    detached = True
                    break
                continue
            except RuntimeError:
                break
            if event.get("event") == "baseline" or event.get("topic") != "turn":
                continue
            out: dict[str, Any] | None = None
            terminal = False
            if event.get("event") == "terminal":
                if str(event.get("operation_id") or "") != operation_id:
                    continue
                terminal = True
                error = event.get("error")
                if isinstance(error, dict):
                    if str(error.get("code") or "") == "cancelled":
                        break
                    details = error.get("details") if isinstance(error.get("details"), dict) else {}
                    trailer = details.get("trailer") if isinstance(details, dict) else None
                    if isinstance(trailer, dict):
                        out = _stream_trailer_payload(params, trailer)
                    else:
                        text = str(error.get("message") or "turn failed")
                        out = {"type": "error", "text": text, "error": text}
                elif isinstance(event.get("result"), dict):
                    out = _stream_trailer_payload(params, event["result"])
            elif event.get("event") == "delta":
                raw = event.get("payload") if isinstance(event.get("payload"), dict) else {}
                if str(raw.get("operation_id") or "") != operation_id:
                    continue
                kind = str(raw.get("kind") or "")
                if kind == "token":
                    out = {"type": "delta", "text": str(raw.get("token") or "")}
                elif kind == "error":
                    text = str(raw.get("text") or "turn failed")
                    out = {"type": "error", "text": text, "error": text}
            if out is not None:
                handler.wfile.write(_sse(out))
                handler.wfile.flush()
            if terminal:
                break
    except (BrokenPipeError, ConnectionResetError, OSError):
        detached = True
        log.info("stream client disconnected")
    finally:
        sub.close()
    if detached and turn_id:
        try:
            _invoke_cancel(kernel, workspace_id, record, handler)
        except Exception as exc:  # noqa: BLE001 - detach must not kill the HTTP worker
            log.info("kernel cancel after /v1/stream detach failed: %s", exc)
    return True


def run_unary_turn(handler, turn_kwargs: dict[str, Any]):
    """Synchronous legacy /v1/turn execution as a kernel turn.submit + terminal wait."""
    from agents_relay.loop_client import LoopTurnResult

    timeout_sec = int(turn_kwargs.get("timeout_sec") or 0)
    legacy = _legacy_fields_from_kwargs(turn_kwargs, surface="turn")
    kernel, sub, response, _workspace_id, _scope_session = _submit_legacy_turn(
        handler,
        text=str(turn_kwargs.get("message") or ""),
        workspace=str(turn_kwargs.get("workspace") or ""),
        session=str(turn_kwargs.get("session") or ""),
        persona=str(turn_kwargs.get("persona") or ""),
        legacy=legacy,
    )
    try:
        if not response.get("ok"):
            error = _error_from_response(response)
            raise RuntimeError(str(error.get("message") or "kernel turn submission failed"))
        result0 = _result_from_response(response)
        operation_id = str(result0.get("operation_id") or "")
        tokens: list[str] = []
        deadline = None if timeout_sec <= 0 else time.monotonic() + timeout_sec + 30.0
        while True:
            wait_ms = 1000
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("kernel turn did not reach a terminal event")
                wait_ms = max(1, min(1000, int(remaining * 1000)))
            try:
                event = sub.next_event(timeout_ms=wait_ms)
            except TimeoutError:
                continue
            if event.get("event") == "baseline" or event.get("topic") != "turn":
                continue
            if event.get("event") == "delta":
                raw = event.get("payload") if isinstance(event.get("payload"), dict) else {}
                if str(raw.get("operation_id") or "") == operation_id and str(raw.get("kind") or "") == "token":
                    tokens.append(str(raw.get("token") or ""))
                continue
            if event.get("event") != "terminal" or str(event.get("operation_id") or "") != operation_id:
                continue
            if isinstance(event.get("result"), dict):
                result = event["result"]
                reactions = result.get("reactions")
                return LoopTurnResult(
                    reply=str(result.get("text") or "".join(tokens)),
                    session=str(result.get("session") or ""),
                    user_id=str(result.get("user_id") or ""),
                    alias=str(result.get("alias") or ""),
                    returncode=int(result.get("returncode") or 0),
                    stderr="",
                    reactions=tuple(row for row in reactions if isinstance(row, dict)) if isinstance(reactions, list) else (),
                )
            error = event.get("error") if isinstance(event.get("error"), dict) else {}
            details = error.get("details") if isinstance(error.get("details"), dict) else {}
            trailer = details.get("trailer") if isinstance(details.get("trailer"), dict) else {}
            reactions = trailer.get("reactions")
            returncode = int(trailer.get("returncode") or details.get("returncode") or 1)
            return LoopTurnResult(
                reply=str(details.get("reply") or "".join(tokens)),
                session=str(trailer.get("session") or ""),
                user_id=str(trailer.get("user_id") or ""),
                alias=str(trailer.get("alias") or ""),
                returncode=returncode,
                stderr=str(error.get("message") or ""),
                reactions=tuple(row for row in reactions if isinstance(row, dict)) if isinstance(reactions, list) else (),
            )
    finally:
        sub.close()


def web_turn_stop_hook(body: dict, handler) -> list[str]:
    """Cancel matching kernel turns for /v1/chat/stop's sweep semantics."""
    try:
        kernel = _kernel_for(handler)
    except Exception as exc:  # noqa: BLE001 - bare relay fallback must stay usable
        log.info("kernel unavailable for chat stop: %s", exc)
        return []
    run = str(body.get("run") or "").strip()
    ws_filter = str(body.get("workspace") or "").strip()
    explicit_turn = str(body.get("turn_id") or "").strip()
    explicit_op = str(body.get("operation_id") or "").strip()
    explicit_session = str(body.get("session") or "").strip()
    active_entries = _kernel_active_entries()
    active_by_op = {op: row[0] for op, row in active_entries.items()}
    stopped: list[str] = []
    for record in kernel.turns.list(running_only=True):
        op = str(record.get("operation_id") or "")
        turn_id = str(record.get("turn_id") or "")
        if explicit_session and str(record.get("session_id") or "") != explicit_session:
            continue
        if explicit_turn or explicit_op:
            if explicit_turn and turn_id != explicit_turn:
                continue
            if explicit_op and op != explicit_op:
                continue
        elif run and not explicit_session:
            if run not in {op, turn_id, active_by_op.get(op, "")}:
                continue
        elif ws_filter:
            # For legacy browser runs the wire workspace filter is against
            # the client-supplied workspace field preserved in entry meta
            # (possibly empty), not the kernel's resolved default workspace.
            # ABI-only turns have no legacy meta and use the kernel scope.
            active_meta = (active_entries.get(op) or ("", {}))[1]
            workspace_for_filter = str(active_meta.get("workspace") or "") if op in active_entries else str(record.get("workspace_id") or "")
            if workspace_for_filter != ws_filter:
                continue
        response = _invoke_cancel(kernel, str(record.get("workspace_id") or ws_filter), record, handler)
        if not response.get("ok"):
            error = _error_from_response(response)
            if str(error.get("code") or "") != "not_found":
                log.info("kernel turn cancel failed for %s: %s", turn_id, error.get("message"))
            continue
        wire_id = active_by_op.get(op) or op or turn_id
        if wire_id and wire_id not in stopped:
            stopped.append(wire_id)
    return stopped


def web_turn_steer_hook(
    session: str,
    text: str,
    *,
    workspace: str = "",
    persona: str = "",
    handler=None,
):
    """Resolve a web-session injection through the kernel turn registry."""
    if handler is None:
        return None
    try:
        kernel = _kernel_for(handler)
    except Exception as exc:  # noqa: BLE001
        log.info("kernel unavailable for inject: %s", exc)
        return None
    active_entries = _kernel_active_entries()
    active_by_op = {op: row[0] for op, row in active_entries.items()}
    matches = []
    for record in kernel.turns.list(running_only=True):
        op = str(record.get("operation_id") or "")
        if str(record.get("session_id") or "") != str(session or ""):
            continue
        active_meta = (active_entries.get(op) or ("", {}))[1]
        if op in active_entries:
            workspace_for_filter = str(active_meta.get("workspace") or "")
            persona_for_filter = str(active_meta.get("persona") or "")
        else:
            workspace_for_filter = str(record.get("workspace_id") or "")
            persona_for_filter = str(record.get("persona_id") or "")
        if workspace and workspace_for_filter != workspace:
            continue
        if persona and persona_for_filter != persona:
            continue
        matches.append(record)
    if not matches:
        return None
    record = matches[-1]
    response = _invoke_steer(kernel, str(record.get("workspace_id") or workspace), record, text, handler)
    if not response.get("ok"):
        error = _error_from_response(response)
        log.info("kernel steer failed for %s: %s", record.get("turn_id"), error.get("message"))
        return (str(record.get("operation_id") or ""), None)
    op = str(record.get("operation_id") or "")
    return (active_by_op.get(op) or op, {"turn_id": record.get("turn_id"), "operation_id": op})

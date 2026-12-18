"""Process-local relay compatibility for loop-governor telemetry and unbounded turns.

agents-relay is a separate package.  Klanker serves the HTTP surface, so the
wire widening needed by the harness LoopGovernor is installed here instead of
editing the installed relay in place.
"""

from __future__ import annotations

import os
import sys
import threading
from dataclasses import dataclass
from typing import Any

_TRUE = {"1", "true", "yes", "on"}
_REQUEST = threading.local()


def truthy(value: object) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    return str(value or "").strip().lower() in _TRUE


def unbounded_env_enabled() -> bool:
    return truthy(os.environ.get("AGENTS_UNBOUNDED")) or truthy(os.environ.get("KLANKER_UNBOUNDED"))


def unbounded_enabled(value: object = False) -> bool:
    return truthy(value) or unbounded_env_enabled()


def _request_unbounded() -> bool:
    return bool(getattr(_REQUEST, "unbounded", False))


def _numeric(row: dict[str, Any], key: str) -> int | float | None:
    value = row.get(key)
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def install_relay_loop_governor_compat() -> bool:
    """Widen relay turn params, sideband types, SSE projection, and argv/env.

    The shim is idempotent.  It intentionally remains process-local: concurrent
    turns carry their flag on ``TurnParams`` and never mutate a global executor
    setting.
    """
    try:
        import agents_relay.turn as relay_turn
    except Exception:  # noqa: BLE001 - no relay means no HTTP surface
        return False

    types = frozenset(getattr(relay_turn, "STRUCTURED_EVENT_TYPES", frozenset()))
    relay_turn.STRUCTURED_EVENT_TYPES = frozenset((*types, "checkpoint", "compaction"))

    original_params = getattr(relay_turn, "TurnParams", None)
    if original_params is not None and not getattr(original_params, "_klanker_unbounded_params", False):
        @dataclass
        class KlankerTurnParams(original_params):  # type: ignore[misc, valid-type]
            unbounded: bool = False

            def __post_init__(self) -> None:
                self.unbounded = unbounded_enabled(self.unbounded or _request_unbounded())

        KlankerTurnParams._klanker_unbounded_params = True  # type: ignore[attr-defined]
        relay_turn.TurnParams = KlankerTurnParams
        for module_name in (
            "agents_relay.web",
            "agents_relay.loop_client",
            "agents_relay.acp",
            "agents_relay.channel_client",
            "agents_relay.webhooks",
        ):
            module = sys.modules.get(module_name)
            if module is not None and getattr(module, "TurnParams", None) is original_params:
                module.TurnParams = KlankerTurnParams

    if not getattr(relay_turn.turn_params_from_body, "_klanker_unbounded", False):
        original_from_body = relay_turn.turn_params_from_body

        def turn_params_from_body(body: dict[str, Any]):
            params = original_from_body(body)
            if isinstance(body, dict) and truthy(body.get("unbounded")):
                params.unbounded = True
            return params

        turn_params_from_body._klanker_unbounded = True  # type: ignore[attr-defined]
        relay_turn.turn_params_from_body = turn_params_from_body

    if not getattr(relay_turn.build_loop_argv, "_klanker_unbounded", False):
        original_build_argv = relay_turn.build_loop_argv

        def build_loop_argv(params, config):
            argv = original_build_argv(params, config)
            runner_loop = getattr(relay_turn, "_is_runner_loop_cmd", lambda _argv: False)
            if unbounded_enabled(getattr(params, "unbounded", False)) and runner_loop(argv):
                forms = ("--unbounded",)
                if not any(arg == forms[0] or str(arg).startswith("--unbounded=") for arg in argv):
                    argv.append("--unbounded")
            return argv

        build_loop_argv._klanker_unbounded = True  # type: ignore[attr-defined]
        relay_turn.build_loop_argv = build_loop_argv

    if not getattr(relay_turn.prepare_loop, "_klanker_unbounded", False):
        original_prepare = relay_turn.prepare_loop

        def prepare_loop(params, config):
            updated, notes, extra = original_prepare(params, config)
            if unbounded_enabled(getattr(params, "unbounded", False)):
                extra = dict(extra or {})
                extra["AGENTS_UNBOUNDED"] = "1"
                extra["KLANKER_UNBOUNDED"] = "1"
            return updated, notes, extra

        prepare_loop._klanker_unbounded = True  # type: ignore[attr-defined]
        relay_turn.prepare_loop = prepare_loop

    try:
        import agents_relay.loop_client as loop_client
    except Exception:  # noqa: BLE001
        loop_client = None
    if loop_client is not None and not getattr(loop_client.run_loop_turn, "_klanker_unbounded", False):
        original_loop_client_run = loop_client.run_loop_turn

        def run_loop_turn(*args, **kwargs):
            enabled = truthy(kwargs.pop("unbounded", False))
            previous = _request_unbounded()
            _REQUEST.unbounded = enabled
            try:
                return original_loop_client_run(*args, **kwargs)
            finally:
                _REQUEST.unbounded = previous

        run_loop_turn._klanker_unbounded = True  # type: ignore[attr-defined]
        loop_client.run_loop_turn = run_loop_turn

    if not getattr(relay_turn.run_loop_turn, "_klanker_unbounded", False):
        original_turn_run = relay_turn.run_loop_turn

        def relay_run_loop_turn(*args, **kwargs):
            enabled = truthy(kwargs.pop("unbounded", False))
            previous = _request_unbounded()
            _REQUEST.unbounded = enabled
            try:
                return original_turn_run(*args, **kwargs)
            finally:
                _REQUEST.unbounded = previous

        relay_run_loop_turn._klanker_unbounded = True  # type: ignore[attr-defined]
        relay_turn.run_loop_turn = relay_run_loop_turn

    try:
        import agents_relay.web as relay_web
    except Exception:  # noqa: BLE001
        relay_web = None
    if relay_web is not None:
        if not getattr(relay_web._event_payload, "_klanker_loop_governor", False):
            original_event_payload = relay_web._event_payload

            def event_payload(entry: dict[str, Any], event):
                if event.type == "checkpoint":
                    data = dict(getattr(event, "data", None) or {})
                    return {
                        "type": "checkpoint",
                        "round": _numeric(data, "round"),
                        "quantum": _numeric(data, "quantum"),
                        "stall_score": _numeric(data, "stall_score"),
                        "progress_rounds": _numeric(data, "progress_rounds"),
                        "status": str(data.get("status") or event.text or ""),
                    }
                if event.type == "compaction":
                    data = dict(getattr(event, "data", None) or {})
                    return {
                        "type": "compaction",
                        "tier": _numeric(data, "tier"),
                        "before_tokens": _numeric(data, "before_tokens"),
                        "after_tokens": _numeric(data, "after_tokens"),
                        "messages_compacted": _numeric(data, "messages_compacted"),
                    }
                return original_event_payload(entry, event)

            event_payload._klanker_loop_governor = True  # type: ignore[attr-defined]
            relay_web._event_payload = event_payload

        if not getattr(relay_web.handle_chat_stream, "_klanker_unbounded", False):
            original_handle = relay_web.handle_chat_stream

            def handle_chat_stream(handler, body, *, query=None):
                previous = _request_unbounded()
                _REQUEST.unbounded = isinstance(body, dict) and truthy(body.get("unbounded"))
                try:
                    return original_handle(handler, body, query=query)
                finally:
                    _REQUEST.unbounded = previous

            handle_chat_stream._klanker_unbounded = True  # type: ignore[attr-defined]
            relay_web.handle_chat_stream = handle_chat_stream
            try:
                import agents_relay.http_adapter as http_adapter

                if getattr(http_adapter, "handle_chat_stream", None) is original_handle:
                    http_adapter.handle_chat_stream = handle_chat_stream
            except Exception:  # noqa: BLE001
                pass

    try:
        import agents_relay.http_adapter as http_adapter
    except Exception:  # noqa: BLE001
        http_adapter = None
    if http_adapter is not None:
        keys = frozenset(getattr(http_adapter, "_ENVELOPE_KEYS", frozenset()))
        http_adapter._ENVELOPE_KEYS = frozenset((*keys, "unbounded"))
        optional = tuple(getattr(http_adapter, "_OPTIONAL_TURN_KWARGS", ()))
        if "unbounded" not in optional:
            http_adapter._OPTIONAL_TURN_KWARGS = (*optional, "unbounded")
    return True

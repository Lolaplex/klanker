"""Focused tests for fast-turn thinking persistence and chat route events."""
from __future__ import annotations

import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest

from klanker.chat_orders import queue_chat
from klanker.fast_turn import _record_fast_turn


def _assistant_event(store, session: str):
    events = list(store.get_events_for_session(session))
    return next(
        event for event in reversed(events)
        if event.type == "message" and event.metadata.get("role") == "assistant"
    )


def _record(tmp_path: Path, *, thinking: str):
    from agents_traces.store import TraceStore

    store = TraceStore(traces_dir=tmp_path / "traces")
    params = SimpleNamespace(channel="web", user="user", project="", actor=None)
    resolved = SimpleNamespace(user=SimpleNamespace(id="u_test"))
    ws = SimpleNamespace(id="ws_test")
    _record_fast_turn(
        trace_store=store,
        session_id="ses_test",
        user_text="question",
        assistant_text="answer",
        params=params,
        resolved=resolved,
        ws=ws,
        persona_id="default",
        model="model",
        duration_ms=1.0,
        usage=None,
        thinking=thinking,
    )
    return _assistant_event(store, "ses_test")


def test_record_fast_turn_persists_thinking_on_assistant_message(tmp_path: Path) -> None:
    event = _record(tmp_path, thinking="first thought\nsecond thought")
    assert event.metadata["thinking"] == "first thought\nsecond thought"


def test_record_fast_turn_omits_empty_thinking(tmp_path: Path) -> None:
    event = _record(tmp_path, thinking="  ")
    assert "thinking" not in event.metadata


def test_record_fast_turn_truncates_thinking(tmp_path: Path) -> None:
    event = _record(tmp_path, thinking="x" * 32_100)
    thinking = event.metadata["thinking"]
    assert thinking.startswith("x" * 32_000)
    assert thinking.endswith("\n… [truncated]")
    assert len(thinking) == 32_000 + len("\n… [truncated]")


def _ws(root: Path, ws_id: str, label: str = ""):
    folder = root / ws_id
    return SimpleNamespace(
        id=ws_id,
        label=label,
        dir=folder,
        relay_state=folder / "relay",
        traces=folder / "traces",
    )


def _install_fake_relay(monkeypatch: pytest.MonkeyPatch, emit_event) -> None:
    relay = ModuleType("agents_relay")
    workspaces = ModuleType("agents_relay.workspaces")
    workspaces.set_session_title = lambda *_args, **_kwargs: None
    events = ModuleType("agents_relay.events")
    events.emit_event = emit_event
    relay.workspaces = workspaces
    relay.events = events
    monkeypatch.setitem(sys.modules, "agents_relay", relay)
    monkeypatch.setitem(sys.modules, "agents_relay.workspaces", workspaces)
    monkeypatch.setitem(sys.modules, "agents_relay.events", events)


def test_queue_chat_emits_chat_routed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    emitted: list[tuple[str, dict[str, str], str]] = []

    def emit_event(kind: str, payload: dict[str, str] | None = None, *, workspace: str = "") -> None:
        emitted.append((kind, dict(payload or {}), workspace))

    _install_fake_relay(monkeypatch, emit_event)
    home = _ws(tmp_path, "ws_home", "Home")
    target = _ws(tmp_path, "ws_target", "Target label")

    order = queue_chat(
        home,
        "ses_home_1",
        target,
        text="do the child task",
        session="ses_child_1",
        title="Child task",
        action="attach",
        user_id="u_test",
    )

    assert order["session"] == "ses_child_1"
    assert emitted == [
        (
            "chat.routed",
            {
                "workspace": "ws_target",
                "workspace_label": "Target label",
                "home_workspace": "ws_home",
                "home_session": "ses_home_1",
                "session": "ses_child_1",
                "action": "attach",
            },
            "ws_target",
        )
    ]


def test_queue_chat_emits_chat_routed_on_payload_wire(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    emitted: list[tuple[str, dict[str, str], str]] = []

    def emit_event(kind: str, payload: dict[str, str] | None = None, *, workspace: str = "") -> None:
        emitted.append((kind, dict(payload or {}), workspace))

    _install_fake_relay(monkeypatch, emit_event)
    home = _ws(tmp_path, "ws_home", "Home")
    target = _ws(tmp_path, "ws_target", "Target label")

    queue_chat(
        home,
        "ses_home_1",
        target,
        text="do the child task",
        session="ses_child_1",
        action="create",
    )

    assert emitted == [
        (
            "chat.routed",
            {
                "workspace": "ws_target",
                "workspace_label": "Target label",
                "home_workspace": "ws_home",
                "home_session": "ses_home_1",
                "session": "ses_child_1",
                "action": "create",
            },
            "ws_target",
        )
    ]


def test_queue_chat_succeeds_when_chat_routed_emit_raises(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def emit_event(_kind: str, **_payload: str) -> None:
        raise RuntimeError("relay unavailable")

    _install_fake_relay(monkeypatch, emit_event)
    home = _ws(tmp_path, "ws_home", "Home")
    target = _ws(tmp_path, "ws_target")

    order = queue_chat(
        home,
        "ses_home_1",
        target,
        text="do the child task",
        session="ses_child_1",
        action="create",
    )

    assert order["session"] == "ses_child_1"
    assert order["workspace"] == "ws_target"

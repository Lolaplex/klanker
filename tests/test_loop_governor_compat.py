"""Loop-governor relay compatibility and unbounded pass-through."""

from __future__ import annotations

import dataclasses
import sys

import pytest

from klanker.loop_governor_compat import install_relay_loop_governor_compat
from klanker.turn import apply_unbounded_env


def _relay_config():
    from agents_relay.config import RelayConfig

    return RelayConfig(
        loop_cmd=(sys.executable, "-m", "klanker.turn"),
        loop_provider="openai.default",
        relay_secret="",
        telegram_bot_token="",
        telegram_allowed_chat_ids=(),
        relay_host="127.0.0.1",
        relay_port=8787,
        telegram_poll_timeout=1,
    )


def test_unbounded_wire_param_survives_replace_prepare_and_argv(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("AGENTS_UNBOUNDED", raising=False)
    monkeypatch.delenv("KLANKER_UNBOUNDED", raising=False)
    assert install_relay_loop_governor_compat() is True
    import agents_relay.turn as relay_turn

    params = relay_turn.turn_params_from_body({"text": "work", "unbounded": True})
    assert getattr(params, "unbounded", False) is True
    params = dataclasses.replace(params, deliver="stream")
    assert getattr(params, "unbounded", False) is True

    prepared, _notes, extra = relay_turn.prepare_loop(params, _relay_config())
    assert getattr(prepared, "unbounded", False) is True
    assert extra["AGENTS_UNBOUNDED"] == "1"
    assert extra["KLANKER_UNBOUNDED"] == "1"
    argv = relay_turn.build_loop_argv(prepared, _relay_config())
    assert "--unbounded" in argv


def test_loop_governor_sidebands_project_as_typed_sse() -> None:
    assert install_relay_loop_governor_compat() is True
    import agents_relay.web as relay_web
    from agents_relay.turn import StreamEvent

    checkpoint = relay_web._event_payload({"meta": {}}, StreamEvent(
        type="checkpoint",
        data={"round": 30, "quantum": 1, "stall_score": 0, "progress_rounds": 30, "status": "extending"},
    ))
    assert checkpoint == {
        "type": "checkpoint",
        "round": 30,
        "quantum": 1,
        "stall_score": 0,
        "progress_rounds": 30,
        "status": "extending",
    }
    compaction = relay_web._event_payload({"meta": {}}, StreamEvent(
        type="compaction",
        data={"tier": 1, "before_tokens": 9000, "after_tokens": 4200, "messages_compacted": 8},
    ))
    assert compaction == {
        "type": "compaction",
        "tier": 1,
        "before_tokens": 9000,
        "after_tokens": 4200,
        "messages_compacted": 8,
    }


def test_klanker_turn_env_aliases_append_harness_flag(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in ("KLANKER_UNBOUNDED", "AGENTS_UNBOUNDED"):
        monkeypatch.setitem(__import__("os").environ, key, "")
        monkeypatch.delenv(key, raising=False)
    args = ["--message", "work"]
    apply_unbounded_env(args)
    assert "--unbounded" not in args
    monkeypatch.setenv("KLANKER_UNBOUNDED", "1")
    apply_unbounded_env(args)
    assert args.count("--unbounded") == 1

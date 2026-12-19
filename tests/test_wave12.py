"""Wave 12: SessionNarrator (#182) + wake word (#199)."""
from __future__ import annotations

import json

import pytest


# -- #182 SessionNarrator -------------------------------------------------------

class TestSessionNarrator:
    def test_read_only_invariant(self):
        from klanker.narrator import SessionNarrator

        narrator = SessionNarrator()
        assert narrator.role == "observer"
        assert narrator.can_mutate is False
        # role/can_mutate are immutable — a mutating agent could never
        # disguise itself by flipping the flags.
        with pytest.raises(AttributeError):
            narrator.role = "persona"
        with pytest.raises(AttributeError):
            narrator.can_mutate = True

    def test_no_mutation_methods(self):
        from klanker.narrator import SessionNarrator

        narrator = SessionNarrator()
        for name in dir(narrator):
            assert not name.startswith(("write", "delete", "mutate", "execute", "run_", "send")), name

    def test_narrate_events_chronological(self):
        from klanker.narrator import SessionNarrator

        narrator = SessionNarrator()
        events = [
            {"ts": 300.0, "kind": "msg", "text": "third"},
            {"ts": 100.0, "kind": "msg", "text": "first"},
            {"ts": 200.0, "kind": "tool", "text": "second"},
        ]
        entries = narrator.narrate_events(events)
        assert [e.ts for e in entries] == [100.0, 200.0, 300.0]
        assert "first" in entries[0].summary
        assert entries[0].kind == "msg"

    def test_narrate_events_input_order_never_trusted(self):
        from klanker.narrator import SessionNarrator

        narrator = SessionNarrator()
        shuffled = [{"ts": float(t), "kind": "e", "text": str(t)} for t in (9, 1, 5, 3, 7)]
        entries = narrator.narrate_events(shuffled)
        assert [e.ts for e in entries] == [1.0, 3.0, 5.0, 7.0, 9.0]

    def test_build_session_book_across_sessions(self):
        from klanker.narrator import SessionNarrator

        narrator = SessionNarrator()
        sessions = {
            "ses-b": [
                {"ts": 500.0, "kind": "msg", "text": "b1"},
                {"ts": 600.0, "kind": "msg", "text": "b2"},
            ],
            "ses-a": [
                {"ts": 100.0, "kind": "msg", "text": "a1"},
                {"ts": 200.0, "kind": "tool", "text": "a2"},
                {"ts": 150.0, "kind": "msg", "text": "a1.5"},
            ],
        }
        book = narrator.build_session_book(sessions)
        assert book.total_events == 5
        assert len(book.chapters) == 2
        # chapters ordered by first event ts: ses-a (100) before ses-b (500)
        assert book.chapters[0]["session"] == "ses-a"
        assert book.chapters[1]["session"] == "ses-b"
        # entries inside chapters chronological
        a_entries = book.chapters[0]["entries"]
        assert [e["ts"] for e in a_entries] == [100.0, 150.0, 200.0]
        # serializable digest
        json.dumps(book.to_dict())

    def test_empty_session_is_honest_empty_chapter(self):
        from klanker.narrator import SessionNarrator

        book = SessionNarrator().build_session_book({"ses-x": []})
        assert book.chapters[0]["events"] == 0
        assert book.chapters[0]["started_at"] is None

    def test_summary_truncates_long_text(self):
        from klanker.narrator import SessionNarrator

        entries = SessionNarrator().narrate_events([
            {"ts": 1.0, "kind": "msg", "text": "x" * 500},
        ])
        assert len(entries[0].summary) <= 150
        assert entries[0].summary.endswith("...")


# -- #199 wake word --------------------------------------------------------------

class TestWakeWordConfig:
    def test_defaults(self):
        from klanker.wake_word import WakeWordConfig

        cfg = WakeWordConfig()
        assert cfg.enabled is False
        assert cfg.engine == "vosk"
        assert cfg.model_id == "vosk-model-small-en-us-0.15"
        assert cfg.phrase == "hey klanker"
        assert cfg.sensitivity == 0.5

    def test_round_trip(self, tmp_path):
        from klanker.wake_word import WakeWordConfig, load_wake_word_config, save_wake_word_config

        cfg = WakeWordConfig(enabled=True, engine="sherpa", phrase="hey test", sensitivity=0.7)
        path = save_wake_word_config(cfg, tmp_path / "wake_word.json")
        loaded = load_wake_word_config(path)
        assert loaded.enabled is True
        assert loaded.engine == "sherpa"
        assert loaded.phrase == "hey test"
        assert loaded.sensitivity == 0.7

    def test_missing_file_returns_defaults(self, tmp_path):
        from klanker.wake_word import load_wake_word_config

        cfg = load_wake_word_config(tmp_path / "nonexistent.json")
        assert cfg.enabled is False

    def test_from_dict_clamps_sensitivity(self):
        from klanker.wake_word import WakeWordConfig

        assert WakeWordConfig.from_dict({"sensitivity": 5.0}).sensitivity == 1.0
        assert WakeWordConfig.from_dict({"sensitivity": -1}).sensitivity == 0.0
        assert WakeWordConfig.from_dict({"engine": "evil"}).engine == "vosk"

    def test_disabled_config_fails_loudly(self):
        from klanker.wake_word import WakeWordConfig, test_wake_word

        result = test_wake_word(WakeWordConfig(enabled=False), b"\x00" * 100)
        assert result.ok is False
        assert result.error == "wake_word_disabled"

    def test_missing_model_loud_with_download_hint(self):
        from klanker.wake_word import WakeWordConfig, test_wake_word

        cfg = WakeWordConfig(enabled=True)
        result = test_wake_word(cfg, b"\x00" * 100, model_present_fn=lambda m: False)
        assert result.ok is False
        assert result.error == "missing_capability"
        assert "agents-compute" in result.install_hint
        assert "vosk" in result.install_hint

    def test_trigger_pass(self):
        from klanker.wake_word import WakeWordConfig, test_wake_word

        cfg = WakeWordConfig(enabled=True, sensitivity=0.5)
        result = test_wake_word(
            cfg,
            b"\x01" * 1600,
            detector_fn=lambda pcm, c: {"triggered": True, "confidence": 0.9},
            model_present_fn=lambda m: True,
        )
        assert result.ok is True
        assert result.triggered is True
        assert result.confidence == 0.9

    def test_trigger_below_sensitivity_not_ok(self):
        from klanker.wake_word import WakeWordConfig, test_wake_word

        cfg = WakeWordConfig(enabled=True, sensitivity=0.8)
        result = test_wake_word(
            cfg,
            b"\x01" * 100,
            detector_fn=lambda pcm, c: {"triggered": True, "confidence": 0.6},
            model_present_fn=lambda m: True,
        )
        assert result.triggered is True
        assert result.ok is False  # confident detection below threshold is honest

    def test_detector_exception_is_loud_error(self):
        from klanker.wake_word import WakeWordConfig, test_wake_word

        def boom(pcm, cfg):
            raise RuntimeError("mic exploded")

        cfg = WakeWordConfig(enabled=True)
        result = test_wake_word(cfg, b"x", detector_fn=boom, model_present_fn=lambda m: True)
        assert result.ok is False
        assert "detector_error" in result.error

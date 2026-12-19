"""Wave 10/11 surfaces: GenUI prompt, teleport bridge, canvas jets,
shares export, flow/v1 DAG (klanker#165/#367/#369/#374/#302/#303)."""
from __future__ import annotations

import json

import pytest


# -- #165 GenUI prompt addendum -------------------------------------------------

class TestGenuiPromptAddendum:
    def test_disabled_by_default(self, monkeypatch):
        monkeypatch.delenv("KLANKER_GENUI", raising=False)
        from klanker.prompt import genui_prompt_addendum

        assert genui_prompt_addendum() == []

    def test_enabled_with_env(self, monkeypatch):
        monkeypatch.setenv("KLANKER_GENUI", "1")
        from klanker.prompt import genui_prompt_addendum

        lines = genui_prompt_addendum()
        assert lines
        text = "\n".join(lines)
        assert "openui" in text
        for kind in ("card", "metric", "table", "chart", "pills", "form", "button"):
            assert kind in text
        # fail-closed contract is taught
        assert "NEVER" in text or "never" in text

    def test_integrated_in_system_prompt(self, monkeypatch):
        monkeypatch.setenv("KLANKER_GENUI", "1")
        from klanker.prompt import build_system_prompt
        from klanker.sensing import HostCapabilities

        caps = HostCapabilities(
            os_name="test", is_tty=False, python_version="3.12",
            python_executable="/usr/bin/python",
            suite_modules={"memory": True},
        )
        prompt = build_system_prompt(caps)
        assert "openui" in prompt

    def test_absent_when_disabled(self, monkeypatch):
        monkeypatch.delenv("KLANKER_GENUI", raising=False)
        from klanker.prompt import build_system_prompt
        from klanker.sensing import HostCapabilities

        caps = HostCapabilities(
            os_name="test", is_tty=False, python_version="3.12",
            python_executable="/usr/bin/python",
            suite_modules={"memory": True},
        )
        prompt = build_system_prompt(caps)
        assert "openui" not in prompt


# -- #367 teleport bridge ---------------------------------------------------------

class TestKlankerTeleportBridge:
    def test_screen_fails_closed_by_default(self, monkeypatch):
        monkeypatch.delenv("AGENTS_ALLOW_REMOTE_SCREEN", raising=False)
        from klanker.teleport import KlankerTeleportBridge

        bridge = KlankerTeleportBridge()
        status, body = bridge.teleport_screen({"target_host": "h"})
        assert status == 403
        assert body["error"] == "remote_screen_disabled"

    def test_screen_opt_in(self):
        from klanker.teleport import KlankerTeleportBridge

        bridge = KlankerTeleportBridge(
            allow_remote_screen=True,
            capture_fn=lambda h: {"thumbnail": "b64", "ocr_summary": "text"},
        )
        status, body = bridge.teleport_screen({"target_host": "host-a"})
        assert status == 200
        assert body["ok"] is True
        assert body["thumbnail"] == "b64"

    def test_screen_strips_raw_frames(self):
        from klanker.teleport import KlankerTeleportBridge

        bridge = KlankerTeleportBridge(
            allow_remote_screen=True,
            capture_fn=lambda h: {
                "thumbnail": "b64",
                "raw_frame": b"\x00" * 100,
                "frame_bytes": b"\x01" * 50,
                "pixels": [1, 2, 3],
                "data": "raw",
            },
        )
        status, body = bridge.teleport_screen({"target_host": "h"})
        assert status == 200
        assert "raw_frame" not in body
        assert "frame_bytes" not in body
        assert "pixels" not in body
        assert "data" not in body
        assert body["thumbnail"] == "b64"

    def test_barge_in_under_200ms(self):
        from klanker.teleport import KlankerTeleportBridge

        calls = []
        bridge = KlankerTeleportBridge(
            stop_tts_fn=lambda: calls.append("tts") or True,
            pause_hands_fn=lambda: calls.append("hands") or True,
        )
        status, body = bridge.barge_in({})
        assert status == 200
        assert body["tts_stopped"] is True
        assert body["hands_paused"] is True
        assert body["elapsed_ms"] < 200
        assert calls == ["tts", "hands"]

    def test_barge_in_hook_failure_isolated(self):
        from klanker.teleport import KlankerTeleportBridge

        def boom():
            raise RuntimeError("x")

        bridge = KlankerTeleportBridge(stop_tts_fn=boom, pause_hands_fn=lambda: True)
        status, body = bridge.barge_in({})
        assert status == 200
        assert body["tts_stopped"] is False
        assert body["hands_paused"] is True

    def test_install_uninstall_hooks(self, monkeypatch):
        import agents_relay.http_adapter as ha
        from klanker.teleport import (
            KlankerTeleportBridge,
            install_teleport_hooks,
            uninstall_teleport_hooks,
        )

        monkeypatch.setattr(ha, "teleport_screen_fn", None, raising=False)
        monkeypatch.setattr(ha, "barge_in_fn", None, raising=False)
        bridge = KlankerTeleportBridge()
        assert install_teleport_hooks(bridge) is True
        assert ha.teleport_screen_fn == bridge.teleport_screen
        assert ha.barge_in_fn == bridge.barge_in
        uninstall_teleport_hooks()
        assert ha.teleport_screen_fn is None
        assert ha.barge_in_fn is None


# -- #369 canvas jets ----------------------------------------------------------------

class TestCanvasJets:
    def test_spawn_three_concurrent_jets(self):
        from klanker.canvas_jets import CanvasCard, spawn_jets

        card = CanvasCard(card_id="c1", title="Research", content="root")
        branches = spawn_jets(
            card,
            ["direction A", "direction B", "direction C"],
            runner_fn=lambda p: f"result for {p}",
        )
        assert len(branches) == 3
        assert all(b.status == "done" for b in branches)
        assert all(b.parent_card_id == "c1" for b in branches)
        ids = {b.jet_id for b in branches}
        assert len(ids) == 3  # independent cards
        contents = {b.content for b in branches}
        assert "result for direction A" in contents

    def test_jet_failure_isolated(self):
        from klanker.canvas_jets import CanvasCard, spawn_jets

        def runner(p):
            if "bad" in p:
                raise RuntimeError("boom")
            return "fine"

        card = CanvasCard(card_id="c1", title="T", content="")
        branches = spawn_jets(card, ["good one", "bad one"], runner_fn=runner)
        statuses = {b.prompt: b.status for b in branches}
        assert statuses["good one"] == "done"
        assert statuses["bad one"] == "failed"

    def test_klcanvas_round_trip(self):
        from klanker.canvas_jets import (
            CanvasCard,
            JetBranch,
            PinAnchor,
            export_klcanvas,
            import_klcanvas,
        )

        card = CanvasCard(
            card_id="c1", title="Multi\nline | title", content="body | with\nnewlines",
            kind="note", x=10.5, y=-3.0,
            pins=[PinAnchor(node_id="n1", kind="span", target="words 4-9", comment="check this")],
        )
        jet = JetBranch(jet_id="j1", parent_card_id="c1", prompt="go deep | now",
                        status="done", content="jet content\nmultiline")
        text = export_klcanvas([card], [jet])
        assert text.startswith("klcanvas v1\n")
        cards2, jets2 = import_klcanvas(text)
        assert len(cards2) == 1
        assert cards2[0].title == card.title
        assert cards2[0].content == card.content
        assert cards2[0].x == 10.5
        assert cards2[0].y == -3.0
        assert cards2[0].pins[0].target == "words 4-9"
        assert cards2[0].pins[0].comment == "check this"
        assert jets2[0].prompt == "go deep | now"
        assert jets2[0].content == "jet content\nmultiline"

    def test_klcanvas_git_diffable_one_line_per_entity(self):
        from klanker.canvas_jets import CanvasCard, export_klcanvas

        cards = [CanvasCard(card_id="a", title="t", content="c"),
                 CanvasCard(card_id="b", title="t2", content="c2")]
        text = export_klcanvas(cards)
        card_lines = [ln for ln in text.splitlines() if ln.startswith("card ")]
        assert len(card_lines) == 2

    def test_import_rejects_garbage(self):
        from klanker.canvas_jets import import_klcanvas

        with pytest.raises(ValueError):
            import_klcanvas("not a canvas\n")

    def test_pin_agent_payload(self):
        from klanker.canvas_jets import CanvasCard, PinAnchor, build_pin_agent_payload

        pin = PinAnchor(node_id="n7", kind="bbox", target="10,20,100,50", comment="why?")
        card = CanvasCard(card_id="c9", title="Design", content="x")
        payload = build_pin_agent_payload(pin, card)
        assert payload["type"] == "pin_context"
        assert payload["pin"]["kind"] == "bbox"
        assert payload["card"]["card_id"] == "c9"
        assert "why?" in payload["prompt"]
        json.dumps(payload)  # must be JSON-serializable


# -- #374 shares export ---------------------------------------------------------------

class TestSharesExport:
    def test_immutable_sha256_deterministic(self):
        from klanker.shares_export import build_frozen_snapshot

        content = {"title": "Board", "items": [1, 2, 3]}
        a = build_frozen_snapshot("ws-1", "T", "board", content)
        b = build_frozen_snapshot("ws-1", "T", "board", dict(content))
        assert a["sha256"] == b["sha256"]
        assert len(a["sha256"]) == 64

    def test_strips_private_threads(self):
        from klanker.shares_export import build_frozen_snapshot

        content = {
            "visible": "yes",
            "threads": [{"internal": "note"}],
            "op_log": ["op1"],
            "secrets": {"key": "value"},
            "nested": {"token": "abc", "ok": "fine"},
        }
        snap = build_frozen_snapshot("ws-1", "T", "doc", content)
        payload = snap["payload"]
        assert payload["visible"] == "yes"
        assert "threads" not in payload
        assert "op_log" not in payload
        assert "secrets" not in payload
        assert "token" not in payload["nested"]
        assert payload["nested"]["ok"] == "fine"

    def test_redacts_secret_shaped_strings(self):
        from klanker.shares_export import build_frozen_snapshot

        content = {"note": "use key sk-abcdef123456789 please"}
        snap = build_frozen_snapshot("ws-1", "T", "doc", content)
        assert "sk-abcdef123456789" not in snap["payload"]["note"]
        assert "[redacted]" in snap["payload"]["note"]

    def test_content_mutation_after_freeze_does_not_change_digest(self):
        from klanker.shares_export import build_frozen_snapshot

        content = {"items": [1]}
        snap = build_frozen_snapshot("ws-1", "T", "doc", content)
        digest_before = snap["sha256"]
        content["items"].append(999)  # mutate live content
        assert snap["sha256"] == digest_before
        assert snap["payload"]["items"] == [1]


# -- #302/#303 flow/v1 DAG ---------------------------------------------------------------

class TestFlowV1:
    def _linear_flow(self):
        return {
            "schema": "flow/v1",
            "nodes": [
                {"id": "t", "type": "trigger"},
                {"id": "m", "type": "media"},
                {"id": "l", "type": "llm"},
                {"id": "s", "type": "store"},
                {"id": "o", "type": "output"},
            ],
            "edges": [
                {"from": "t", "to": "m"},
                {"from": "m", "to": "l"},
                {"from": "l", "to": "s"},
                {"from": "s", "to": "o"},
            ],
        }

    def test_valid_topological_order(self):
        from klanker.flow_v1 import validate_flow

        order = validate_flow(self._linear_flow())
        assert order == ["t", "m", "l", "s", "o"]

    def test_dag_with_fan_in(self):
        from klanker.flow_v1 import validate_flow

        flow = {
            "schema": "flow/v1",
            "nodes": [
                {"id": "a", "type": "trigger"},
                {"id": "b", "type": "llm"},
                {"id": "c", "type": "llm"},
                {"id": "d", "type": "output"},
            ],
            "edges": [
                {"from": "a", "to": "b"},
                {"from": "a", "to": "c"},
                {"from": "b", "to": "d"},
                {"from": "c", "to": "d"},
            ],
        }
        order = validate_flow(flow)
        assert order[0] == "a"
        assert order[-1] == "d"
        assert set(order) == {"a", "b", "c", "d"}

    def test_cycle_rejected_loudly(self):
        from klanker.flow_v1 import FlowCycleError, validate_flow

        flow = {
            "schema": "flow/v1",
            "nodes": [
                {"id": "a", "type": "trigger"},
                {"id": "b", "type": "llm"},
            ],
            "edges": [
                {"from": "a", "to": "b"},
                {"from": "b", "to": "a"},
            ],
        }
        with pytest.raises(FlowCycleError):
            validate_flow(flow)

    def test_self_loop_rejected(self):
        from klanker.flow_v1 import FlowCycleError, validate_flow

        flow = {
            "schema": "flow/v1",
            "nodes": [{"id": "a", "type": "llm"}],
            "edges": [{"from": "a", "to": "a"}],
        }
        with pytest.raises(FlowCycleError):
            validate_flow(flow)

    def test_unknown_node_type_rejected(self):
        from klanker.flow_v1 import FlowValidationError, validate_flow

        flow = {
            "schema": "flow/v1",
            "nodes": [{"id": "x", "type": "evil"}],
            "edges": [],
        }
        with pytest.raises(FlowValidationError):
            validate_flow(flow)

    def test_edge_to_unknown_node_rejected(self):
        from klanker.flow_v1 import FlowValidationError, validate_flow

        flow = {
            "schema": "flow/v1",
            "nodes": [{"id": "a", "type": "trigger"}],
            "edges": [{"from": "a", "to": "ghost"}],
        }
        with pytest.raises(FlowValidationError):
            validate_flow(flow)

    def test_render_flow_vars(self):
        from klanker.flow_v1 import render_flow_vars

        out = render_flow_vars(
            "transcribe {{ input.file }} then summarise with {{llm.model}}",
            {"input": {"file": "meeting.wav"}, "llm": {"model": "local"}},
        )
        assert out == "transcribe meeting.wav then summarise with local"

    def test_unknown_var_raises(self):
        from klanker.flow_v1 import FlowValidationError, render_flow_vars

        with pytest.raises(FlowValidationError):
            render_flow_vars("{{missing}}", {})

    def test_flow_var_names(self):
        from klanker.flow_v1 import flow_var_names

        assert flow_var_names("{{a}} and {{ b.c }}") == ["a", "b.c"]

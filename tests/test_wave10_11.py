"""Wave 10/11 surfaces: GenUI prompt and teleport bridge (klanker#165/#367)."""
from __future__ import annotations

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


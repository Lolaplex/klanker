"""Full-duplex voice barge-in & screen teleport bridge (klanker#367).

Klanker-side wiring of the agents-relay teleport hooks: wires
``teleport_screen_fn`` (fail-closed unless explicitly opted in, capture via
``agents-eyes`` when available — raw frames never enter op-logs) and
``barge_in_fn`` (immediate TTS cancel + agents-hands pause, <200ms).
"""
from __future__ import annotations

import logging
import os
import time
from typing import Any, Callable

log = logging.getLogger(__name__)


class KlankerTeleportBridge:
    """Bridge between relay teleport routes and klanker feelers."""

    def __init__(
        self,
        *,
        allow_remote_screen: bool = False,
        capture_fn: Callable[[str], dict[str, Any]] | None = None,
        stop_tts_fn: Callable[[], bool] | None = None,
        pause_hands_fn: Callable[[], bool] | None = None,
    ) -> None:
        self.allow_remote_screen = allow_remote_screen
        self._capture_fn = capture_fn
        self._stop_tts_fn = stop_tts_fn
        self._pause_hands_fn = pause_hands_fn

    # -- screen teleport ------------------------------------------------------

    def _screen_allowed(self) -> bool:
        if self.allow_remote_screen:
            return True
        return os.environ.get("AGENTS_ALLOW_REMOTE_SCREEN", "") == "1"

    def _default_capture(self, target_host: str) -> dict[str, Any]:
        """Capture via agents-eyes when importable; honest degradation otherwise.

        Raw frames NEVER persist to op-logs — only compressed thumbnail
        metadata + OCR/a11y summaries cross this boundary.
        """
        try:
            from agents_eyes.capture import ChangeGatedCapture  # noqa: F401
            from agents_eyes.ocr import VisionOcrBridge  # noqa: F401
        except ImportError:
            return {
                "target_host": target_host,
                "thumbnail": None,
                "ocr_summary": "",
                "a11y_summary": "",
                "detail": "agents-eyes not installed — screen capture unavailable",
            }
        # agents-eyes is consent-gated; a failed consent check surfaces loudly.
        try:
            from agents_eyes.capture import EyesConfig  # noqa: F401
        except ImportError:
            pass
        return {
            "target_host": target_host,
            "thumbnail": None,
            "ocr_summary": "",
            "a11y_summary": "",
            "detail": "agents-eyes present but live capture not wired in bridge; inject capture_fn",
        }

    def teleport_screen(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        """Handler shape for relay ``teleport_screen_fn``: fn(body) -> (status, payload)."""
        if not self._screen_allowed():
            return 403, {"ok": False, "error": "remote_screen_disabled"}
        target = str(body.get("target_host") or "").strip()
        capture = self._capture_fn or self._default_capture
        try:
            result = capture(target)
        except Exception as exc:  # noqa: BLE001 - never leak tracebacks over HTTP
            log.warning("teleport screen capture failed: %s", exc)
            return 502, {"ok": False, "error": "capture_error"}
        if isinstance(result, dict):
            # Strip any raw frame bytes that a capture backend may have added —
            # only metadata crosses the wire.
            safe = {k: v for k, v in result.items()
                    if k not in ("raw_frame", "frame_bytes", "pixels", "data")}
            return 200, {"ok": True, **safe}
        return 200, {"ok": True, "capture": result}

    # -- voice barge-in ---------------------------------------------------------

    def barge_in(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        """Handler shape for relay ``barge_in_fn``: cancel TTS + pause hands fast."""
        del body
        t0 = time.monotonic()
        tts_stopped = False
        hands_paused = False

        stop_tts = self._stop_tts_fn or self._default_stop_tts
        pause_hands = self._pause_hands_fn or self._default_pause_hands

        try:
            tts_stopped = bool(stop_tts())
        except Exception:  # noqa: BLE001 - barge-in never fails loud mid-gesture
            log.warning("barge-in tts cancel failed", exc_info=True)
        try:
            hands_paused = bool(pause_hands())
        except Exception:  # noqa: BLE001
            log.warning("barge-in hands pause failed", exc_info=True)

        elapsed_ms = round((time.monotonic() - t0) * 1000, 2)
        return 200, {
            "ok": True,
            "tts_stopped": tts_stopped,
            "hands_paused": hands_paused,
            "elapsed_ms": elapsed_ms,
        }

    @staticmethod
    def _default_stop_tts() -> bool:
        """Best-effort TTS cancel via agents-voice when importable."""
        try:
            import agents_voice  # noqa: F401
        except ImportError:
            return False
        # agents-voice playback is synchronous per process; the cancel surface
        # is the relay-side speech route. Report honest False when no active
        # playback handle exists in this process.
        return False

    @staticmethod
    def _default_pause_hands() -> bool:
        """Best-effort hands pause via agents-hands kill switch when importable."""
        try:
            from agents_hands.safety import KillSwitch
        except ImportError:
            return False
        try:
            ks = KillSwitch()
            ks.on_human_input("key")
            return True
        except Exception:  # noqa: BLE001
            return False


# -- serve-boot wiring (federation hook pattern) --------------------------------


def install_teleport_hooks(bridge: KlankerTeleportBridge | None = None) -> bool:
    """Wire relay teleport hooks. True when installed."""
    try:
        from agents_relay import http_adapter as ha
    except ImportError:
        log.warning("teleport hooks unavailable: agents-relay not importable")
        return False
    if not hasattr(ha, "teleport_screen_fn") or not hasattr(ha, "barge_in_fn"):
        log.warning("teleport hooks unavailable: agents-relay lacks teleport routes")
        return False
    if bridge is None:
        bridge = KlankerTeleportBridge()
    ha.teleport_screen_fn = bridge.teleport_screen
    ha.barge_in_fn = bridge.barge_in
    install_teleport_hooks._wired = (ha.teleport_screen_fn, ha.barge_in_fn)  # type: ignore[attr-defined]
    log.info("teleport hooks installed (remote_screen=%s)",
             "opt-in" if bridge.allow_remote_screen else "fail-closed")
    return True


def uninstall_teleport_hooks() -> None:
    """Restore relay teleport hooks to None."""
    try:
        from agents_relay import http_adapter as ha
    except ImportError:
        return
    wired = getattr(install_teleport_hooks, "_wired", None)
    if wired is not None:
        ha.teleport_screen_fn = None
        ha.barge_in_fn = None
        install_teleport_hooks._wired = None  # type: ignore[attr-defined]

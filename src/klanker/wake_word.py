"""Vosk wake-word config & test hook (klanker#199).

Config persists in host config; the test hook verifies mic/model trigger
honestly — a missing model is a loud ``missing_capability`` with the
agents-compute download hint, never a silent pass.
"""
from __future__ import annotations

import json
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable, Literal


@dataclass
class WakeWordConfig:
    enabled: bool = False
    engine: Literal["vosk", "sherpa"] = "vosk"
    model_id: str = "vosk-model-small-en-us-0.15"
    phrase: str = "hey klanker"
    sensitivity: float = 0.5

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "WakeWordConfig":
        if not isinstance(data, dict):
            return cls()
        engine = str(data.get("engine") or "vosk")
        if engine not in ("vosk", "sherpa"):
            engine = "vosk"
        try:
            sensitivity = float(data.get("sensitivity", 0.5))
        except (TypeError, ValueError):
            sensitivity = 0.5
        return cls(
            enabled=bool(data.get("enabled", False)),
            engine=engine,  # type: ignore[arg-type]
            model_id=str(data.get("model_id") or "vosk-model-small-en-us-0.15"),
            phrase=str(data.get("phrase") or "hey klanker"),
            sensitivity=min(1.0, max(0.0, sensitivity)),
        )


def _config_path() -> Path:
    from agents_workspace import Host

    return Host.from_env().dir / "wake_word.json"


def load_wake_word_config(path: Path | None = None) -> WakeWordConfig:
    cfg_path = path or _config_path()
    try:
        return WakeWordConfig.from_dict(json.loads(cfg_path.read_text(encoding="utf-8")))
    except (OSError, json.JSONDecodeError):
        return WakeWordConfig()


def save_wake_word_config(cfg: WakeWordConfig, path: Path | None = None) -> Path:
    cfg_path = path or _config_path()
    cfg_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = cfg_path.with_suffix(".tmp")
    tmp.write_text(json.dumps(cfg.to_dict(), indent=2, sort_keys=True), encoding="utf-8")
    tmp.replace(cfg_path)
    return cfg_path


@dataclass
class WakeTestResult:
    ok: bool
    triggered: bool = False
    confidence: float = 0.0
    error: str = ""
    install_hint: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _default_model_present(model_id: str) -> bool:
    """Honest local check: does the model exist in the agents-compute cache?"""
    try:
        from agents_workspace import Host

        cache = Host.from_env().cache / "compute-cache" / "downloads"
    except Exception:  # noqa: BLE001
        return False
    return (cache / model_id).exists() or any(cache.glob(f"{model_id}*")) if cache.exists() else False


def test_wake_word(
    cfg: WakeWordConfig,
    pcm_bytes: bytes,
    *,
    detector_fn: Callable[[bytes, WakeWordConfig], dict[str, Any]] | None = None,
    model_present_fn: Callable[[str], bool] | None = None,
) -> WakeTestResult:
    """Verify the wake-word pipeline against real PCM bytes.

    Fails loudly with ``missing_capability`` + agents-compute download hint
    when the model is absent — never a silent pass.
    """
    if not cfg.enabled:
        return WakeTestResult(ok=False, error="wake_word_disabled")
    present = model_present_fn or _default_model_present
    if not present(cfg.model_id):
        return WakeTestResult(
            ok=False,
            error="missing_capability",
            install_hint=(
                f"wake-word model '{cfg.model_id}' not installed — download it with "
                f"agents-compute (vosk-wake-word pack): `agents-compute downloads`"
            ),
        )
    if detector_fn is None:
        return WakeTestResult(
            ok=False,
            error="missing_capability",
            install_hint="no detector wired — inject detector_fn or install agents-ears[vosk]",
        )
    try:
        result = detector_fn(pcm_bytes, cfg)
    except Exception as exc:  # noqa: BLE001 - loud, honest error surface
        return WakeTestResult(ok=False, error=f"detector_error: {exc}")
    triggered = bool(result.get("triggered", False))
    confidence = float(result.get("confidence", 0.0) or 0.0)
    return WakeTestResult(
        ok=triggered and confidence >= cfg.sensitivity,
        triggered=triggered,
        confidence=confidence,
    )

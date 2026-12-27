"""Voice for the core: agents-ears listens, agents-voice speaks.

The packages own the providers, the keys and the requests. ``choice`` is the
provider a workspace or the setup names; empty means the packages decide.
"""

from __future__ import annotations

import os
from dataclasses import replace
from pathlib import Path

STT_PROVIDERS = ("groq", "openai", "local-whisper", "faster-whisper")
TTS_PROVIDERS = ("groq", "openai", "azure", "local")


def _env(*names: str) -> str:
    return next((v for n in names if (v := os.environ.get(n, "").strip())), "")


def _off(package: str) -> dict:
    return {"ready": False, "provider": "", "reason": f"voice needs the {package} package"}


def listening(choice: str = "") -> dict:
    """Whether audio can be transcribed: ready, provider, reason."""
    try:
        from agents_ears import transcribe_status
        from agents_ears.config import load_config
    except ImportError:
        return _off("agents-ears")
    cfg = load_config()
    return transcribe_status(replace(cfg, transcribe_provider=choice) if choice else cfg)


def transcribe(path: Path, choice: str = "") -> dict:
    """Return text, provider and model. Raises RuntimeError with the reason."""
    try:
        import agents_ears
    except ImportError as exc:
        raise RuntimeError(_off("agents-ears")["reason"]) from exc
    provider = choice or listening()["provider"]
    model = ""
    if provider == "openai":
        model = _env("KLANKER_OPENAI_STT_MODEL")
    elif provider in ("local", "local-whisper", "faster-whisper"):
        model = _env("KLANKER_STT_MODEL", "KLANKER_WHISPER_MODEL")
    return agents_ears.transcribe(path, provider=choice, model=model)


def _voice_settings(choice: str, model: str = "", voice: str = ""):
    from agents_voice.synth import prepare

    cfg = prepare(None, choice, model, voice)
    if cfg.provider in ("custom", "openai"):
        cfg.base_url = _env("KLANKER_TTS_BASE_URL", "VOICE_BASE_URL").rstrip("/") or cfg.base_url
    cfg.azure_region = _env("KLANKER_AZURE_SPEECH_REGION") or cfg.azure_region
    return cfg


def speaking(choice: str = "") -> dict:
    """Whether text can be spoken: ready, provider, reason, model, voice."""
    try:
        import agents_voice.synth  # noqa: F401
    except ImportError:
        return _off("agents-voice")
    try:
        cfg = _voice_settings(choice)
    except RuntimeError as exc:
        return {"ready": False, "provider": choice, "reason": str(exc)}
    out = {"ready": True, "provider": cfg.provider, "reason": "", "model": cfg.model, "voice": cfg.voice}
    if cfg.provider == "custom":
        from .onboarding import _openai_models_probe

        ok, detail = _openai_models_probe(cfg.base_url, timeout=0.8)
        if not ok:
            out.update(ready=False, reason=f"{cfg.base_url}: {detail}")
    return out


def synthesize(text: str, choice: str = "", *, model: str = "", voice: str = "") -> dict:
    """Return audio, format and provider. Raises RuntimeError with the reason."""
    try:
        import agents_voice
    except ImportError as exc:
        raise RuntimeError(_off("agents-voice")["reason"]) from exc
    cfg = _voice_settings(choice, model, voice)
    audio, fmt = agents_voice.synthesize(text, config=cfg)
    if not audio:
        raise RuntimeError(f"{cfg.provider} returned no audio")
    return {"audio": audio, "format": fmt, "provider": cfg.provider}


def save_choice(stt: str, tts: str) -> None:
    """Keep the setup's choice in the packages, so every caller uses it."""
    if stt:
        from agents_ears.config import update_config

        update_config(transcribe_provider=stt)
    if tts:
        from agents_voice.config import save_config

        save_config(provider="custom" if tts == "local" else tts)

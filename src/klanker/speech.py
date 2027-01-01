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
STT_KEY_ENVS = {"groq": "GROQ_API_KEY", "openai": "OPENAI_API_KEY"}
TTS_KEY_ENVS = {"groq": "GROQ_API_KEY", "openai": "OPENAI_API_KEY", "azure": "AZURE_SPEECH_KEY"}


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


def _key_configured(host, env_name: str) -> bool:
    """Whether a provider key exists, without exposing its value."""
    if os.environ.get(env_name, "").strip():
        return True
    try:
        import agents_workspace

        return env_name in agents_workspace.list_secret_names(host=host, scope="host")
    except Exception:
        return False


def _ears_config():
    try:
        from agents_ears.config import load_config

        return load_config()
    except Exception:
        return None


def voice_config_snapshot(host) -> dict:
    """Host-level voice configuration and readiness, with key presence only."""
    cfg = _ears_config()
    stt = listening(str(getattr(cfg, "transcribe_provider", "") or ""))
    tts = speaking("")
    return {
        "ok": True,
        "stt": {
            "provider": str(getattr(cfg, "transcribe_provider", "") or ""),
            "language": str(getattr(cfg, "language", "de-en") or "de-en"),
            "eureka_url": str(getattr(cfg, "eureka_url", "") or ""),
            "ready": bool(stt.get("ready")),
            "active_provider": str(stt.get("provider") or ""),
            "reason": str(stt.get("reason") or ""),
            "providers": ["", "groq", "openai", "eureka", "local-whisper", "faster-whisper"],
            "keys": {k: _key_configured(host, env) for k, env in STT_KEY_ENVS.items()},
        },
        "tts": {
            "provider": str(tts.get("provider") or ""),
            "model": str(tts.get("model") or ""),
            "voice": str(tts.get("voice") or ""),
            "ready": bool(tts.get("ready")),
            "reason": str(tts.get("reason") or ""),
            "providers": ["", "groq", "openai", "azure", "local"],
            "keys": {k: _key_configured(host, env) for k, env in TTS_KEY_ENVS.items()},
        },
    }


def update_voice_config(host, payload: dict) -> dict:
    """Update host-level STT/TTS choices and provider keys, then return a snapshot."""
    if not isinstance(payload, dict):
        raise ValueError("voice config payload must be an object")

    import agents_workspace

    stt_data = payload.get("stt")
    if stt_data is not None:
        if not isinstance(stt_data, dict):
            raise ValueError("stt config must be an object")
        allowed = {"", "groq", "openai", "eureka", "local-whisper", "faster-whisper"}
        if "provider" in stt_data and stt_data["provider"] not in allowed:
            raise ValueError(f"unknown stt provider: {stt_data['provider']}")

        updates = {}
        if "provider" in stt_data:
            updates["transcribe_provider"] = str(stt_data["provider"]).strip()
        if "language" in stt_data:
            updates["language"] = str(stt_data["language"]).strip()
        if "eureka_url" in stt_data:
            updates["eureka_url"] = str(stt_data["eureka_url"]).strip()
        if updates:
            from agents_ears.config import update_config

            update_config(**updates)

        if "api_key_provider" in stt_data:
            key_provider = stt_data["api_key_provider"]
            if key_provider not in STT_KEY_ENVS:
                raise ValueError(f"unknown stt key provider: {key_provider}")
            env_name = STT_KEY_ENVS[key_provider]
            if stt_data.get("clear_api_key"):
                agents_workspace.delete_secret(env_name, host=host, scope="host")
            elif isinstance(stt_data.get("api_key"), str) and stt_data["api_key"].strip():
                agents_workspace.write_secret(env_name, stt_data["api_key"].strip(), host=host, scope="host")

    tts_data = payload.get("tts")
    if tts_data is not None:
        if not isinstance(tts_data, dict):
            raise ValueError("tts config must be an object")
        allowed = {"", "groq", "openai", "azure", "local"}
        if "provider" in tts_data and tts_data["provider"] not in allowed:
            raise ValueError(f"unknown tts provider: {tts_data['provider']}")
        if "provider" in tts_data and tts_data["provider"]:
            save_choice("", tts_data["provider"])
        if "api_key_provider" in tts_data:
            key_provider = tts_data["api_key_provider"]
            if key_provider not in TTS_KEY_ENVS:
                raise ValueError(f"unknown tts key provider: {key_provider}")
            env_name = TTS_KEY_ENVS[key_provider]
            if tts_data.get("clear_api_key"):
                agents_workspace.delete_secret(env_name, host=host, scope="host")
            elif isinstance(tts_data.get("api_key"), str) and tts_data["api_key"].strip():
                agents_workspace.write_secret(env_name, tts_data["api_key"].strip(), host=host, scope="host")

    return voice_config_snapshot(host)

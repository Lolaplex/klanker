import sys
import types
from types import SimpleNamespace

import pytest

import agents_workspace
from klanker import speech


@pytest.fixture
def ears_config(monkeypatch):
    cfg = SimpleNamespace(transcribe_provider="groq", language="de-en", eureka_url="")
    updates = {}

    def load_config():
        return cfg

    def update_config(**kwargs):
        updates.update(kwargs)
        for key, value in kwargs.items():
            setattr(cfg, key, value)

    ears = types.ModuleType("agents_ears")
    config = types.ModuleType("agents_ears.config")
    config.load_config = load_config
    config.update_config = update_config
    ears.config = config
    monkeypatch.setitem(sys.modules, "agents_ears", ears)
    monkeypatch.setitem(sys.modules, "agents_ears.config", config)
    return SimpleNamespace(cfg=cfg, updates=updates)


@pytest.fixture
def voice_status(monkeypatch):
    monkeypatch.setattr(
        speech,
        "listening",
        lambda choice="": {"ready": True, "provider": choice or "groq", "reason": ""},
    )
    monkeypatch.setattr(
        speech,
        "speaking",
        lambda choice="": {
            "ready": True,
            "provider": "azure",
            "reason": "",
            "model": "tts-1",
            "voice": "nova",
        },
    )


@pytest.fixture
def vault(monkeypatch):
    names = set()
    writes = {}
    deletes = []

    def list_secret_names(*, host=None, scope=None):
        assert scope == "host"
        return sorted(names)

    def write_secret(name, value, *, host=None, scope=None):
        assert scope == "host"
        writes[name] = value
        names.add(name)

    def delete_secret(name, *, host=None, scope=None):
        assert scope == "host"
        deletes.append(name)
        names.discard(name)

    monkeypatch.setattr(agents_workspace, "list_secret_names", list_secret_names)
    monkeypatch.setattr(agents_workspace, "write_secret", write_secret)
    monkeypatch.setattr(agents_workspace, "delete_secret", delete_secret)
    for env in ("GROQ_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY"):
        monkeypatch.delenv(env, raising=False)
    return SimpleNamespace(names=names, writes=writes, deletes=deletes)


def strings_nested(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for key, item in value.items():
            yield from strings_nested(key)
            yield from strings_nested(item)
    elif isinstance(value, (list, tuple)):
        for item in value:
            yield from strings_nested(item)


def test_snapshot_shape(ears_config, voice_status, vault):
    snap = speech.voice_config_snapshot(host="host-a")

    assert snap["ok"] is True
    assert snap["stt"]["provider"] == "groq"
    assert snap["stt"]["language"] == "de-en"
    assert snap["stt"]["eureka_url"] == ""
    assert snap["stt"]["ready"] is True
    assert snap["stt"]["active_provider"] == "groq"
    assert snap["stt"]["reason"] == ""
    assert snap["stt"]["providers"] == ["", "groq", "openai", "eureka", "local-whisper", "faster-whisper"]
    assert snap["stt"]["keys"] == {"groq": False, "openai": False}
    assert snap["tts"] == {
        "provider": "azure",
        "model": "tts-1",
        "voice": "nova",
        "ready": True,
        "reason": "",
        "providers": ["", "groq", "openai", "azure", "local"],
        "keys": {"groq": False, "openai": False, "azure": False},
    }


def test_key_configured_is_boolean_and_never_leaks_key(ears_config, voice_status, vault, monkeypatch):
    secret = "sk-live-secret-value"
    monkeypatch.setenv("GROQ_API_KEY", secret)

    snap = speech.voice_config_snapshot(host="host-a")

    assert snap["stt"]["keys"]["groq"] is True
    assert all(type(value) is bool for value in snap["stt"]["keys"].values())
    assert all(type(value) is bool for value in snap["tts"]["keys"].values())
    assert secret not in list(strings_nested(snap))


def test_update_stt_provider_language_and_api_key(ears_config, voice_status, vault):
    snap = speech.update_voice_config(
        "host-a",
        {
            "stt": {
                "provider": "openai",
                "language": " en ",
                "api_key_provider": "openai",
                "api_key": " sk-test-key ",
            }
        },
    )

    assert ears_config.updates["transcribe_provider"] == "openai"
    assert ears_config.updates["language"] == "en"
    assert vault.writes == {"OPENAI_API_KEY": "sk-test-key"}
    assert "OPENAI_API_KEY" in vault.names
    assert snap["stt"]["provider"] == "openai"
    assert snap["stt"]["language"] == "en"
    assert snap["stt"]["keys"]["openai"] is True


def test_clear_api_key_deletes_host_secret(ears_config, voice_status, vault):
    vault.names.add("OPENAI_API_KEY")

    speech.update_voice_config(
        "host-a",
        {"stt": {"api_key_provider": "openai", "clear_api_key": True}},
    )

    assert vault.deletes == ["OPENAI_API_KEY"]
    assert "OPENAI_API_KEY" not in vault.names


@pytest.mark.parametrize(
    "payload",
    [
        {"stt": {"provider": "bad-stt"}},
        {"tts": {"provider": "bad-tts"}},
    ],
)
def test_invalid_provider_raises_value_error(ears_config, voice_status, vault, payload):
    with pytest.raises(ValueError):
        speech.update_voice_config("host-a", payload)


def test_non_dict_payload_raises_value_error(ears_config, voice_status, vault):
    with pytest.raises(ValueError):
        speech.update_voice_config("host-a", "not-a-dict")

"""Phase 6 capability instructions, provider choice, secrets, and lifecycle hooks."""
from __future__ import annotations

import sys
import types
from pathlib import Path

import pytest

from klanker.helpjson import build_manifests, command_agent_instructions
from klanker.lifecycle_bus import LifecycleBus
from klanker.onboarding import OnboardingError, apply_action, fresh_record
from klanker.secret_prompts import (
    SecretReferenceError,
    detect_unsaved_secrets,
    redact_known_secrets_by_name,
    substitute_secret_refs,
)


def test_generated_command_overlays_carry_trusted_actionable_instructions():
    spec = {
        "name": "agents_memory",
        "commands": {
            "search": {"description": "search memory", "usage": "search QUERY"},
            "write": {"description": "write memory", "usage": "write TEXT"},
            "curated": {
                "description": "curated command",
                "agent_instructions": "Use only for canonical memory writes.\nNever invent a memory id.",
            },
        },
    }
    rows = build_manifests(spec, alias="memory", module="agents_memory")
    by_name = {row["name"]: row for row in rows}
    assert by_name["mcp.memory.curated"]["agent_instructions"] == "Use only for canonical memory writes.\nNever invent a memory id."
    assert by_name["mcp.memory.curated"]["agent_instructions_trusted"] is True
    search = by_name["mcp.memory.search"]
    assert search["agent_instructions_trusted"] is True
    assert "agents_memory search" in search["agent_instructions"]
    assert "read-only" in search["agent_instructions"]
    assert "schema" in search["agent_instructions"]
    write = by_name["mcp.memory.write"]
    assert "mutating" in write["agent_instructions"]
    assert "user intends" in write["agent_instructions"]
    passthrough = by_name["mcp.memory.argv"]
    assert passthrough["agent_instructions_trusted"] is True
    assert "no narrower generated command overlay" in passthrough["agent_instructions"]


def test_package_curated_instructions_apply_and_control_chars_are_stripped():
    spec = {"agent_instructions": "Package contract.\x00 use carefully"}
    meta = {"description": "read things"}
    out = command_agent_instructions(spec, meta, alias="docs", module="agents_docs", command="list", read=True, description="read things")
    assert out == "Package contract. use carefully"
    assert command_agent_instructions(spec, {"agent_instructions": "Command contract."}, alias="docs", module="agents_docs", command="list", read=True, description="read things") == "Command contract."


def _setup_row(page: str) -> dict:
    row = fresh_record("ada")
    row["step"] = "setup"
    row["setup_page"] = page
    row["page"] = "goal"
    return row


def test_onboarding_persists_media_and_vectordb_provider_choices():
    row = _setup_row("model")
    saved = apply_action(
        row,
        "answer",
        page="model",
        answers={
            "provider": "echo",
            "provider_model": "small",
            "stt_provider": "openai",
            "tts_provider": "azure",
            "vectordb_provider": "local-http",
            "vectordb_url": "http://127.0.0.1:8080/",
            "vectordb_model": "embed-small",
        },
    )
    assert saved["setup"]["stt_provider"] == "openai"
    assert saved["setup"]["tts_provider"] == "azure"
    assert saved["setup"]["vectordb_provider"] == "local-http"
    assert saved["setup"]["vectordb_url"] == "http://127.0.0.1:8080"
    assert saved["setup"]["vectordb_model"] == "embed-small"


def test_onboarding_rejects_unknown_media_provider_choices(monkeypatch):
    monkeypatch.delenv("AGENTS_MEMORY_EMBED_ALLOW_REMOTE", raising=False)
    row = _setup_row("model")
    base = {"provider": "echo", "provider_model": ""}
    with pytest.raises(OnboardingError, match="STT"):
        apply_action(row, "answer", page="model", answers={**base, "stt_provider": "magic"})
    with pytest.raises(OnboardingError, match="TTS"):
        apply_action(row, "answer", page="model", answers={**base, "tts_provider": "magic"})
    with pytest.raises(OnboardingError, match="embedding"):
        apply_action(row, "answer", page="model", answers={**base, "vectordb_provider": "magic"})
    with pytest.raises(OnboardingError, match="loopback"):
        apply_action(
            row,
            "answer",
            page="model",
            answers={**base, "vectordb_provider": "local-http", "vectordb_url": "https://embeddings.example.com/v1/embeddings"},
        )


def test_remote_host_requires_url_and_persists_url_and_did():
    row = _setup_row("host")
    with pytest.raises(OnboardingError, match="remote host URL"):
        apply_action(row, "answer", page="host", answers={"host_place": "remote"})
    with pytest.raises(OnboardingError, match="remote host URL"):
        apply_action(row, "answer", page="host", answers={"host_place": "remote", "host_url": "not-a-url"})
    with pytest.raises(OnboardingError, match="remote host URL"):
        apply_action(row, "answer", page="host", answers={"host_place": "remote", "host_url": "https://user:token@remote.example"})
    saved = apply_action(
        row,
        "answer",
        page="host",
        answers={
            "host_place": "remote",
            "host_url": "https://remote.example:8787/",
            "host_did": "did:key:z6Mkroute",
        },
    )
    assert saved["setup"]["host_place"] == "remote"
    assert saved["setup"]["host_url"] == "https://remote.example:8787"
    assert saved["setup"]["host_did"] == "did:key:z6Mkroute"
    skipped = apply_action(row, "skip", page="host")
    assert skipped["setup"]["host_place"] == ""
    assert skipped["setup"]["host_url"] == ""


def test_secret_reference_substitution_is_explicit_and_fails_loud():
    assert substitute_secret_refs("curl -H 'Bearer {{secret:API_TOKEN}}'", lambda name: "secret-value-123" if name == "API_TOKEN" else None) == "curl -H 'Bearer secret-value-123'"
    with pytest.raises(SecretReferenceError):
        substitute_secret_refs("{{secret:MISSING}}", lambda _name: None)
    with pytest.raises(SecretReferenceError):
        substitute_secret_refs("{{secret:BAD NAME}}", lambda _name: "x")


def test_redact_known_secrets_by_name_preserves_identity_not_values():
    text = "first alpha-secret-123 then beta-secret-456 and alpha-secret-123"
    redacted, names = redact_known_secrets_by_name(text, {"ALPHA": "alpha-secret-123", "BETA": "beta-secret-456", "TINY": "short"})
    assert redacted == "first [secret:ALPHA] then [secret:BETA] and [secret:ALPHA]"
    assert names == ["ALPHA", "BETA"]
    assert "alpha-secret" not in redacted
    assert "beta-secret" not in redacted


def test_detect_unsaved_secrets_returns_safe_save_flow_shape():
    out = detect_unsaved_secrets("use key sk-abcdefghijklmnopqrstuvwxyz123456 please")
    assert out["found"] is True
    assert out["count"] == 1
    assert out["suggested_names"] == ["SECRET_1"]
    assert "sk-abcdefghijklmnopqrstuvwxyz123456" not in str(out)
    assert "[redacted]" in str(out["redacted_preview"])
    empty = detect_unsaved_secrets("ordinary prompt text")
    assert empty == {"found": False, "count": 0, "suggested_names": [], "redacted_preview": "ordinary prompt text"}


def test_lifecycle_bus_ordering_wildcards_unsubscribe_and_ring():
    bus = LifecycleBus(buffer_size=3)
    calls: list[tuple[str, str]] = []
    bus.subscribe("turn.start", lambda event, payload: calls.append(("exact", event)))
    bus.subscribe("turn.*", lambda event, payload: calls.append(("family", event)))
    bus.subscribe("*", lambda event, payload: calls.append(("all", event)))
    assert bus.emit("turn.start", {"session": "s1"}) == 3
    assert calls == [("exact", "turn.start"), ("family", "turn.start"), ("all", "turn.start")]
    sub = bus.subscribe("turn.start", lambda event, payload: calls.append(("late", event)))
    assert bus.emit("turn.start") == 4
    assert calls[3:] == [("exact", "turn.start"), ("late", "turn.start"), ("family", "turn.start"), ("all", "turn.start")]
    assert sub.unsubscribe() is True
    assert sub.unsubscribe() is False
    assert bus.emit("turn.start") == 3
    bus.emit("turn.end")
    bus.emit("session.open")
    bus.emit("session.close")
    rows = bus.recent()
    assert [row["event"] for row in rows] == ["turn.end", "session.open", "session.close"]
    assert rows[0]["payload"]["event"] == "turn.end"
    assert [row["event"] for row in bus.recent(event="session.close")] == ["session.close"]


def test_lifecycle_bus_error_isolation_and_strict_mode(caplog):
    bus = LifecycleBus()
    seen: list[str] = []

    def bad(_event, _payload):
        raise RuntimeError("subscriber exploded")

    def good(_event, payload):
        seen.append(payload["marker"])

    bus.subscribe("turn.error", bad)
    bus.subscribe("turn.error", good)
    with caplog.at_level("ERROR", logger="klanker.lifecycle"):
        assert bus.emit("turn.error", marker="kept-going") == 2
    assert seen == ["kept-going"]
    assert "subscriber exploded" in caplog.text

    strict = LifecycleBus(strict=True)
    strict.subscribe("turn.error", bad)
    strict.subscribe("turn.error", good)
    with pytest.raises(RuntimeError, match="subscriber exploded"):
        strict.emit("turn.error", marker="strict")
    with pytest.raises(ValueError, match="unknown lifecycle event"):
        bus.emit("turn.unknown")
    with pytest.raises(ValueError, match="unknown lifecycle event"):
        bus.subscribe("turn.unknown", good)


def test_abi_voice_pack_is_provider_aware_and_secret_wire_verbs_are_safe():
    from klanker import abi_packs

    packs = {pack["name"]: pack for pack in abi_packs.PACKS}
    voice = {row["verb"]: row for row in packs["voice"]["verbs"]}
    assert voice["voice.transcribe"]["probe"] is abi_packs._probe_stt
    assert voice["voice.synthesize"]["probe"] is abi_packs._probe_tts
    secret = {row["verb"]: row for row in packs["secret"]["verbs"]}
    assert secret["secret.redact"]["binding"] is abi_packs._b_secret_redact
    assert secret["secret.detect"]["binding"] is abi_packs._b_secret_detect
    assert secret["secret.substitute"]["declared"] == "forbidden"
    assert "never cross abi/v1" in secret["secret.substitute"]["reason"]


def test_voice_bindings_refuse_missing_chosen_provider_loudly(tmp_path, monkeypatch):
    from agents_voice.config import VoiceConfig
    from klanker import abi_packs
    from klanker.kernel.errors import VerbError

    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    (tmp_path / "note.wav").write_bytes(b"RIFFfake")
    ws = types.SimpleNamespace(dir=str(tmp_path), id="default", config=str(tmp_path / "config.json"))
    kernel = types.SimpleNamespace(_workspace=lambda _workspace_id: ws)
    monkeypatch.setenv("KLANKER_STT_PROVIDER", "openai")
    import agents_ears  # noqa: F401
    monkeypatch.setattr(sys.modules["agents_ears.transcribe"], "_secret", lambda _name: "")
    with pytest.raises(VerbError, match="OPENAI_API_KEY") as stt_error:
        abi_packs._b_voice_transcribe(kernel, {"path": "note.wav"}, {}, {"workspace_id": "default"})
    assert stt_error.value.code == "provider_unavailable"

    monkeypatch.setenv("KLANKER_TTS_PROVIDER", "azure")
    monkeypatch.setattr(VoiceConfig, "get_key", lambda _self, _provider=None: "")
    with pytest.raises(VerbError, match="azure") as tts_error:
        abi_packs._b_voice_synthesize(kernel, {"text": "hello"}, {}, {"workspace_id": "default"})
    assert tts_error.value.code == "provider_unavailable"


def test_the_setup_choice_reaches_every_voice_caller(tmp_path, monkeypatch):
    from agents_ears.config import load_config as ears
    from agents_voice.config import load_config as voice
    from klanker import speech

    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    for name in ("VOICE_PROVIDER", "VOICE_MODEL", "VOICE_NAME", "AZURE_VOICE", "VOICE_BASE_URL"):
        monkeypatch.delenv(name, raising=False)
    speech.save_choice("openai", "local")
    speech.save_choice("", "")
    assert ears().transcribe_provider == "openai"
    assert (voice().provider, voice().base_url) == ("custom", "http://127.0.0.1:8880/v1")


def test_secret_redact_binding_returns_names_without_values(tmp_path, monkeypatch):
    from klanker import abi_packs
    import agents_workspace

    ws = types.SimpleNamespace(dir=str(tmp_path), id="default", config=str(tmp_path / "config.json"))
    kernel = types.SimpleNamespace(host=object(), _workspace=lambda _workspace_id: ws)
    monkeypatch.setattr(agents_workspace, "list_secret_names", lambda **_kw: ["API_TOKEN"])
    monkeypatch.setattr(agents_workspace, "resolve_secret", lambda name, **_kw: "token-value-123" if name == "API_TOKEN" else "")
    out = abi_packs._b_secret_redact(kernel, {"text": "call with token-value-123"}, {}, {"workspace_id": "default"})
    assert out == {"redacted_text": "call with [secret:API_TOKEN]", "names": ["API_TOKEN"], "count": 1}
    assert "token-value-123" not in repr(out)
    found = abi_packs._b_secret_detect(kernel, {"text": "key sk-abcdefghijklmnopqrstuvwxyz123456"}, {}, {"workspace_id": "default"})
    assert found["found"] is True
    assert "sk-abcdefghijklmnopqrstuvwxyz123456" not in repr(found)


def test_setup_items_vectordb_reports_hybrid_lane_and_dense_choice(tmp_path, monkeypatch):
    import os
    import types as _types

    from agents_workspace import Host
    from klanker import onboarding

    root = tmp_path / "host"
    root.mkdir()
    monkeypatch.setenv("AGENTS_HOST_DIR", str(root))
    host = Host.from_env()
    ws = host.create("default")
    import json

    host.mcp_json.write_text(json.dumps({"servers": {"docs": {}, "browser": {}}}), encoding="utf-8")
    skill = Path(ws.skills) / "research"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("# Research", encoding="utf-8")
    monkeypatch.setattr(onboarding, "_relay_cfg", lambda: _types.SimpleNamespace(groq_api_key=""))
    monkeypatch.setattr(onboarding, "_provider_rows", lambda: [])
    record = {
        "setup_answered": ["model"],
        "setup": {
            "vectordb_provider": "local-http",
            "vectordb_url": "http://127.0.0.1:11434/v1/embeddings",
            "vectordb_model": "nomic-embed-text",
        },
    }
    rows = {row["id"]: row for group in onboarding.setup_items(workspace="default", record=record)["groups"] for row in group["rows"]}
    assert rows["vectordb"]["configured"] is True
    assert "FTS5 + TF-IDF hybrid ready" in rows["vectordb"]["detail"]
    assert "dense local-http nomic-embed-text" in rows["vectordb"]["detail"]
    assert "http://127.0.0.1:11434/v1/embeddings" in rows["vectordb"]["detail"]
    assert rows["mcp"]["configured"] is True
    assert "2 MCP servers (browser, docs)" in rows["mcp"]["detail"]
    assert "research" in rows["mcp"]["detail"]


def test_legacy_remote_setup_without_url_still_loads_but_new_remote_answers_require_one():
    from klanker.onboarding import _setup

    loaded = _setup({"provider": "echo", "provider_model": "", "host_place": "remote"})
    assert loaded["host_place"] == "remote"
    assert loaded["host_url"] == ""
    row = _setup_row("host")
    with pytest.raises(OnboardingError, match="Type the remote host URL"):
        apply_action(row, "answer", page="host", answers={"host_place": "remote"})


def test_apply_setup_env_bridges_vector_defaults_and_explicit_env_wins(monkeypatch):
    from klanker.onboarding import apply_setup_env

    for key in ("AGENTS_MEMORY_EMBED_PROVIDER", "AGENTS_MEMORY_EMBED_URL", "AGENTS_MEMORY_EMBED_MODEL", "KLANKER_STT_PROVIDER"):
        monkeypatch.setenv(key, "")
    monkeypatch.setenv("AGENTS_MEMORY_EMBED_MODEL", "explicit-model")
    applied = apply_setup_env(
        {
            "setup": {
                "stt_provider": "openai",
                "vectordb_provider": "local-http",
                "vectordb_url": "http://127.0.0.1:11434/v1/embeddings",
                "vectordb_model": "nomic-embed-text",
            }
        }
    )
    import os

    assert applied["AGENTS_MEMORY_EMBED_PROVIDER"] == "local-http"
    assert os.environ["AGENTS_MEMORY_EMBED_URL"] == "http://127.0.0.1:11434/v1/embeddings"
    assert os.environ["AGENTS_MEMORY_EMBED_MODEL"] == "explicit-model"
    assert os.environ["KLANKER_STT_PROVIDER"] == "openai"


def test_apply_setup_env_can_update_values_it_previously_applied(monkeypatch):
    import os

    from klanker.onboarding import _APPLIED_SETUP_ENV, apply_setup_env

    monkeypatch.setenv("KLANKER_STT_PROVIDER", "")
    _APPLIED_SETUP_ENV.pop("KLANKER_STT_PROVIDER", None)
    apply_setup_env({"setup": {"stt_provider": "groq"}})
    assert os.environ["KLANKER_STT_PROVIDER"] == "groq"
    apply_setup_env({"setup": {"stt_provider": "openai"}})
    assert os.environ["KLANKER_STT_PROVIDER"] == "openai"
    monkeypatch.setenv("KLANKER_STT_PROVIDER", "operator-override")
    apply_setup_env({"setup": {"stt_provider": "groq"}})
    assert os.environ["KLANKER_STT_PROVIDER"] == "operator-override"
    _APPLIED_SETUP_ENV.pop("KLANKER_STT_PROVIDER", None)

    monkeypatch.setenv("KLANKER_TTS_PROVIDER", "")
    _APPLIED_SETUP_ENV.pop("KLANKER_TTS_PROVIDER", None)
    apply_setup_env({"setup": {"tts_provider": "azure"}})
    assert os.environ["KLANKER_TTS_PROVIDER"] == "azure"
    apply_setup_env({"setup": {"tts_provider": ""}})
    assert "KLANKER_TTS_PROVIDER" not in os.environ
    _APPLIED_SETUP_ENV.pop("KLANKER_TTS_PROVIDER", None)


def test_mcp_probe_enumerates_host_workspace_and_overlay_layers(tmp_path, monkeypatch):
    import json

    from agents_workspace import Host
    from klanker import onboarding

    root = tmp_path / "host"
    root.mkdir()
    monkeypatch.setenv("AGENTS_HOST_DIR", str(root))
    host = Host.from_env()
    ws = host.create("default")
    host.mcp_json.write_text(json.dumps({"servers": {"docs": {}, "shared": {}}}), encoding="utf-8")
    host.mcp_dir.mkdir(parents=True, exist_ok=True)
    (host.mcp_dir / "ws-default.json").write_text(json.dumps({"mcpServers": {"workspace-host": {}}}), encoding="utf-8")
    ws.mcp_json.write_text(json.dumps({"servers": {"overlay": {}, "shared": {}}}), encoding="utf-8")
    user = host.ensure_owner_user()
    user_skill = Path(user.skills) / "writing"
    user_skill.mkdir(parents=True)
    (user_skill / "SKILL.md").write_text("# Writing", encoding="utf-8")

    ok, detail = onboarding._mcp_probe(host, "default")
    assert ok is True
    assert "4 MCP servers (docs, overlay, shared" in detail
    assert "workspace-host" in detail
    assert "1 skill (writing)" in detail


def test_local_tts_probe_checks_models_endpoint_and_refuses_unreachable(tmp_path, monkeypatch):
    import urllib.error

    from klanker import onboarding

    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setenv("KLANKER_TTS_BASE_URL", "http://127.0.0.1:8899")
    calls: list[str] = []

    class Resp:
        status = 200

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return None

    def good(req, timeout=0):
        calls.append(req.full_url)
        return Resp()

    monkeypatch.setattr(onboarding.urllib.request, "urlopen", good)
    ok, detail = onboarding._tts_probe({"setup": {"tts_provider": "local"}})
    assert ok is True
    assert calls == ["http://127.0.0.1:8899/v1/models"]

    def bad(req, timeout=0):
        raise urllib.error.URLError("connection refused")

    monkeypatch.setattr(onboarding.urllib.request, "urlopen", bad)
    ok, detail = onboarding._tts_probe({"setup": {"tts_provider": "local"}})
    assert ok is False
    assert "endpoint unreachable" in detail

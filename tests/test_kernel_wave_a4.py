"""Unit coverage for wave A4 domain verb packs (abi/v1 §6).

The pack-verbs transcript pins the wire contract on all three backends;
these tests pin the durable semantics behind it: per-verb ok/missing/
forbidden availability, ambient-workspace binding for the agents-memory
typed store, control-plane grant gating, and real-provider roundtrips
(memory files + vault names + ambient store) over tmp workspaces.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest
from agents_workspace import Host

from klanker.kernel import Kernel

OPERATOR = {"id": "operator", "class": "operator-ui", "grants": ["*"]}
PLUGIN = {"id": "plugin:x", "class": "plugin-t1", "grants": []}
WS = "ws-a4"
WS_OTHER = "ws-a4-other"

# Every pack verb with a real suite binding; kept in lockstep with
# abi_packs.PACKS and the reference PACK_CAPABILITY_PROVIDERS.
BOUND_VERBS = {
    "session.list",
    "session.get",
    "session.fork",
    "session.switch",
    "session.notifications",
    "memory.list",
    "memory.read",
    "memory.write",
    "memory.delete",
    "memory.recall.get",
    "memory.recall.set",
    "memory.query",
    "memory.add",
    "skills.list",
    "skills.get",
    "skills.write",
    "skills.delete",
    "skills.enable",
    "skills.disable",
    "mcp.list",
    "mcp.describe",
    "mcp.call",
    "mcp.agents",
    "mcp.peers",
    "mcp.mail",
    "usage.stats",
    "usage.sessions",
    "keyring.list",
    "secret.set",
    "secret.delete",
    "files.list",
    "files.read",
    "files.grep",
    "files.git",
    "docs.artifacts",
    "onboarding.get",
    "onboarding.apply",
    "onboarding.providers",
    "voice.status",
    # ears pack (agents-ears — config/engine-gated like voice transports;
    # resolves ok once the suite seam + models_dir exist)
    "ears.status",
    "meeting.status",
    "meeting.watch",
    "meeting.events",
    "meeting.archive",
    "ears.capture",
    # wave A5
    "secret.mediate",
    "secret.mediate.revoke",
    "workshop.snapshot",
    "workshop.hosts",
    "workshop.map.get",
    "workshop.map.set",
    "workshop.map.remove",
}


@pytest.fixture()
def host(tmp_path, monkeypatch):
    host_dir = tmp_path / "host"
    host_dir.mkdir()
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host_dir))
    for var in ("AGENTS_WORKSPACE", "AGENTS_WORKSPACE_ROOT", "AGENTS_MEMORY_DIR", "AGENTS_MEMORY_PATH"):
        monkeypatch.delenv(var, raising=False)
    h = Host.from_env()
    h.create(WS, label="a4 test")
    h.create(WS_OTHER, label="a4 other")
    return h


@pytest.fixture()
def kernel(host):
    return Kernel(
        host=host,
        relay_config=None,
        include_harness_catalog=False,
        register_core_capabilities=False,
    )


def _invoke(kernel, verb, params, caller=OPERATOR, workspace_id=WS):
    envelope = {
        "schema": "abi/v1",
        "verb": verb,
        "scope": {"workspace_id": workspace_id},
        "params": params,
        "caller": caller,
    }
    return kernel.invoke(envelope, transport="inproc")


def _resolve(kernel, capability_id, caller=OPERATOR, workspace_id=WS):
    return _invoke(kernel, "capability.resolve", {"capability_id": capability_id}, caller, workspace_id)


def _cap_invoke(kernel, capability_id, params=None, caller=OPERATOR, workspace_id=WS):
    return _invoke(kernel, "capability.invoke", {"capability_id": capability_id, "params": params or {}}, caller, workspace_id)


def _ok(resp):
    assert resp["ok"] is True, resp
    return resp["result"]


def _err(resp):
    assert resp["ok"] is False, resp
    return resp["error"]


def _pack(kernel, name):
    for pack in kernel.verb_packs:
        if pack["name"] == name:
            return pack
    raise AssertionError(f"pack {name!r} not catalogued")


def _verb_row(kernel, pack_name, verb):
    for row in _pack(kernel, pack_name)["verbs"]:
        if row["verb"] == verb:
            return row
    raise AssertionError(f"{verb} not in pack {pack_name}")


# ---------------------------------------------------------------------------
# resolution + describe honesty


def test_all_bound_pack_verbs_resolve_ok(kernel):
    for verb in sorted(BOUND_VERBS):
        result = _ok(_resolve(kernel, verb))
        assert result["status"] == "ok", verb
        assert result["provider"]["provider_id"] == f"core.{verb}", verb
        assert result["provider"]["origin"] == "core"


def test_pack_verbs_are_not_kernel_verbs(kernel):
    from klanker.kernel.dispatcher import KERNEL_VERBS

    for verb in BOUND_VERBS | {"voice.duplex", "secret.get", "voice.transcribe", "voice.synthesize", "speaker.diarize"}:
        assert verb not in KERNEL_VERBS
        assert "result" in _invoke(kernel, "capability.list", {})
    err = _err(_invoke(kernel, "memory.list", {}))
    assert err["code"] in ("unknown_verb", "invalid_request")


def test_voice_speak_missing_without_sherpa(kernel):
    # local TTS lane: sherpa+pack gated -> honestly missing on bare hosts.
    row = _verb_row(kernel, "voice", "voice.speak")
    assert row["availability"] == "missing"
    assert _ok(_resolve(kernel, "voice.speak"))["status"] == "missing"
    err = _err(_cap_invoke(kernel, "voice.speak", {"text": "hi"}))
    assert err["code"] == "missing_capability"


def test_ears_wake_missing_without_keywords(kernel):
    # engine+models+keywords gated -> honestly missing on bare test hosts.
    row = _verb_row(kernel, "ears", "ears.wake")
    assert row["availability"] == "missing"
    assert _ok(_resolve(kernel, "ears.wake"))["status"] == "missing"
    err = _err(_cap_invoke(kernel, "ears.wake", {"action": "start"}))
    assert err["code"] == "missing_capability"


def test_voice_duplex_declared_missing(kernel):
    row = _verb_row(kernel, "voice", "voice.duplex")
    assert row["availability"] == "missing"
    assert "SSE" in row["reason"] or "duplex" in row["reason"]
    assert _ok(_resolve(kernel, "voice.duplex"))["status"] == "missing"
    err = _err(_cap_invoke(kernel, "voice.duplex"))
    assert err["code"] == "missing_capability"


def test_speaker_diarize_missing_without_models(kernel):
    # engine+vad+speaker packs gated -> honestly missing on bare test hosts.
    row = _verb_row(kernel, "ears", "speaker.diarize")
    assert row["availability"] == "missing"
    assert row["reason"]
    assert _ok(_resolve(kernel, "speaker.diarize"))["status"] == "missing"
    err = _err(_cap_invoke(kernel, "speaker.diarize", {"wav": "captures/x.wav"}))
    assert err["code"] == "missing_capability"


def test_secret_get_declared_forbidden(kernel):
    row = _verb_row(kernel, "secret", "secret.get")
    assert row["availability"] == "forbidden"
    assert "read-back" in row["reason"]
    # The catalogued row is forbidden; on the wire there is simply no
    # provider — resolution answers missing, never a phantom grant gate.
    assert _ok(_resolve(kernel, "secret.get"))["status"] == "missing"
    err = _err(_cap_invoke(kernel, "secret.get", {"key": "X"}))
    assert err["code"] == "missing_capability"


def test_voice_transports_missing_without_groq_key(kernel):
    # relay_config=None -> no groq_api_key -> batch STT/TTS honestly absent.
    for verb in ("voice.transcribe", "voice.synthesize"):
        row = _verb_row(kernel, "voice", verb)
        assert row["availability"] == "missing", verb
        assert "GROQ_API_KEY" in row["reason"]
        assert _ok(_resolve(kernel, verb))["status"] == "missing"
        err = _err(_cap_invoke(kernel, verb, {"text": "hi", "path": "a.wav"}))
        assert err["code"] == "missing_capability", verb


def test_describe_verb_packs_catalog(kernel):
    result = _ok(_invoke(kernel, "system.describe", {}))
    packs = result["verb_packs"]
    names = {pack["name"] for pack in packs}
    # 14 mediated packs (workshop landed in A5, board in P5, ears is the
    # agents-ears input pack) + host/workspace declared-only.
    assert names == {
        "session", "memory", "skills", "mcp", "usage", "keyring", "secret",
        "files", "docs", "onboarding", "voice", "ears", "host", "workshop",
        "workspace", "board",
    }
    mediated = {p["name"]: p for p in packs if "verbs" in p}
    for name, pack in mediated.items():
        for row in pack["verbs"]:
            assert row["availability"] in ("ok", "missing", "forbidden"), (name, row)
            if row["availability"] != "ok":
                assert row["reason"], row
    declared = {p["name"]: p for p in packs if "mediation" in p}
    assert declared["host"]["mediation"] == "reverse-rpc"
    assert set(declared) == {"host", "workspace"}


# ---------------------------------------------------------------------------
# grant gating


def test_plugin_caller_never_resolves_pack_verbs(kernel):
    result = _ok(_resolve(kernel, "memory.list", caller=PLUGIN))
    assert result["status"] == "forbidden"
    err = _err(_cap_invoke(kernel, "secret.set", {"key": "K", "value": "v"}, caller=PLUGIN))
    assert err["code"] == "forbidden"


# ---------------------------------------------------------------------------
# real-provider roundtrips (tmp host/workspace, real suite seams)


def test_memory_file_roundtrip(kernel):
    out = _ok(_cap_invoke(kernel, "memory.write", {"path": "notes/a4.md", "content": "wave a4 note"}))
    assert out["output"]["bytes"] > 0
    read = _ok(_cap_invoke(kernel, "memory.read", {"path": "notes/a4.md"}))
    assert read["output"]["content"] == "wave a4 note"
    listed = _ok(_cap_invoke(kernel, "memory.list", {"q": "a4"}))
    assert any(f["path"] == "notes/a4.md" or f.get("name") == "a4" for f in listed["output"]["files"])
    _ok(_cap_invoke(kernel, "memory.delete", {"path": "notes/a4.md"}))
    err = _err(_cap_invoke(kernel, "memory.read", {"path": "notes/a4.md"}))
    assert err["code"] == "not_found"


def test_memory_write_confined(kernel):
    err = _err(_cap_invoke(kernel, "memory.write", {"path": "../escape.md", "content": "x"}))
    assert err["code"] in ("forbidden", "invalid_request")


def test_memory_recall_roundtrip(kernel):
    got = _ok(_cap_invoke(kernel, "memory.recall.get", {}))
    assert got["output"]["recall"]["enabled"] is False
    _ok(_cap_invoke(kernel, "memory.recall.set", {"enabled": True}))
    got = _ok(_cap_invoke(kernel, "memory.recall.get", {}))
    assert got["output"]["recall"]["enabled"] is True


def test_memory_query_ambient_binding(host, kernel, monkeypatch):
    # Scope that is not the ambient workspace -> missing_capability, loudly.
    monkeypatch.setenv("AGENTS_WORKSPACE", WS)
    err = _err(_cap_invoke(kernel, "memory.query", {"query": "anything"}, workspace_id=WS_OTHER))
    assert err["code"] == "missing_capability"

    # Ambient-bound invoke exercises the real agents_memory store (writes
    # land in the tmp workspace memory dir, never the real user store).
    added = _ok(_cap_invoke(kernel, "memory.add", {"fact": "a4 smoke fact", "kind": "fact", "name": "a4-smoke"}))
    assert added["output"]["memory_id"]
    hits = _ok(_cap_invoke(kernel, "memory.query", {"query": "a4 smoke fact"}))
    assert isinstance(hits["output"]["hits"], list)


def test_secret_set_list_delete_roundtrip(kernel):
    out = _ok(_cap_invoke(kernel, "secret.set", {"key": "A4_TEST_KEY", "value": "s3cret"}))
    assert out["output"] == {"key": "A4_TEST_KEY", "scope": "host", "stored": True}
    listed = _ok(_cap_invoke(kernel, "keyring.list", {}))
    names = listed["output"]["names"]
    flat = names if isinstance(names, list) else names.get("all") or names.get("host") or []
    assert "A4_TEST_KEY" in flat
    deleted = _ok(_cap_invoke(kernel, "secret.delete", {"key": "A4_TEST_KEY"}))
    assert deleted["output"]["deleted"] is True
    # The value never crosses the wire in any of these payloads.
    import json

    assert "s3cret" not in json.dumps(listed["output"])


def test_session_list_empty(kernel):
    out = _ok(_cap_invoke(kernel, "session.list", {}))
    assert out["output"] == {"sessions": []}


def test_session_get_unknown(kernel):
    err = _err(_cap_invoke(kernel, "session.get", {"session_id": "nope"}))
    assert err["code"] == "not_found"


def test_usage_sessions_empty(kernel):
    out = _ok(_cap_invoke(kernel, "usage.sessions", {"days": 7}))
    assert out["output"]["sessions"] == []


def test_voice_status(kernel):
    out = _ok(_cap_invoke(kernel, "voice.status", {}))
    body = out["output"]
    assert body["duplex"] is False
    assert body["stt"] is False  # no groq key on relay_config=None


def test_docs_artifacts_empty(kernel):
    out = _ok(_cap_invoke(kernel, "docs.artifacts", {}))
    assert out["output"]["artifacts"] == []


def test_onboarding_get(kernel):
    out = _ok(_cap_invoke(kernel, "onboarding.get", {"user": "local"}))
    assert isinstance(out["output"], dict)


def test_meeting_archive_lands_note_and_artifacts(kernel, host):
    ws = host.workspace(WS)
    wav = Path(ws.dir) / "captures" / "capture-test.wav"
    wav.parent.mkdir(parents=True, exist_ok=True)
    wav.write_bytes(b"RIFF$\x00\x00\x00WAVEfmt " + b"\x00" * 32)
    out = _ok(
        _cap_invoke(
            kernel,
            "meeting.archive",
            {"wav": "captures/capture-test.wav", "transcript": "SPEAKER: hello meeting", "process": "zoom.exe", "duration_s": 4.2},
        )
    )["output"]
    assert out["note"].startswith("meetings/")
    note = Path(ws.dir) / out["note"]
    assert note.is_file()
    body = note.read_text(encoding="utf-8")
    assert "SPEAKER" in body and "hello meeting" in body and "zoom.exe" in body
    assert len(out["artifacts"]) == 2
    index = json.loads((Path(ws.dir) / "artifacts" / "index.json").read_text(encoding="utf-8"))
    assert set(index.get("artifacts", {})) == {a["id"] for a in out["artifacts"]}


def test_meeting_archive_missing_wav(kernel):
    err = _err(_cap_invoke(kernel, "meeting.archive", {"wav": "captures/nope.wav"}))
    assert err["code"] == "not_found"

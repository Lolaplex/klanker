"""MAIN-1 downstream: /v1/main-client + /v1/specialists contract."""
import json

import pytest
from agents_workspace import Host
from agents_workspace import userplane as up

from klanker import mgmt


@pytest.fixture
def ws(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    row = host.create("w1")
    host.ensure_owner_user()
    return row


@pytest.fixture
def authed(monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)


class H:
    def __init__(self, path, *, body=None, ctx=None):
        self.path = path
        self.relay_secret = "sec"
        self._body = body if body is not None else {}
        self._ctx = ctx or {"kind": "admin"}
        self.error = None
        self.json_body = None

    def _auth_ctx(self):
        return self._ctx

    def _read_json(self):
        return self._body

    def _write_json(self, payload, status):
        self.json_body = (status, payload)

    def send_error(self, code, msg=""):
        self.error = (code, msg)


def call(h, method):
    assert mgmt._dispatch(h, method) is True
    return h


def test_main_client_auth_fail_closed(ws, monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: False)
    h = call(H("/v1/main-client"), "GET")
    assert h.error[0] == 401

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)
    device = {"kind": "device", "role": "host", "device_id": "d1"}
    h = call(H("/v1/main-client", ctx=device), "GET")
    assert h.error[0] == 403


def test_main_client_get_seeded_from_default_persona(ws, authed):
    host = Host.from_env()
    user = host.ensure_owner_user()
    seed = up.default_persona_manifest(ws)
    h = call(H("/v1/main-client"), "GET")
    assert h.error is None
    status, payload = h.json_body
    assert status == 200
    mc = payload["main_client"]
    assert mc["id"] == "main_client"
    assert mc["name"]
    assert mc["created_at"]
    if seed.get("name"):
        assert mc["name"] == seed["name"]
    # exactly one: second read returns the same row, never a duplicate
    h2 = call(H("/v1/main-client"), "GET")
    assert h2.json_body[1]["main_client"]["created_at"] == mc["created_at"]
    assert (user.main_client_file).is_file()


def test_main_client_patch_mutable_and_immutable(ws, authed):
    h = call(H("/v1/main-client", body={
        "name": "Jarvis", "avatar": "fox", "default_model": "gpt-x",
        "system_prompt": "be terse",
    }), "PATCH")
    assert h.error is None
    mc = h.json_body[1]["main_client"]
    assert mc["name"] == "Jarvis"
    assert mc["avatar"] == "fox"
    assert mc["default_model"] == "gpt-x"
    assert mc["system_prompt"] == "be terse"

    h = call(H("/v1/main-client", body={"id": "other"}), "PATCH")
    assert h.error[0] == 400
    h = call(H("/v1/main-client", body={"created_at": "x"}), "PATCH")
    assert h.error[0] == 400
    h = call(H("/v1/main-client", body={"unknown_field": 1}), "PATCH")
    assert h.error[0] == 400
    h = call(H("/v1/main-client", body={"name": "  "}), "PATCH")
    assert h.error[0] == 400

    # no client identity claim influences resolution: body user keys are unknown
    h = call(H("/v1/main-client", body={"user": "mallory"}), "PATCH")
    assert h.error[0] == 400


def test_specialists_roster_excludes_unmarked(ws, authed, tmp_path):
    root = ws.personas
    for pid, role in (("buchhaltung", "specialist"), ("qa", "specialist"), ("legacy", "")):
        pdir = root / pid
        pdir.mkdir(parents=True, exist_ok=True)
        row = {"id": pid, "name": pid.title()}
        if role:
            row["role"] = role
        (pdir / "persona.json").write_text(json.dumps(row), encoding="utf-8")
    h = call(H("/v1/specialists"), "GET")
    assert h.error is None
    rows = h.json_body[1]["specialists"]
    ids = {r["id"] for r in rows}
    assert "buchhaltung" in ids
    assert "qa" in ids
    assert "legacy" not in ids
    for r in rows:
        assert r["role"] == "specialist"
        assert r["status"] in ("idle", "paused", "running")
        assert r["workspace"] == "w1"


def test_main_client_no_owner_is_loud_never_minted(tmp_path, monkeypatch, authed):
    """A fresh pre-convergence host has no owner plane: the read is a loud
    503 and must never mint one as a side effect (user-convergence guard)."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    host.create("w1")
    h = call(H("/v1/main-client"), "GET")
    assert h.error[0] == 503
    assert not str(host.owner_user_id(create=False) or ""), "read minted an owner plane"


def test_specialists_auth_fail_closed(ws, monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: False)
    h = call(H("/v1/specialists"), "GET")
    assert h.error[0] == 401


def test_boot_migration_seeds_main_client_and_marks_legacy(ws):
    """MAIN-1 boot/migration: default persona seeds the main client; every
    other preserved persona is marked specialist, never deleted."""
    host = Host.from_env()
    # legacy persona manifest without any role marker
    legacy = ws.personas / "legacy"
    legacy.mkdir(parents=True, exist_ok=True)
    (legacy / "persona.json").write_text(
        json.dumps({"id": "legacy", "name": "Legacy", "prompt": "keep me"}), encoding="utf-8")

    out = up.migrate_main_client_plane(host)
    assert out["main_client"] is not None
    assert out["main_client"]["id"] == "main_client"
    # idempotent: second run neither recreates nor duplicates
    out2 = up.migrate_main_client_plane(host)
    assert out2["created"] is False
    assert out2["main_client"]["created_at"] == out["main_client"]["created_at"]

    row = json.loads((legacy / "persona.json").read_text(encoding="utf-8"))
    assert row["role"] == "specialist"
    assert row["prompt"] == "keep me"  # preserved, never rewritten away
    assert row["name"] == "Legacy"

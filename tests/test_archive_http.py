"""Archive listing routes through the klanker management graft."""
import pytest
from agents_workspace import Host

from klanker import mgmt


@pytest.fixture
def authed(monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)


class H:
    def __init__(self, path, *, ctx=None):
        self.path = path
        self.relay_secret = "sec"
        self._ctx = ctx or {"kind": "admin"}
        self.error = None
        self.json_body = None
        self.status = None

    def _auth_ctx(self):
        return self._ctx

    def _write_json(self, payload, status):
        self.json_body = payload
        self.status = status

    def send_error(self, code, msg=""):
        self.error = (code, msg)


def call(path, method="GET"):
    h = H(path)
    assert mgmt._dispatch(h, method) is True
    return h


def test_archived_workspaces_empty_on_uninitialized_host(tmp_path, monkeypatch, authed):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    h = call("/v1/workspaces/archived")
    assert h.error is None
    assert h.status == 200
    assert h.json_body == {"ok": True, "workspaces": []}


def test_archived_personas_default_alias_and_missing_store(tmp_path, monkeypatch, authed):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    home = host.create("")
    assert home.id.startswith("ws_")
    assert not (home.dir / "store.db").exists()

    h = call("/v1/workspaces/default/personas/archived")
    assert h.error is None
    assert h.status == 200
    assert h.json_body == {"ok": True, "personas": []}


def test_archived_workspace_listing_failure_is_controlled(tmp_path, monkeypatch, authed):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))

    def broken():
        raise RuntimeError("trash scan broken")

    monkeypatch.setattr("agents_relay.workspaces.list_archived_workspaces", broken)
    h = call("/v1/workspaces/archived")
    assert h.error is None
    assert h.status == 503
    assert h.json_body["ok"] is False
    assert h.json_body["error"] == "workspace archive unavailable: trash scan broken"
    assert "trash scan broken" in h.json_body["detail"]


def test_archived_persona_listing_failure_is_controlled(tmp_path, monkeypatch, authed):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    Host.from_env().create("")

    def broken(_ws):
        raise RuntimeError("persona projection broken")

    monkeypatch.setattr("agents_relay.workspaces.list_archived_personas", broken)
    h = call("/v1/workspaces/default/personas/archived")
    assert h.error is None
    assert h.status == 503
    assert h.json_body["ok"] is False
    assert h.json_body["error"] == "persona archive unavailable: persona projection broken"
    assert "persona projection broken" in h.json_body["detail"]


def test_archive_auth_failure_fails_closed_without_crash(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))

    def broken_auth(*_a, **_k):
        raise RuntimeError("auth backend broken")

    monkeypatch.setattr("agents_relay.http_adapter._check_secret", broken_auth)
    h = call("/v1/workspaces/archived")
    assert h.status is None
    assert h.error == (401, "unauthorized")

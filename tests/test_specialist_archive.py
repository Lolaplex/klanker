"""Specialist archive/restore/delete contract for the operator HTTP surface."""
from pathlib import Path

import pytest
from agents_workspace import Host
from agents_workspace import userplane as up

from klanker import mgmt


@pytest.fixture
def host_ws(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    ws = host.create("w1")
    user = host.ensure_owner_user()
    return host, ws, user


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


def payload(h):
    assert h.error is None
    assert h.json_body is not None
    status, body = h.json_body
    assert status == 200
    return body


def test_workspace_specialist_archive_then_hard_delete(host_ws, authed):
    host, ws, _user = host_ws
    from agents_relay.workspaces import create_persona, get_persona

    create_persona(ws, "ops", {"id": "ops", "name": "Ops", "role": "specialist"})
    manifest_dir = Path(ws.personas) / "ops"

    h = call(H("/v1/specialists/ops?scope=workspace&workspace=w1"), "DELETE")
    body = payload(h)
    assert body["deleted"] == "ops"
    assert body["scope"] == "workspace"
    assert body["archived"] is True
    assert (manifest_dir / "persona.json").is_file()
    assert get_persona(ws, "ops") is None

    h = call(H("/v1/specialists/ops?scope=workspace&workspace=w1&hard=1"), "DELETE")
    body = payload(h)
    assert body["archived"] is False
    assert not manifest_dir.exists()
    assert host.workspace_exists("w1")


def test_personal_specialist_synced_archive_lifecycle(host_ws, authed):
    host, _ws, user = host_ws
    uid = str(user.id)
    specialists_dir = Path(user.specialists_dir)
    source = specialists_dir / "researcher.json"
    row = {
        "id": "researcher",
        "name": "Researcher",
        "role": "specialist",
        "prompt": "inspect carefully",
    }
    up.write_user_specialist(host, uid, "researcher", row)
    assert source.is_file()

    h = call(H("/v1/specialists/researcher?scope=personal"), "DELETE")
    body = payload(h)
    assert body["deleted"] == "researcher"
    assert body["scope"] == "personal"
    assert body["archived"] is True
    assert not source.exists()
    assert up.list_user_specialists(host, uid) == []
    assert not (specialists_dir / ".trash").exists()

    h = call(H("/v1/specialists/archived"), "GET")
    rows = payload(h)["specialists"]
    assert [item["archive_id"] for item in rows] == ["researcher"]
    assert rows[0]["id"] == "researcher"
    assert rows[0]["name"] == "Researcher"
    assert rows[0]["role"] == "specialist"
    assert rows[0]["scope"] == "personal"
    assert rows[0]["archived_at"]

    from klanker.ownership import render_user_specialist_records

    rendered = render_user_specialist_records(host, user.dir, uid)
    assert rendered["written"] == 0
    assert not source.exists()

    up.write_user_specialist(host, uid, "researcher", row)
    assert source.is_file()
    rendered = render_user_specialist_records(host, user.dir, uid)
    assert rendered["written"] == 0
    assert rendered["removed"] == 1
    assert not source.exists()

    h = call(H("/v1/specialists/archived/researcher/restore"), "POST")
    body = payload(h)
    assert body["specialist"]["id"] == "researcher"
    assert body["specialist"]["name"] == "Researcher"
    assert body["specialist"]["role"] == "specialist"
    assert body["specialist"]["system_prompt"] == "inspect carefully"
    assert source.is_file()
    assert [item["id"] for item in up.list_user_specialists(host, uid)] == ["researcher"]
    h = call(H("/v1/specialists/archived"), "GET")
    assert payload(h)["specialists"] == []

    h = call(H("/v1/specialists/researcher?scope=personal"), "DELETE")
    assert payload(h)["archived"] is True
    assert not source.exists()
    h = call(H("/v1/specialists/archived"), "GET")
    assert [item["archive_id"] for item in payload(h)["specialists"]] == ["researcher"]

    up.write_user_specialist(host, uid, "researcher", row)
    h = call(H("/v1/specialists/archived/researcher/restore"), "POST")
    assert h.error is not None
    assert h.error[0] == 409

    h = call(H("/v1/specialists/archived/researcher"), "DELETE")
    body = payload(h)
    assert body == {"ok": True, "archive_id": "researcher"}
    h = call(H("/v1/specialists/archived"), "GET")
    assert payload(h)["specialists"] == []

    from klanker.ownership import read_store_records, user_store_path

    assert read_store_records(user_store_path(host, uid), f"user_specialist:{uid}/") == []
    assert [item["id"] for item in up.list_user_specialists(host, uid)] == ["researcher"]

    h = call(H("/v1/specialists/researcher?scope=personal&hard=1"), "DELETE")
    body = payload(h)
    assert body["archived"] is False
    assert not source.exists()
    assert up.list_user_specialists(host, uid) == []
    h = call(H("/v1/specialists/archived"), "GET")
    assert payload(h)["specialists"] == []
    assert not (specialists_dir / ".trash").exists()

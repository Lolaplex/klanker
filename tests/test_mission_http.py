"""MISSION-2: /v1/missions HTTP API contract."""
import pytest
from agents_store.db import connect
from agents_store import mission_store
from agents_workspace import Host

from klanker import mgmt
from klanker.store_domains import ensure_domains


@pytest.fixture
def ws(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    return host.create("w1")


@pytest.fixture
def authed(monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)


@pytest.fixture
def conn(ws):
    c = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(c)
    yield c
    c.close()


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


def _make_mission(conn, title="alpha", **kw):
    return mission_store.create_mission(conn, title=title, workspace_id="w1", **kw)["mission_id"]


def test_missions_auth_fail_closed(ws, monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: False)
    h = call(H("/v1/missions"), "GET")
    assert h.error[0] == 401

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)
    device = {"kind": "device", "role": "ws_member", "device_id": "d1", "allowlist": ["w1"]}
    h = call(H("/v1/missions", ctx=device), "GET")
    assert h.error[0] == 403


def test_missions_list_get_filter(ws, authed, conn):
    m1 = _make_mission(conn, "alpha")
    m2 = _make_mission(conn, "beta")
    mission_store.update_mission(conn, m2, status="done")

    h = call(H("/v1/missions"), "GET")
    assert h.error is None
    rows = h.json_body[1]["missions"]
    ids = {r["mission_id"] for r in rows}
    assert {m1, m2} == ids
    assert all(r["workspace"] == "w1" for r in rows)

    h = call(H("/v1/missions?status=done"), "GET")
    ids = {r["mission_id"] for r in h.json_body[1]["missions"]}
    assert ids == {m2}

    h = call(H("/v1/missions?workspace=nope"), "GET")
    assert h.json_body[1]["missions"] == []

    h = call(H(f"/v1/missions/{m1}"), "GET")
    assert h.json_body[1]["mission"]["meta"]["title"] == "alpha"

    h = call(H("/v1/missions/nonexistent"), "GET")
    assert h.error[0] == 404


def test_missions_patch_and_locks(ws, authed, conn):
    m1 = _make_mission(conn, "alpha")
    h = call(H(f"/v1/missions/{m1}", body={"title": "renamed", "title_locked": True}), "PATCH")
    assert h.error is None
    mission = h.json_body[1]["mission"]
    assert mission["meta"]["title"] == "renamed"
    assert mission["meta"]["title_locked"] is True

    h = call(H(f"/v1/missions/{m1}", body={"evil": 1}), "PATCH")
    assert h.error[0] == 400
    h = call(H(f"/v1/missions/{m1}", body={"status": "nope"}), "PATCH")
    assert h.error[0] == 400


def test_missions_dismiss_and_removed_curation_routes(ws, authed, conn):
    m1 = _make_mission(conn, "alpha")

    h = call(H(f"/v1/missions/{m1}/dismiss", body={}), "POST")
    assert h.error is None
    dismissed = mission_store.get_mission(conn, m1)
    assert dismissed["meta"]["dismissed"] is True
    assert dismissed["meta"]["status"] == "archived"

    for action in ("merge", "split", "move-link"):
        h = call(H(f"/v1/missions/{m1}/{action}", body={}), "POST")
        assert h.error[0] == 404
    h = call(H("/v1/missions/nope/dismiss", body={}), "POST")
    assert h.error[0] == 404


def test_mission_updated_sse_on_mutation(ws, authed, conn):
    from agents_relay import events as relay_events

    relay_events.reset_bus()
    m1 = _make_mission(conn, "alpha")
    h = call(H(f"/v1/missions/{m1}", body={"title": "renamed"}), "PATCH")
    assert h.error is None
    rows = relay_events.replay_after(0, workspace="w1")
    kinds = [r["kind"] for r in rows]
    assert "mission.updated" in kinds
    evt = [r for r in rows if r["kind"] == "mission.updated"][-1]
    assert evt["payload"]["mission_id"] == m1
    relay_events.reset_bus()


def test_missions_default_alias_lists_single_home(ws, authed, conn):
    m1 = _make_mission(conn, "alpha")
    h = call(H("/v1/missions?workspace=default"), "GET")
    assert h.error is None
    rows = h.json_body[1]["missions"]
    assert [r["mission_id"] for r in rows] == [m1]
    assert rows[0]["workspace"] == "w1"


def test_missions_host_failure_is_controlled(ws, authed, monkeypatch):
    from klanker import mission_http

    def broken_host():
        raise RuntimeError("host bootstrap broken")

    monkeypatch.setattr(mission_http, "_host", broken_host)
    h = call(H("/v1/missions"), "GET")
    assert h.error is not None
    assert h.error[0] == 500
    assert "mission route failed" in h.error[1]


def test_missions_create_default_alias_uses_single_home(ws, authed):
    h = call(H("/v1/missions", body={"workspace": "default", "title": "alpha"}), "POST")
    assert h.error is None
    status, payload = h.json_body
    assert status == 201
    assert payload["mission"]["workspace"] == "w1"
    assert not (ws.host.dir / "workspaces" / "default").exists()

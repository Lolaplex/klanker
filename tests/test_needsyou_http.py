"""INBOX-1 (klanker#396): /v1/needs-you HTTP API contract."""
import pytest
from agents_store.db import connect
from agents_store import mission_store, needsyou_store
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


def _make_item(conn, **kw):
    kw.setdefault("type", "decision")
    kw.setdefault("title", "pick one")
    return needsyou_store.create_item(conn, **kw)["id"]


def test_needsyou_auth_fail_closed(ws, monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: False)
    h = call(H("/v1/needs-you"), "GET")
    assert h.error[0] == 401

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)
    device = {"kind": "device", "role": "ws_member", "device_id": "d1", "allowlist": ["w1"]}
    h = call(H("/v1/needs-you", ctx=device), "GET")
    assert h.error[0] == 403


def test_needsyou_list_and_filters(ws, authed, conn):
    i1 = _make_item(conn, title="alpha")
    i2 = _make_item(conn, type="budget", title="beta", blocking_mission_id="m9")
    needsyou_store.snooze_item(conn, i2)

    h = call(H("/v1/needs-you"), "GET")
    assert h.error is None
    rows = h.json_body[1]["items"]
    ids = {r["id"] for r in rows}
    assert {i1, i2} == ids
    assert all(r["workspace"] == "w1" for r in rows)

    h = call(H("/v1/needs-you?status=snoozed"), "GET")
    ids = {r["id"] for r in h.json_body[1]["items"]}
    assert ids == {i2}

    h = call(H("/v1/needs-you?type=budget"), "GET")
    ids = {r["id"] for r in h.json_body[1]["items"]}
    assert ids == {i2}

    h = call(H("/v1/needs-you?workspace=nope"), "GET")
    assert h.json_body[1]["items"] == []


def test_needsyou_snooze_and_resolve(ws, authed, conn):
    i1 = _make_item(conn)
    h = call(H(f"/v1/needs-you/{i1}/snooze", body={}), "POST")
    assert h.error is None
    assert h.json_body[1]["item"]["status"] == "snoozed"

    h = call(H(f"/v1/needs-you/{i1}/reject", body={"note": "no"}), "POST")
    assert h.error is None
    item = h.json_body[1]["item"]
    assert item["status"] == "resolved"
    assert item["resolution"]["action"] == "reject"
    assert item["resolution"]["note"] == "no"


def test_needsyou_reply_requires_note(ws, authed, conn):
    i1 = _make_item(conn)
    h = call(H(f"/v1/needs-you/{i1}/reply", body={}), "POST")
    assert h.error[0] == 400

    h = call(H(f"/v1/needs-you/{i1}/reply", body={"note": "use plan B"}), "POST")
    assert h.error is None
    assert h.json_body[1]["item"]["resolution"]["note"] == "use plan B"


def test_needsyou_unknown_item_404(ws, authed, conn):
    h = call(H("/v1/needs-you/nope/approve", body={}), "POST")
    assert h.error[0] == 404


def test_needsyou_method_not_allowed(ws, authed, conn):
    i1 = _make_item(conn)
    h = call(H(f"/v1/needs-you/{i1}/approve"), "GET")
    assert h.error[0] == 405


def test_approve_budget_item_unpauses_mission(ws, authed, conn):
    mid = mission_store.create_mission(conn, title="cap", workspace_id="w1")["mission_id"]
    needsyou_store.set_budget(conn, mid, token_budget=10)
    needsyou_store.record_spend(conn, mid, tokens=10)
    out = needsyou_store.enforce_mission_budget(conn, mid)
    item_id = str(out["item"]["id"])
    assert needsyou_store.get_budget(conn, mid)["paused"] is True

    h = call(H(f"/v1/needs-you/{item_id}/approve", body={"token_budget": 100}), "POST")
    assert h.error is None
    payload = h.json_body[1]
    assert payload["item"]["status"] == "resolved"
    assert payload["unblocked"] == {"mission_id": mid, "unpaused": True}
    blob = needsyou_store.get_budget(conn, mid)
    assert blob["paused"] is False
    assert blob["paused_reason"] == ""
    assert int(blob["token_budget"]) == 100


def test_reject_budget_item_leaves_mission_paused(ws, authed, conn):
    mid = mission_store.create_mission(conn, title="cap2", workspace_id="w1")["mission_id"]
    needsyou_store.set_budget(conn, mid, token_budget=10)
    needsyou_store.record_spend(conn, mid, tokens=10)
    out = needsyou_store.enforce_mission_budget(conn, mid)
    item_id = str(out["item"]["id"])

    h = call(H(f"/v1/needs-you/{item_id}/reject", body={}), "POST")
    assert h.error is None
    assert "unblocked" not in h.json_body[1]
    assert needsyou_store.get_budget(conn, mid)["paused"] is True

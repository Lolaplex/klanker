"""Later list: mission projection plus operator HTTP surface."""
import importlib
import json

import pytest
from agents_store import mission_store
from agents_store.db import connect
from agents_workspace import Host

from klanker import mgmt
from klanker.later import later_items
from klanker.store_domains import ensure_domains


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    row = Host.from_env()
    row.create("w1", label="Alpha")
    return row


@pytest.fixture
def ws(host):
    return host.workspace("w1")


@pytest.fixture
def conn(ws):
    c = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(c)
    yield c
    c.close()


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


def _mission(conn, title="later", **kw):
    return mission_store.create_mission(conn, title=title, workspace_id="w1", **kw)["mission_id"]


def test_later_items_are_open_missions_without_a_thread(conn):
    open_id = _mission(conn, "open")
    waiting = _mission(conn, "waiting", status="waiting")
    blocked = _mission(conn, "blocked", status="blocked")
    done = _mission(conn, "done", status="done")
    linked = _mission(conn, "linked")
    mission_store.add_link(conn, linked, kind="thread", ref="ses_x")

    rows = later_items(conn)
    assert {row["mission_id"] for row in rows} == {open_id, waiting, blocked}
    assert done not in {row["mission_id"] for row in rows}


def test_later_http_add_list_and_remove(ws, conn, authed):
    h = call(H("/v1/later", body={"workspace": "w1", "text": "read the paper"}), "POST")
    assert h.error is None
    status, payload = h.json_body
    assert status == 201
    item = payload["item"]
    assert item["title"] == "read the paper"
    assert item["text"] == "read the paper"
    assert item["workspace"] == "w1"
    assert item["created_at"]

    h = call(H("/v1/later"), "GET")
    assert h.error is None
    assert h.json_body[1]["items"] == [item]

    h = call(H(f"/v1/later/{item['id']}"), "DELETE")
    assert h.error is None
    assert h.json_body[1]["ok"] is True
    assert mission_store.get_mission(conn, item["id"])["meta"]["dismissed"] is True
    h = call(H("/v1/later"), "GET")
    assert h.json_body[1]["items"] == []


def test_later_http_start_orders_chat_and_links_thread(ws, conn, authed):
    mission_id = _mission(conn, "start me", goal="do the whole thing")
    h = call(H(f"/v1/later/{mission_id}/start", body={}), "POST")
    assert h.error is None, h.error
    status, payload = h.json_body
    assert status == 200
    assert payload["ok"] is True
    assert payload["workspace"] == "w1"
    assert payload["session"].startswith("ses_")

    mission = mission_store.get_mission(conn, mission_id)
    assert any(link["kind"] == "thread" and link["ref"] == payload["session"] for link in mission["links"])
    assert later_items(conn) == []
    orders = list((ws.relay_state / "orders").glob("*.json"))
    assert len(orders) == 1
    order = json.loads(orders[0].read_text("utf-8"))
    assert order["session"] == payload["session"]
    assert order["text"] == "do the whole thing"
    assert order["workspace"] == "w1"

    again = call(H(f"/v1/later/{mission_id}/start", body={}), "POST")
    assert again.error[0] == 409
    assert len(list((ws.relay_state / "orders").glob("*.json"))) == 1


def test_a_task_started_by_hand_takes_the_model_picked_in_the_chat_bar(ws, conn, authed):
    mission_id = _mission(conn, "start me")
    h = call(H(f"/v1/later/{mission_id}/start", body={"provider": "p1", "model": "m1", "user_id": "x"}), "POST")
    assert h.error is None, h.error
    order = json.loads(next((ws.relay_state / "orders").glob("*.json")).read_text("utf-8"))
    assert (order["provider"], order["model"]) == ("p1", "m1")
    assert order.get("user_id") != "x"


def test_later_http_requires_operator_edge(ws, monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: False)
    h = call(H("/v1/later"), "GET")
    assert h.error[0] == 401

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)
    h = call(H("/v1/later", ctx={"kind": "device", "role": "host"}), "GET")
    assert h.error[0] == 403


def test_omnisearch_everywhere_passes_flag_and_workspace(ws, authed, monkeypatch):
    module = importlib.import_module("agents_memory.omnisearch")
    seen = {}

    def fake(query, *, limit=20, project="", workspace=None, everywhere=False):
        seen["everywhere"] = everywhere
        return {"hits": [{"plane": "memory", "title": "hit", "ref": "r", "snippet": "s", "score": 2, "workspace": "w2"}]}

    monkeypatch.setattr(module, "omnisearch", fake)
    h = call(H("/v1/workspaces/w1/omnisearch?q=x&everywhere=1"), "GET")
    assert h.error is None
    assert seen["everywhere"] is True
    assert h.json_body[1]["results"][0]["workspace"] == "w2"


def test_omnisearch_legacy_without_everywhere_argument_still_answers(ws, authed, monkeypatch):
    module = importlib.import_module("agents_memory.omnisearch")

    def legacy(query, *, limit=20, project="", workspace=None):
        return {"hits": [{"plane": "memory", "title": "hit", "ref": "r", "snippet": "s", "score": 2, "workspace": "w2"}]}

    monkeypatch.setattr(module, "omnisearch", legacy)
    h = call(H("/v1/workspaces/w1/omnisearch?q=x&everywhere=1"), "GET")
    assert h.error is None
    assert h.json_body[0] == 200
    assert "workspace" not in h.json_body[1]["results"][0]

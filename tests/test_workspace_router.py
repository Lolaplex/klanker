"""Workspace-spanning auto routing in front of the mission router."""
import sys
import types

import pytest
from agents_store import mission_store
from agents_store.db import connect
from agents_workspace import Host

from klanker import mgmt
from klanker.store_domains import ensure_domains
from klanker.workspace_router import pick_workspace, workspace_index


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    return Host.from_env()


@pytest.fixture(autouse=True)
def clean_router_env(monkeypatch):
    monkeypatch.delenv("KLANKER_ROUTER_PROVIDER", raising=False)
    monkeypatch.delenv("KLANKER_ROUTER_MODEL", raising=False)


@pytest.fixture
def authed(monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)


def open_store(ws):
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(conn)
    return conn


def pin_shares(monkeypatch, shared_ids=(), broken_ids=()):
    shared = {str(x) for x in shared_ids}
    broken = {str(x) for x in broken_ids}

    def fake_share_meta(_host, ws, *, strict=False):
        ws_id = str(getattr(ws, "id", "") or "")
        if ws_id in broken:
            raise RuntimeError("share evidence unreadable")
        return {"shared_externally": ws_id in shared, "shared_member_count": 2 if ws_id in shared else 1}

    monkeypatch.setattr(mgmt, "_workspace_share_meta", fake_share_meta)


class _RouterCompletionRequest:
    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.model = kwargs.get("model")
        self.messages = kwargs.get("messages")
        self.extra = kwargs.get("extra")


class _RouterProvider:
    def __init__(self, response):
        self.response = response
        self.requests = []
        self.names = []

    def complete(self, req):
        self.requests.append(req)
        if isinstance(self.response, Exception):
            raise self.response
        return types.SimpleNamespace(text=self.response)


def install_router_provider(monkeypatch, response):
    provider = _RouterProvider(response)
    providers_mod = types.ModuleType("runner.providers")
    providers_mod.CompletionRequest = _RouterCompletionRequest

    def get_provider(name):
        provider.names.append(name)
        return provider

    providers_mod.get_provider = get_provider
    runner_mod = types.ModuleType("runner")
    runner_mod.providers = providers_mod
    monkeypatch.setitem(sys.modules, "runner", runner_mod)
    monkeypatch.setitem(sys.modules, "runner.providers", providers_mod)
    return provider


def add_mission(ws, workspace_id, title, goal=""):
    conn = open_store(ws)
    try:
        return mission_store.create_mission(
            conn, title=title, goal=goal, workspace_id=workspace_id, auto_managed=True)
    finally:
        conn.close()


def test_exact_name_routes_private_workspace(host, monkeypatch):
    pin_shares(monkeypatch)
    alpha = host.create("alpha", label="Alpha Workspace")
    beta = host.create("beta", label="Beta Workspace")
    index = workspace_index(host, [alpha, beta], open_store)

    out = pick_workspace(
        index, text="please continue Alpha Workspace now",
        use_llm=False, open_store=open_store)

    assert out == {"workspace": "alpha", "reason": "exact-name"}


def test_shared_name_never_routed_and_store_never_opened(host, monkeypatch):
    pin_shares(monkeypatch, shared_ids={"sharedspace"})
    alpha = host.create("alpha", label="Alpha Workspace")
    shared = host.create("sharedspace", label="Shared Space")
    calls = []

    def recording_open(ws):
        calls.append(str(ws.id))
        return open_store(ws)

    index = workspace_index(host, [alpha, shared], recording_open)
    assert "sharedspace" not in calls
    shared_row = [row for row in index if row["id"] == "sharedspace"][0]
    assert shared_row["shared"] is True
    assert shared_row["repos"] == []
    assert shared_row["topics"] == []

    calls.clear()
    out = pick_workspace(
        index, text="please continue Shared Space now",
        use_llm=False, open_store=recording_open)

    assert out == {"workspace": "", "reason": "shared-needs-pin"}
    assert calls == []


def test_share_check_failure_is_fail_closed(monkeypatch):
    pin_shares(monkeypatch, broken_ids={"opaque"})
    ws = types.SimpleNamespace(
        id="opaque", label="Opaque", repos=[{"slug": "opacerepo"}],
        workdir="/tmp/opaque-workdir")
    calls = []

    def recording_open(row):
        calls.append(row.id)
        raise AssertionError("shared stores must never open")

    rows = workspace_index(object(), [ws], recording_open)

    assert rows[0]["shared"] is True
    assert rows[0]["repos"] == []
    assert rows[0]["topics"] == []
    assert calls == []


def test_topic_match_selects_highest_private_workspace(host, monkeypatch):
    pin_shares(monkeypatch)
    alpha = host.create("alpha", label="Alpha Workspace")
    beta = host.create("beta", label="Beta Workspace")
    add_mission(alpha, "alpha", "ledger reconciliation project", "reconcile the ledger books")
    add_mission(beta, "beta", "garden irrigation plan", "water the greenhouse beds")
    index = workspace_index(host, [alpha, beta], open_store)
    assert "ledger reconciliation project" in index[0]["topics"]

    out = pick_workspace(
        index, text="please reconcile ledger books carefully",
        use_llm=False, open_store=open_store)

    assert out == {"workspace": "alpha", "reason": "topic-match"}


def test_topic_tie_is_unclear(host, monkeypatch):
    pin_shares(monkeypatch)
    alpha = host.create("alpha", label="Alpha Workspace")
    beta = host.create("beta", label="Beta Workspace")
    for ws, ws_id in ((alpha, "alpha"), (beta, "beta")):
        add_mission(ws, ws_id, "ledger reconciliation project", "reconcile the ledger books")
    index = workspace_index(host, [alpha, beta], open_store)

    out = pick_workspace(
        index, text="please reconcile ledger books carefully",
        use_llm=False, open_store=open_store)

    assert out == {"workspace": "", "reason": "unclear"}


@pytest.mark.parametrize("picked", ["sharedspace", "missing-space"])
def test_llm_shared_or_unknown_workspace_is_unclear(host, monkeypatch, picked):
    pin_shares(monkeypatch, shared_ids={"sharedspace"})
    alpha = host.create("alpha", label="Alpha Workspace")
    shared = host.create("sharedspace", label="Shared Space")
    index = workspace_index(host, [alpha, shared], open_store)
    install_router_provider(monkeypatch, '{"workspace":"%s"}' % picked)

    out = pick_workspace(
        index,
        text="durable ambiguous cross project work",
        provider="fake-router",
        model="tiny-router",
        use_llm=True,
        open_store=open_store,
    )

    assert out == {"workspace": "", "reason": "unclear"}


def test_llm_prompt_contains_private_rows_only(monkeypatch):
    private_ws = types.SimpleNamespace(id="alpha")
    shared_ws = types.SimpleNamespace(id="sharedspace")
    index = [
        {"id": "alpha", "label": "Alpha Ops", "shared": False,
         "repos": ["alpharepo"], "topics": ["alpha topic"], "ws": private_ws},
        {"id": "sharedspace", "label": "Shared Secret", "shared": True,
         "repos": ["secretrepo"], "topics": ["secret topic"], "ws": shared_ws},
    ]
    provider = install_router_provider(monkeypatch, '{"workspace":"alpha"}')

    def broken_open(_ws):
        raise RuntimeError("no semantic evidence")

    out = pick_workspace(
        index,
        text="durable ambiguous cross project work",
        provider="fake-router",
        model="tiny-router",
        use_llm=True,
        open_store=broken_open,
    )

    assert out == {"workspace": "alpha", "reason": "llm"}
    prompt = "\n".join(str(m.get("content") or "") for m in provider.requests[0].messages)
    assert "Alpha Ops" in prompt
    assert "alpharepo" in prompt
    assert "alpha topic" in prompt
    assert "Shared Secret" not in prompt
    assert "secretrepo" not in prompt
    assert "secret topic" not in prompt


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


def post_route(body):
    h = call(H("/v1/missions/route", body=body), "POST")
    assert h.error is None, h.error
    status, payload = h.json_body
    assert status == 200
    return payload


def test_http_auto_asks_with_workspace_candidates(host, authed, monkeypatch):
    pin_shares(monkeypatch)
    host.create("alpha", label="Alpha Workspace")
    host.create("beta", label="Beta Workspace")

    payload = post_route({
        "workspace": "auto",
        "text": "unmapped durable planning effort",
        "use_llm": False,
    })

    assert payload["action"] == "ask"
    assert payload["mission_id"] is None
    assert payload["mission_title"] == ""
    assert payload["session_id"] == ""
    assert payload["workspace"] == ""
    assert payload["reason"] == "unclear"
    assert payload["via"] == "heuristic"
    candidates = {row["id"]: row for row in payload["candidates"]}
    assert candidates == {
        "alpha": {"id": "alpha", "label": "Alpha Workspace", "shared": False},
        "beta": {"id": "beta", "label": "Beta Workspace", "shared": False},
    }


def test_http_auto_routes_exact_workspace_name(host, authed, monkeypatch):
    pin_shares(monkeypatch)
    host.create("alpha", label="Alpha Workspace")
    host.create("beta", label="Beta Workspace")

    payload = post_route({
        "workspace": "auto",
        "text": "Beta Workspace",
        "use_llm": False,
    })

    assert payload["action"] == "inline"
    assert payload["reason"] == "quick-reply"
    assert payload["workspace"] == "beta"


def test_http_cross_workspace_inline_becomes_create(host, authed, monkeypatch):
    pin_shares(monkeypatch)
    alpha = host.create("alpha", label="Alpha Workspace")
    beta = host.create("beta", label="Beta Workspace")

    payload = post_route({
        "workspace": "auto",
        "text": "Beta Workspace",
        "current": "alpha",
        "use_llm": False,
    })

    assert payload["action"] == "create"
    assert payload["reason"] == "cross-workspace-create"
    assert payload["via"] == "heuristic"
    assert payload["workspace"] == "beta"
    assert payload["mission_id"]
    assert payload["session_id"].startswith("ses_")

    beta_conn = open_store(beta)
    try:
        rows = mission_store.list_missions(beta_conn)
        assert [row["mission_id"] for row in rows] == [payload["mission_id"]]
        assert rows[0]["meta"]["workspace_id"] == "beta"
    finally:
        beta_conn.close()
    alpha_conn = open_store(alpha)
    try:
        assert mission_store.list_missions(alpha_conn) == []
    finally:
        alpha_conn.close()


def test_http_explicit_workspace_id_is_the_pin(host, authed, monkeypatch):
    pin_shares(monkeypatch, shared_ids={"beta"})
    host.create("alpha", label="Alpha Workspace")
    host.create("beta", label="Beta Workspace")

    payload = post_route({
        "workspace": "beta",
        "text": "ok",
        "use_llm": False,
    })

    assert payload["action"] == "inline"
    assert payload["reason"] == "quick-reply"
    assert payload["workspace"] == "beta"
    assert "candidates" not in payload


def test_request_filler_is_not_topic_evidence():
    from klanker.mission_router import _tokens

    assert _tokens("Bitte baue mir eine neue Homepage mit Kontaktformular") == {
        "homepage", "kontaktformular"}
    assert "grün" in _tokens("Tests wieder grün")


def test_topic_called_by_name_is_used_even_when_mistyped(host, monkeypatch):
    """"new chat in topic X" opened a new topic and asked for the workspace."""
    from klanker.mission_router import route_orchestrator_input

    pin_shares(monkeypatch)
    alpha = host.create("alpha", label="Alpha")
    beta = host.create("beta", label="Beta")
    conn = open_store(beta)
    topic = mission_store.create_mission(
        conn, title="Testweise Themen und Spezialisten anlegen", goal="", workspace_id=str(beta.id))
    mission_store.create_mission(conn, title="Preisliste", goal="", workspace_id=str(beta.id))
    text = "kannst du nen neuen chat im \u201etesteweise themen\u201c them anlegen?"
    index = workspace_index(host, [alpha, beta], open_store)
    picked = pick_workspace(index, text=text, current=str(alpha.id), use_llm=False, open_store=open_store)
    assert picked == {"workspace": str(beta.id), "reason": "topic-name"}

    def route(message):
        return route_orchestrator_input(conn, beta, text=message, use_llm=False)

    first = route("mach im Thema Testweise Themen bitte weiter")
    again = route("und im Thema Testweise Themen noch die Tests")
    fresh = route(text)
    assert {first["mission_id"], again["mission_id"], fresh["mission_id"]} == {topic["mission_id"]}
    assert first["session_id"] == again["session_id"] != fresh["session_id"]
    assert len(mission_store.list_missions(conn)) == 2
    assert route("Erkläre \u201eetwas ganz anderes\u201c kurz")["mission_id"] != topic["mission_id"]
    conn.close()

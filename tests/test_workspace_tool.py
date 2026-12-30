"""Home-session workspace/chat tool contract."""
import json
import os
import re
import sys
import time
from dataclasses import dataclass

import pytest
from agents_store import mission_store
from agents_store.db import connect
from agents_workspace import Host

from klanker import chat_orders, job_results, orchestrator_home, turn, workspace_tool
from klanker.store_domains import ensure_domains
from session_projection import project_session


@dataclass
class Ev:
    ts: str
    session: str
    type: str = "message"
    metadata: dict = None


def _ev(ts, role, content, session):
    return Ev(ts=ts, session=session, metadata={"role": role, "content": content, "channel": "web"})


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
def home_session():
    return orchestrator_home.home_session_id("u1")


def _conn(ws):
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(conn)
    return conn


def _running_home(ws, session):
    path = ws.relay_state / "runs" / "run_home" / "request.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({
        "session": session,
        "text": "lead request",
        "workspace": str(ws.id),
        "persona": "default",
        "user_id": "u1",
        "provider": "p1",
        "model": "m1",
        "reasoning": "high",
        "turn_mode": "plan",
        "started_at": time.time(),
    }), "utf-8")


def _project(ws, session, text="hello", ts="2026-12-29T10:00:00Z"):
    conn = _conn(ws)
    try:
        project_session(conn, ws.dir, session, [
            _ev(ts, "user", text, session),
            _ev("2026-12-29T10:00:05Z", "assistant", "answer", session),
        ], node="hostA")
    finally:
        conn.close()


def _call(capsys, name, args):
    capsys.readouterr()
    rc = workspace_tool.main([name, json.dumps(args)])
    out = capsys.readouterr()
    return rc, out.out.strip(), out.err.strip()


def _json_messages(ws, session):
    from agents_traces.assemble import assemble_messages
    from agents_traces.store import TraceStore

    return assemble_messages(session, store=TraceStore(traces_dir=ws.traces))


def test_turn_env_home_gets_workspace_search_and_tool_command(ws, home_session, monkeypatch):
    monkeypatch.delenv("KLANKER_ORCHESTRATOR_INLINE", raising=False)
    monkeypatch.delenv("KLANKER_RUN_MODE", raising=False)
    monkeypatch.delenv("KLANKER_SPECIALIST_ID", raising=False)
    monkeypatch.delenv("AGENTS_JOB_TASK_ID", raising=False)
    monkeypatch.setenv("AGENTS_SEARCH_WORKSPACES", "stale")

    assert turn.apply_orchestrator_mode(ws, ["--session", home_session]) == "home"
    assert os.environ["AGENTS_ORCHESTRATOR_MODE"] == "home"
    assert os.environ["AGENTS_SEARCH_WORKSPACES"] == "all"

    assert turn.apply_orchestrator_mode(ws, ["--session", "ses_other"]) == "lead"
    assert "AGENTS_SEARCH_WORKSPACES" not in os.environ

    monkeypatch.delenv("AGENTS_WORKSPACE_CMD", raising=False)
    turn.arm_job_tools(["--session", "ses_other"])
    assert os.environ["AGENTS_WORKSPACE_CMD"] == f'"{sys.executable}" -m klanker.workspace_tool'


def test_tool_refuses_outside_the_home_session(ws, monkeypatch, capsys):
    monkeypatch.setenv("AGENTS_PARENT_SESSION", "ses_plain")
    rc, _out, err = _call(capsys, "workspace.list", {})
    assert rc != 0
    assert "home" in err


def test_workspace_list_filters_internal_sessions_and_shared_workspaces(ws, host, home_session, monkeypatch, capsys):
    _project(ws, "ses_plain", "a normal chat")
    _project(ws, home_session, "home chat", ts="2026-12-29T10:01:00Z")
    _project(ws, "routine:watch", "routine chat", ts="2026-12-29T10:02:00Z")
    _project(ws, "ses_dlg_abc", "delegate chat", ts="2026-12-29T10:03:00Z")
    conn = _conn(ws)
    try:
        open_id = mission_store.create_mission(conn, title="remember this", goal="remember all of it")["mission_id"]
        linked = mission_store.create_mission(conn, title="already started")["mission_id"]
        mission_store.add_link(conn, linked, kind="thread", ref="ses_started")
    finally:
        conn.close()
    host.create("w2", label="Shared", sync_policy="shared")
    monkeypatch.setenv("AGENTS_PARENT_SESSION", home_session)

    rc, out, err = _call(capsys, "workspace.list", {})
    assert rc == 0, err
    rows = json.loads(out)["workspaces"]
    assert [row["id"] for row in rows] == ["w1"]
    row = rows[0]
    assert row["name"] == "Alpha"
    assert [chat["session"] for chat in row["chats"]] == ["ses_plain"]
    chat = row["chats"][0]
    assert chat["title"] == "a normal chat"
    assert chat["last_role"] == "assistant"
    assert chat["last_message"] == "answer"
    assert row["later"] == [{"id": open_id, "title": "remember this"}]


def test_chat_start_writes_order_and_only_a_card(ws, home_session, monkeypatch, capsys):
    _running_home(ws, home_session)
    monkeypatch.setenv("AGENTS_PARENT_SESSION", home_session)

    rc, out, err = _call(capsys, "chat.start", {"workspace": "w1", "text": "build the thing", "title": "Thing"})
    assert rc == 0, err
    result = json.loads(out)
    assert result["ok"] is True and result["workspace"] == "w1"
    assert re.fullmatch(r"ses_[0-9a-f]{12}", result["session"])

    files = list((ws.relay_state / "orders").glob("*.json"))
    assert len(files) == 1
    order = json.loads(files[0].read_text("utf-8"))
    assert order["text"] == "build the thing"
    assert order["session"] == result["session"]
    assert order["workspace"] == "w1"
    assert order["persona"] == "default"
    assert order["provider"] == "p1"
    assert order["model"] == "m1"
    assert order["reasoning"] == "high"
    assert order["turn_mode"] == "plan"
    assert order["user_id"] == "u1"

    rows = _json_messages(ws, home_session)
    assert [row["role"] for row in rows] == ["assistant"]
    assert "[route] {" in rows[0]["content"]
    card = json.loads(rows[0]["content"].split("[route] ", 1)[1])
    assert card["action"] == "create"
    assert card["session_id"] == result["session"]
    assert card["workspace"] == "w1"
    assert card["workspace_label"] == "Alpha"
    assert card["mission_title"] == "Thing"


def test_chat_continue_finds_session_and_refuses_internal_or_unknown(ws, home_session, monkeypatch, capsys):
    _running_home(ws, home_session)
    _project(ws, "ses_existing", "existing chat")
    monkeypatch.setenv("AGENTS_PARENT_SESSION", home_session)

    rc, out, err = _call(capsys, "chat.continue", {"workspace": "w1", "session": "ses_existing", "text": "go on"})
    assert rc == 0, err
    assert json.loads(out)["session"] == "ses_existing"
    order = json.loads(next((ws.relay_state / "orders").glob("*.json")).read_text("utf-8"))
    assert order["session"] == "ses_existing"
    rows = _json_messages(ws, home_session)
    card = json.loads(rows[-1]["content"].split("[route] ", 1)[1])
    assert card["action"] == "attach"

    for session in ("ses_missing", "ses_dlg_abc", home_session):
        if session == "ses_dlg_abc":
            _project(ws, session, "delegate")
        rc, _out, err = _call(capsys, "chat.continue", {"session": session, "text": "go on"})
        assert rc != 0, session
        assert err


def test_workspace_create_later_add_and_remove(ws, host, home_session, monkeypatch, capsys):
    monkeypatch.setenv("AGENTS_PARENT_SESSION", home_session)
    rc, out, err = _call(capsys, "workspace.create", {"name": "Fresh"})
    assert rc == 0, err
    created = json.loads(out)
    assert re.fullmatch(r"ws_[0-9a-f]{12}", created["workspace"])
    assert host.workspace(created["workspace"]).label == "Fresh"

    rc, out, err = _call(capsys, "later.add", {"workspace": "w1", "text": "look at this later"})
    assert rc == 0, err
    item_id = json.loads(out)["id"]
    conn = _conn(ws)
    try:
        mission = mission_store.get_mission(conn, item_id)
        assert mission["meta"]["title"] == "look at this later"
        assert mission["meta"]["goal"] == "look at this later"
        assert mission["meta"]["auto_managed"] is False
    finally:
        conn.close()

    rc, out, err = _call(capsys, "later.remove", {"id": item_id})
    assert rc == 0, err
    conn = _conn(ws)
    try:
        assert mission_store.get_mission(conn, item_id)["meta"]["dismissed"] is True
    finally:
        conn.close()


def test_chat_orders_retry_then_fail_loudly_in_home(ws, home_session):
    order = {
        "text": "start it",
        "session": "ses_target",
        "workspace": "w1",
        "persona": "default",
        "user_id": "u1",
        "_home_session": home_session,
    }
    chat_orders.add(ws, order)
    path = next((ws.relay_state / "orders").glob("*.json"))
    assert chat_orders.deliver_due(ws.host, lambda _o, _t: 409) == 0
    assert path.exists()
    assert chat_orders.deliver_due(ws.host, lambda _o, _t: 500) == 0
    assert path.exists()  # the server may still be starting
    assert chat_orders.deliver_due(ws.host, lambda _o, _t: 200) == 1
    assert not path.exists()

    chat_orders.add(ws, dict(order))
    path = next((ws.relay_state / "orders").glob("*.json"))
    assert chat_orders.deliver_due(ws.host, lambda _o, _t: 400) == 0
    assert not path.exists()
    rows = _json_messages(ws, home_session)
    assert rows[-1]["role"] == "assistant"
    assert rows[-1]["content"].endswith("could not be started: HTTP 400")


def test_a_workspace_can_be_named_by_its_label(ws, host, home_session, monkeypatch):
    monkeypatch.setenv("AGENTS_PARENT_SESSION", home_session)
    _running_home(ws, home_session)
    assert workspace_tool.run("later.add", {"workspace": "alpha", "text": "a blog"})["workspace"] == "w1"
    host.create("w2", label="Alpha")
    with pytest.raises(workspace_tool.WorkspaceToolError, match="unknown workspace"):
        workspace_tool.run("later.add", {"workspace": "alpha", "text": "which one"})

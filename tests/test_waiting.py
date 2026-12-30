"""Waiting chats: turn-end projection, needs-you entries, dismiss and reply."""
import json
import time
from pathlib import Path

import pytest
from agents_store.db import connect
from agents_workspace import Host

from klanker import msgsync, waiting
from klanker.store_domains import ensure_domains


@pytest.fixture
def ws(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    return host.create("w1")


@pytest.fixture
def host(ws):
    return Host.from_env()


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
    from klanker import mgmt

    assert mgmt._dispatch(h, method) is True
    return h


@pytest.fixture(autouse=True)
def quiet_runtime(monkeypatch):
    import agents_relay.notifications as notifications
    import agents_relay.web as relay_web
    monkeypatch.setattr(notifications, "emit_notification", lambda *a, **k: {})
    monkeypatch.setattr(notifications, "resolve_by_ref", lambda *a, **k: None)
    monkeypatch.setattr(relay_web, "active_sessions", lambda: [], raising=False)
    yield


def _line(ts, role, content, session="s1", **metadata):
    return {
        "ts": ts,
        "session": session,
        "type": "message",
        "metadata": {"role": role, "content": content, **metadata},
    }


def _project(ws, conn, lines):
    tdir = Path(ws.traces)
    tdir.mkdir(parents=True, exist_ok=True)
    day = tdir / "2026-11-22.jsonl"
    with day.open("a", encoding="utf-8") as f:
        for line in lines:
            f.write(json.dumps(line) + "\n")
    return msgsync.project_traces(conn, ws.dir, node="hostA", ws_id=str(ws.id))


def _project_question(ws, conn, session="s1", ts="2026-11-22T10:00:05Z"):
    return _project(ws, conn, [
        _line("2026-11-22T10:00:00Z", "user", "help me", session=session, persona="main"),
        _line(ts, "assistant", "I need one answer", session=session,
              question={"question": "Which way?", "options": ["left", "right"]}),
    ])


def _entries(host):
    return [row for row in waiting.entries(host) if row["id"].startswith("chat:")]


def test_question_projects_msg_end_and_appears_with_options(ws, host, conn):
    stats = _project_question(ws, conn)
    assert stats["projected"] == 2
    rows = _entries(host)
    assert len(rows) == 1
    row = rows[0]
    assert row["id"] == "chat:w1:s1"
    assert row["type"] == "question"
    assert row["title"] == "help me"
    assert row["text"] == "Which way?"
    assert row["options"] == ["left", "right"]
    assert row["session"] == "s1"
    assert row["workspace"] == "w1"
    assert row["persona"] == "main"
    assert row["created_at"] == "2026-11-22T10:00:05Z"
    assert row["status"] == "open"

    entity = next(e for (e,) in conn.execute(
        "SELECT e FROM v_current WHERE a = 'msg:role' AND v = 'assistant'"))
    end = conn.execute(
        "SELECT v FROM v_current WHERE e = ? AND a = 'msg:end'", (entity,)).fetchone()
    assert json.loads(end[0]) == {
        "kind": "question", "text": "Which way?", "options": ["left", "right"]}


def test_user_next_message_removes_question(ws, host, conn):
    _project_question(ws, conn)
    assert len(_entries(host)) == 1
    _project(ws, conn, [_line("2026-11-22T10:01:00Z", "user", "left")])
    assert _entries(host) == []


def test_failed_turn_appears_and_stopped_does_not(ws, host, conn):
    _project(ws, conn, [
        _line("2026-11-22T10:00:00Z", "user", "do it"),
        _line("2026-11-22T10:00:05Z", "assistant", "half done",
              interrupted="failed", error="provider exploded"),
        _line("2026-11-22T10:02:00Z", "user", "stop this", session="s2"),
        _line("2026-11-22T10:02:05Z", "assistant", "partial", session="s2",
              interrupted="stopped"),
    ])
    rows = _entries(host)
    assert len(rows) == 1
    assert rows[0]["id"] == "chat:w1:s1"
    assert rows[0]["type"] == "failed"
    assert rows[0]["text"] == "provider exploded"


def test_dismissed_stays_away_but_new_question_appears(ws, host, conn, monkeypatch):
    import agents_relay.notifications as notifications

    cleared = []
    monkeypatch.setattr(notifications, "resolve_by_ref", lambda _c, ref, *, notif_type="": cleared.append((ref, notif_type)))
    _project_question(ws, conn)
    row = _entries(host)[0]
    cleared.clear()
    waiting.dismiss(ws, conn, "s1", row["created_at"])
    assert cleared == [("s1", "question"), ("s1", "failure")]
    assert _entries(host) == []

    _project(ws, conn, [
        _line("2026-11-22T10:03:00Z", "user", "one more"),
        _line("2026-11-22T10:03:05Z", "assistant", "again",
              question={"question": "New choice?", "options": ["yes", "no"]}),
    ])
    rows = _entries(host)
    assert len(rows) == 1
    assert rows[0]["text"] == "New choice?"
    assert rows[0]["created_at"] == "2026-11-22T10:03:05Z"

    from klanker import needsyou_http

    class H:
        def __init__(self):
            self.json_body = None
            self.error = None

        def _write_json(self, payload, status):
            self.json_body = (status, payload)

        def send_error(self, code, msg=""):
            self.error = (code, msg)

    h = H()
    needsyou_http._list(h, {"include_resolved": "true"})
    assert not any(str(item.get("id") or "").startswith("seen:")
                   for item in h.json_body[1]["items"])


def test_limit_with_waiting_time_does_not_appear(ws, host, conn):
    from klanker.interrupted_turns import _wait_file, _write_wait

    _project(ws, conn, [
        _line("2026-11-22T10:00:00Z", "user", "work"),
        _line("2026-11-22T10:00:05Z", "assistant", "stopped at the limit",
              interrupted="limit", error="usage limit"),
    ])
    assert len(_entries(host)) == 1
    _write_wait(_wait_file(Path(ws.relay_state), "s1"),
                {"session": "s1", "resume_at": time.time() + 300, "tries": 1})
    assert _entries(host) == []


def test_delegate_sessions_do_not_appear(ws, host, conn):
    _project_question(ws, conn, session="ses_dlg_child")
    _project_question(ws, conn, session="a2a-task-1")
    _project_question(ws, conn, session="room", ts="2026-11-22T10:04:05Z")
    # Mark the second chat as a delegate-originated room and project one more end.
    _project(ws, conn, [
        _line("2026-11-22T10:05:00Z", "user", "delegate", session="room", channel="delegate"),
        _line("2026-11-22T10:05:05Z", "assistant", "question", session="room", channel="delegate",
              question={"question": "hidden?", "options": ["x"]}),
    ])
    assert _entries(host) == []


def test_project_traces_announces_once_and_user_resolves(ws, conn, monkeypatch):
    import agents_relay.notifications as notifications

    emitted = []
    resolved = []

    def emit(config, **kw):
        emitted.append(kw)
        return kw

    def resolve(config, ref_id, *, notif_type=""):
        resolved.append((ref_id, notif_type))
        return {}

    monkeypatch.setattr(notifications, "emit_notification", emit)
    monkeypatch.setattr(notifications, "resolve_by_ref", resolve)
    base = int(time.time())
    user_ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(base - 2))
    end_ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(base - 1))
    answer_ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(base))
    _project(ws, conn, [
        _line(user_ts, "user", "help me", persona="main"),
        _line(end_ts, "assistant", "I need one answer",
              question={"question": "Which way?", "options": ["left", "right"]}),
    ])
    assert len(emitted) == 1
    assert emitted[0]["type"] == "question"
    assert emitted[0]["workspace"] == "w1"
    assert emitted[0]["session"] == "s1"
    assert emitted[0]["persona"] == "main"
    assert emitted[0]["url"] == "/?workspace=w1&persona=main&session=s1"
    assert emitted[0]["ref_id"] == "s1"
    assert emitted[0]["dedupe_key"] == f"waiting:s1:{end_ts}"
    assert emitted[0]["skip_channels"] == {"telegram", "discord"}

    _project(ws, conn, [_line(answer_ts, "user", "left")])
    assert len(emitted) == 1
    assert ("s1", "question") in resolved
    assert ("s1", "failure") in resolved


def test_http_reply_calls_answer_through_http_send(ws, authed, conn, monkeypatch):
    from klanker import job_results
    sent = []

    def send(origin, text, base_url, token):
        sent.append((dict(origin), text, base_url, token))
        return 200

    monkeypatch.setattr(job_results, "_send", send)
    waiting.set_local_api("http://relay.test", "tok")
    try:
        _project_question(ws, conn)
        h = call(H("/v1/needs-you/chat:w1:s1/reply", body={"note": "left"}), "POST")
        assert h.error is None
        assert h.json_body[0] == 200
        assert len(sent) == 1
        origin, text, base_url, token = sent[0]
        assert text == "left"
        assert base_url == "http://relay.test"
        assert token == "tok"
        assert origin["session"] == "s1"
        assert origin["workspace"] == "w1"
        assert origin["persona"] == "main"
    finally:
        waiting.set_local_api("", "")


def test_an_answer_goes_to_the_model_the_chat_runs_on(ws, host, conn, monkeypatch):
    from agents_traces.assemble import record_message
    from agents_traces.store import TraceStore
    from klanker import job_results

    sent = []
    monkeypatch.setattr(job_results, "_send", lambda origin, *_rest: sent.append(dict(origin)) or 200)
    waiting.set_local_api("http://relay.test", "tok")
    try:
        store = TraceStore(traces_dir=ws.traces)
        for minute, picks in ((1, {"provider": "old", "model": "o1"}), (2, {"provider": "p1", "model": "m1"}), (3, {})):
            record_message("s1", "assistant", "text", store=store, workspace="w1", persona="main",
                           metadata_extra=picks, ts=f"2026-11-22T10:0{minute}:00Z")
        assert waiting.answer(host, ws, "s1", "left") == 200
        assert (sent[0]["provider"], sent[0]["model"]) == ("p1", "m1")
        assert waiting.answer(host, ws, "s2", "left") == 200
        assert "provider" not in sent[1]
    finally:
        waiting.set_local_api("", "")


@pytest.fixture(autouse=True)
def _old_dates_count(monkeypatch, request):
    from klanker import waiting

    if "forgotten" not in request.node.name:
        monkeypatch.setattr(waiting, "_FORGET_SEC", 10**12)


def test_a_question_nobody_answered_for_weeks_is_forgotten(monkeypatch):
    from klanker import waiting

    rows = {"s1": {"ended": {"kind": "question", "text": "?"}, "ended_at": "2020-01-01T00:00:00Z"}}
    monkeypatch.setattr("agents_relay.storeproj.synced_sessions", lambda ws: {"live": rows})
    monkeypatch.setattr(waiting, "_workspaces", lambda host, wanted="": [type("W", (), {"id": "a"})()])
    monkeypatch.setattr(waiting, "_dismissed_items", lambda ws: set())
    assert waiting._chat_entries(None, "") == []


def test_a_workspace_without_a_second_device_is_projected_too(ws, host, monkeypatch):
    def write(*lines):
        with (Path(ws.traces) / "2026-11-22.jsonl").open("a", encoding="utf-8") as f:
            f.writelines(json.dumps(line) + "\n" for line in lines)

    Path(ws.traces).mkdir(parents=True, exist_ok=True)
    write(_line("2026-11-22T10:00:00Z", "user", "Plan it"),
          _line("2026-11-22T10:00:05Z", "assistant", "Which day?",
                question={"question": "Which day?", "options": ["Mon", "Tue"]}))
    assert msgsync.project_uncovered(host) == 1
    assert [row["text"] for row in _entries(host)] == ["Which day?"]
    assert msgsync.project_uncovered(host) == 0

    class Runtime:
        def covers(self, ws_id):
            return ws_id == str(ws.id)

    write(_line("2026-11-22T10:01:00Z", "user", "Mon"))
    monkeypatch.setattr("klanker.wssync._runtime", lambda: Runtime())
    assert msgsync.project_uncovered(host) == 0

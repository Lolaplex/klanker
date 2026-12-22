"""Live cross-device run routing and projection identity regressions."""

from __future__ import annotations

import io
import json

import pytest

from klanker import remote_dispatch as rd
from klanker import wssync


class _Headers(dict):
    def get(self, key, default=None):
        for existing, value in self.items():
            if existing.lower() == key.lower():
                return value
        return default


class _Handler:
    def __init__(self, headers=None):
        self.headers = _Headers(headers or {})
        self.status = None
        self.json_body = None
        self.wfile = io.BytesIO()
        self.sent_headers = {}

    def _write_json(self, payload, status):
        self.status = status
        self.json_body = payload

    def send_response(self, status):
        self.status = status

    def send_header(self, key, value):
        self.sent_headers[key] = value

    def end_headers(self):
        pass


@pytest.fixture
def clean_held():
    rd._HELD.clear()
    yield
    rd._HELD.clear()


def test_active_lease_matches_workspace_wide_uid_lease(clean_held, monkeypatch):
    monkeypatch.setattr(rd, "_hub_lease_snapshot", lambda: [
        {"ws": "w1", "session": "uidlease:u_owner0001",
         "holder": "dev-exec", "run_id": "run-live", "expires_in": 30},
    ])
    monkeypatch.setattr(rd, "_ws_obj", lambda _ws: None)

    row = rd._active_lease("w1", "ses_random continuum")
    assert row["holder"] == "dev-exec"
    assert row["run_id"] == "run-live"
    assert row["session"] == "uidlease:u_owner0001"


def test_stream_query_uses_lease_aware_routing(clean_held, monkeypatch):
    monkeypatch.setattr(rd, "_active_lease", lambda ws, session: {
        "ws": ws, "session": "uidlease:u_owner0001",
        "holder": "dev-exec", "run_id": "run-live",
    })
    monkeypatch.setattr(rd, "_own_device_ids", lambda: {"dev-me"})
    monkeypatch.setattr(rd, "_hub_rows", lambda: {})
    monkeypatch.setattr(rd, "_session_state", lambda session, ws: {
        "host": "", "branch": "", "repo": "", "wip_unpushed": False,
    })

    handler = _Handler({"Accept": "text/event-stream"})
    assert rd.remote_query_dispatch(
        handler,
        "/v1/runs/stream",
        {"session": "ses_random", "workspace": "w1", "run": "run-live"},
    ) is True
    assert handler.status == 503
    assert handler.json_body["error"] == "host_offline"
    assert handler.json_body["bound_host"] == "dev-exec"


class _FakeWs:
    def __init__(self, root, ws_id="w1"):
        self.dir = root
        self.id = ws_id
        self.execution = {}
        self.sync_policy = "local"

    def is_syncable(self):
        return False

    def allows_device(self, _device):
        return False


def test_turn_start_wakes_sync_runtime(clean_held, monkeypatch, tmp_path):
    rt = wssync.SyncRuntime()
    wssync._set_runtime(rt)
    try:
        monkeypatch.setattr(rd, "_hub_rows", lambda: {})
        monkeypatch.setattr(rd, "_own_device_ids", lambda: {"dev-me"})
        monkeypatch.setattr(rd, "_ws_obj", lambda _ws: _FakeWs(tmp_path))
        monkeypatch.setattr(rd, "_inject_workdir", lambda body, ws, session: None)

        from agents_relay.leases import hub_leases

        book = hub_leases()
        for row in list(book.snapshot()):
            book.release(row["ws"], row["session"], row["holder"],
                         int(row.get("fence") or 0))

        assert not rt._dirty.is_set()
        assert rd.turn_lease_guard(
            _Handler(),
            {"session": "s-live", "workspace": "w1", "run": "run-live"},
            {},
        ) is None
        assert rt._dirty.is_set()
    finally:
        rd._release("w1", "s-live")
        wssync._set_runtime(None)


def test_msgsync_preserves_trace_event_id(tmp_path):
    from agents_store import connect
    from agents_traces.models import TraceEvent

    from klanker.msgsync import ensure_domain, message_entity, project_event

    conn = connect(tmp_path / "store.db", check_same_thread=False)
    try:
        ensure_domain(conn)
        ev = TraceEvent(
            ts="2026-12-22T12:00:00Z",
            session="ses-live",
            type="message",
            event_id="evt-live-1",
            metadata={"role": "user", "content": "hello"},
        )
        assert project_event(conn, "nodeA", ev, traces_dir=tmp_path, ws_id="w1") == "projected"
        entity = message_entity(
            "ses-live", "2026-12-22T12:00:00Z", "user", "hello")
        row = conn.execute(
            "SELECT v FROM v_current WHERE e = ? AND a = 'msg:event_id'",
            (entity,)).fetchone()
        assert row is not None
        assert json.loads(json.dumps(row[0])) == "evt-live-1"
    finally:
        conn.close()

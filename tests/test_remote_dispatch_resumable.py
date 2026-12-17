"""Resumable lease conflicts and symmetric remote session reads."""
import io
import json
import time

import pytest

from klanker import remote_dispatch as rd


class _Headers(dict):
    def get(self, key, default=None):
        for k, v in self.items():
            if k.lower() == key.lower():
                return v
        return default


class _Handler:
    def __init__(self, headers=None):
        self.headers = _Headers(headers or {})
        self.status = None
        self.json_body = None
        self.sent_headers = {}
        self.wfile = io.BytesIO()

    def _write_json(self, payload, status):
        self.status = status
        self.json_body = payload

    def send_response(self, status):
        self.status = status

    def send_header(self, key, value):
        self.sent_headers[key] = value

    def end_headers(self):
        pass


class _FakeWs:
    def __init__(self, root):
        self.dir = root
        self.id = "w1"
        self.execution = {}
        self.sync_policy = "synced"
        self.sync_hosts = ("dev-b",)

    def is_syncable(self):
        return True

    def allows_device(self, _device):
        return True


@pytest.fixture
def clean_held():
    rd._HELD.clear()
    yield
    rd._HELD.clear()


def test_lease_conflict_from_hub_book_carries_resume_coordinates(clean_held, monkeypatch, tmp_path):
    monkeypatch.setattr(rd, "_hub_rows", lambda: {})
    monkeypatch.setattr(rd, "_own_device_ids", lambda: {"dev-me"})
    monkeypatch.setattr(rd, "_ws_obj", lambda _w: _FakeWs(tmp_path))
    monkeypatch.setattr(rd, "_inject_workdir", lambda *_a: None)
    from agents_relay.leases import hub_leases

    book = hub_leases()
    for row in list(book.snapshot()):
        book.release(row["ws"], row["session"], row["holder"], int(row.get("fence") or 0))
    book.acquire("w1", "s-busy", "dev-other", "run-active-1", ttl=45)

    out = rd.turn_lease_guard(
        _Handler(), {"session": "s-busy", "workspace": "w1", "run": "run-new"}, {})
    assert out["status"] == 409
    assert out["error"] == "lease_held"
    assert out["holder"] == "dev-other"
    assert out["holder_host"] == "dev-other"
    assert out["run_id"] == "run-active-1"
    assert out["active_run_id"] == "run-active-1"


def test_lockfile_conflict_carries_resume_coordinates(clean_held, monkeypatch, tmp_path):
    monkeypatch.setattr(rd, "_hub_rows", lambda: {"h": {"hub_url": "http://127.0.0.1:1", "device_id": "dev-me"}})
    monkeypatch.setattr(rd, "_own_device_ids", lambda: {"dev-me"})
    monkeypatch.setattr(rd, "_ws_obj", lambda _w: _FakeWs(tmp_path))
    monkeypatch.setattr(rd, "_inject_workdir", lambda *_a: None)
    monkeypatch.setattr(rd, "_hub_lease_call", lambda *_a, **_k: {})
    lockdir = tmp_path / "run"
    lockdir.mkdir()
    (lockdir / "session-s-lock.lock").write_text(json.dumps({
        "holder": "dev-other", "run_id": "run-lock-1",
        "ts": time.time(), "ttl": 45,
    }), encoding="utf-8")

    out = rd.turn_lease_guard(
        _Handler(), {"session": "s-lock", "workspace": "w1", "run": "run-new"}, {})
    assert out["status"] == 409
    assert out["holder_host"] == "dev-other"
    assert out["active_run_id"] == "run-lock-1"


def _channel_route(monkeypatch, connected="dev-b"):
    seen = {}

    class _Hub:
        def is_connected(self, device):
            return device == connected

        def rpc_call(self, device_id, kind, req, timeout_sec=0):
            seen["device_id"] = device_id
            seen["req"] = req["req"]
            yield {"status": 200, "content_type": "application/json",
                   "body": json.dumps({"ok": True})}

    import agents_relay.channel as channel_mod
    monkeypatch.setattr(channel_mod, "hub", lambda: _Hub())
    return seen


def test_runs_active_routes_to_active_lease_holder(clean_held, monkeypatch, tmp_path):
    monkeypatch.setattr(rd, "_own_device_ids", lambda: {"dev-me"})
    monkeypatch.setattr(rd, "_session_state", lambda _s, _w: {"host": "", "wip_unpushed": False})
    monkeypatch.setattr(rd, "_ws_obj", lambda _w: _FakeWs(tmp_path))
    monkeypatch.setattr(rd, "_active_lease", lambda _w, _s: {
        "holder": "dev-b", "run_id": "run-live", "ws": "w1", "session": "s1"})
    seen = _channel_route(monkeypatch, "dev-b")

    h = _Handler()
    assert rd.remote_query_dispatch(
        h, "/v1/runs/active", {"session": "s1", "workspace": "w1"}) is True
    assert seen["device_id"] == "dev-b"
    assert seen["req"]["method"] == "GET"
    assert seen["req"]["path"].startswith("/v1/runs/active?")
    assert "session=s1" in seen["req"]["path"]
    assert h.status == 200


@pytest.mark.parametrize("path", [
    "/v1/workspaces/w1/personas/p1/sessions/s1",
    "/v1/workspaces/w1/sessions/s1/export",
])
def test_session_reads_route_to_bound_host_on_local_miss(clean_held, monkeypatch, tmp_path, path):
    monkeypatch.setattr(rd, "_own_device_ids", lambda: {"dev-me"})
    monkeypatch.setattr(rd, "_session_state", lambda _s, _w: {"host": "dev-b", "wip_unpushed": False})
    monkeypatch.setattr(rd, "_ws_obj", lambda _w: _FakeWs(tmp_path / "missing-ws"))
    monkeypatch.setattr(rd, "_active_lease", lambda _w, _s: {})
    monkeypatch.setattr(rd, "_local_session_read_hit", lambda *_a, **_k: False)
    seen = _channel_route(monkeypatch, "dev-b")

    h = _Handler()
    assert rd.remote_query_dispatch(h, path, {}) is True
    assert seen["device_id"] == "dev-b"
    assert seen["req"]["method"] == "GET"
    assert seen["req"]["path"].startswith(path + "?")
    assert "session=s1" in seen["req"]["path"]
    assert "workspace=w1" in seen["req"]["path"]
    assert h.status == 200


def test_session_read_local_hit_stays_local(monkeypatch, tmp_path):
    monkeypatch.setattr(rd, "_own_device_ids", lambda: {"dev-me"})
    monkeypatch.setattr(rd, "_session_state", lambda _s, _w: {"host": "dev-b", "wip_unpushed": False})
    monkeypatch.setattr(rd, "_ws_obj", lambda _w: _FakeWs(tmp_path))
    monkeypatch.setattr(rd, "_local_session_read_hit", lambda *_a, **_k: True)
    h = _Handler()
    assert rd.remote_query_dispatch(
        h, "/v1/workspaces/w1/personas/p1/sessions/s1", {}) is False
    assert h.status is None

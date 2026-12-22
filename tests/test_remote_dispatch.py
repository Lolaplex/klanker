"""remote turn dispatch, run leases, and approval mirroring (klanker#148)."""
import io
import json
import subprocess
import urllib.error
import urllib.request

import pytest

from klanker import remote_dispatch as rd
from klanker import wssync


class _Headers(dict):
    def get(self, k, default=None):  # case-insensitive
        for key, v in self.items():
            if key.lower() == k.lower():
                return v
        return default


class _Handler:
    """Minimal relay-handler fake: records status + body."""

    def __init__(self, headers=None):
        self.headers = _Headers(headers or {})
        self.status = None
        self.sent_headers = {}
        self.wfile = io.BytesIO()
        self.json_body = None

    def _write_json(self, payload, status):
        self.status = status
        self.json_body = payload

    def send_response(self, status):
        self.status = status

    def send_header(self, k, v):
        self.sent_headers[k] = v

    def end_headers(self):
        pass


@pytest.fixture
def local_env(monkeypatch):
    """No session binding, no hubs, this device = 'self'."""
    monkeypatch.setattr(rd, "_session_state",
                        lambda s, w: {"host": "", "branch": "",
                                      "repo": "", "wip_unpushed": False})
    monkeypatch.setattr(rd, "_own_device_ids", lambda: {"self"})
    monkeypatch.setattr(rd, "_hub_rows", lambda: {})
    return monkeypatch


def test_dispatch_unbound_session_runs_local(local_env):
    h = _Handler()
    assert rd.remote_turn_dispatch(
        h, "/v1/turn", {"session": "s1", "workspace": "w1"}) is False
    assert h.status is None


def test_dispatch_bound_to_self_runs_local(local_env, monkeypatch):
    monkeypatch.setattr(rd, "_session_state",
                        lambda s, w: {"host": "self", "branch": "",
                                      "repo": "", "wip_unpushed": False})
    h = _Handler()
    assert rd.remote_turn_dispatch(
        h, "/v1/turn", {"session": "s1", "workspace": "w1"}) is False


def test_dispatch_hop_limit_refuses_loop(local_env):
    h = _Handler({"X-Klanker-Hop": "2"})
    assert rd.remote_turn_dispatch(
        h, "/v1/turn", {"session": "s1", "workspace": "w1"}) is True
    assert h.status == 508
    assert h.json_body["error"] == "dispatch_loop"


def test_dispatch_bound_unreachable_fails_loud(local_env, monkeypatch):
    monkeypatch.setattr(rd, "_session_state",
                        lambda s, w: {"host": "dev-other", "branch": "",
                                      "repo": "", "wip_unpushed": False})
    monkeypatch.setattr(rd, "_hub_rows", lambda: {})
    h = _Handler()
    assert rd.remote_turn_dispatch(
        h, "/v1/turn", {"session": "s1", "workspace": "w1"}) is True
    assert h.status == 503
    assert h.json_body["error"] == "host_offline"
    assert h.json_body["bound_host"] == "dev-other"


def test_dispatch_bound_unreachable_wip_is_409(local_env, monkeypatch):
    monkeypatch.setattr(rd, "_session_state",
                        lambda s, w: {"host": "dev-other", "branch": "",
                                      "repo": "", "wip_unpushed": True})
    h = _Handler()
    assert rd.remote_turn_dispatch(
        h, "/v1/turn", {"session": "s1", "workspace": "w1"}) is True
    assert h.status == 409
    assert h.json_body["error"] == "wip_unpushed"


def test_dispatch_bound_routes_over_channel_hub(local_env, monkeypatch):
    monkeypatch.setattr(rd, "_session_state",
                        lambda s, w: {"host": "dev-b", "branch": "",
                                      "repo": "", "wip_unpushed": False})

    class _Hub:
        def is_connected(self, dev):
            return dev == "dev-b"

        def rpc_call(self, device_id, kind, req, timeout_sec=0):
            assert device_id == "dev-b"
            assert req["req"]["x_klanker_hop"] == 1
            yield {"status": 200, "content_type": "application/json",
                   "body": json.dumps({"ok": True, "proxied": True})}

    import agents_relay.channel as ch_mod
    monkeypatch.setattr(ch_mod, "hub", lambda: _Hub())
    h = _Handler()
    assert rd.remote_turn_dispatch(
        h, "/v1/turn", {"session": "s1", "workspace": "w1"}) is True
    assert h.status == 200
    assert json.loads(h.wfile.getvalue())["proxied"] is True
    assert h.sent_headers.get("X-Klanker-Hop") == "1"


def test_dispatch_no_session_is_local(local_env):
    h = _Handler()
    assert rd.remote_turn_dispatch(h, "/v1/turn", {}) is False


class _ProxyResp:
    def __init__(self, payload=None, status=200):
        self._chunks = [json.dumps(
            payload if payload is not None else {"ok": True}).encode()]
        self.status = status
        self.headers = {"Content-Type": "application/json"}

    def read(self, *_args):
        return self._chunks.pop(0) if self._chunks else b""

    read1 = read

    def close(self):
        pass


def _capture_proxy_requests(monkeypatch, responder=None):
    reqs = []

    def fake_urlopen(req, timeout=0):
        reqs.append(req)
        if responder:
            return responder(req)
        return _ProxyResp()

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    return reqs


def _req_header(req, name: str) -> str:
    for key, value in req.headers.items():
        if key.lower() == name.lower():
            return value
    return ""


def _bind_hub_spoke(monkeypatch, bound: str, rows: dict):
    monkeypatch.setattr(rd, "_session_state",
                        lambda s, w: {"host": bound, "branch": "",
                                      "repo": "", "wip_unpushed": False})
    monkeypatch.setattr(rd, "_hub_rows", lambda: rows)
    import agents_relay.channel_client as cc
    monkeypatch.setattr(cc, "hub_token", lambda _hub: "tok")

    class _NoChannelHub:
        def is_connected(self, _device):
            return False

    import agents_relay.channel as ch_mod
    monkeypatch.setattr(ch_mod, "hub", lambda: _NoChannelHub())


def test_dispatch_bound_to_hub_posts_directly_and_prefers_that_hub(
        local_env, monkeypatch):
    rows = {
        "hub_other": {"hub_url": "http://hub-other.example",
                      "device_id": "dev-me"},
        "host_hub": {"hub_url": "http://hub-target.example",
                     "device_id": "dev-me"},
    }
    _bind_hub_spoke(monkeypatch, "host_hub", rows)
    reqs = _capture_proxy_requests(monkeypatch)
    h = _Handler({"Accept": "application/json"})
    assert rd.remote_turn_dispatch(
        h, "/v1/chat/stream",
        {"session": "s1", "workspace": "w1", "text": "hi"}) is True
    assert len(reqs) == 1
    req = reqs[0]
    assert req.full_url == "http://hub-target.example/v1/chat/stream"
    assert "/v1/remote/" not in req.full_url
    assert req.get_method() == "POST"
    assert _req_header(req, "Authorization") == "Bearer tok"
    assert _req_header(req, "X-Device-Id") == "dev-me"
    assert _req_header(req, "X-Klanker-Hop") == "1"
    assert json.loads(req.data.decode())["text"] == "hi"
    assert h.status == 200


def test_query_bound_to_hub_gets_direct_stream(local_env, monkeypatch):
    rows = {"host_hub": {"hub_url": "http://hub-target.example",
                         "device_id": "dev-me"}}
    _bind_hub_spoke(monkeypatch, "host_hub", rows)
    reqs = _capture_proxy_requests(monkeypatch)
    h = _Handler({"Accept": "text/event-stream"})
    assert rd.remote_query_dispatch(
        h, "/v1/runs/stream",
        {"session": "s1", "workspace": "w1", "run": "r1"}) is True
    proxy_reqs = [r for r in reqs if "/v1/hub/leases" not in r.full_url]
    assert len(proxy_reqs) == 1
    req = proxy_reqs[0]
    assert req.full_url.startswith(
        "http://hub-target.example/v1/runs/stream?")
    assert "/v1/remote/" not in req.full_url
    assert "session=s1" in req.full_url
    assert "workspace=w1" in req.full_url
    assert "run=r1" in req.full_url
    assert req.get_method() == "GET"
    assert _req_header(req, "Authorization") == "Bearer tok"
    assert _req_header(req, "X-Device-Id") == "dev-me"
    assert _req_header(req, "X-Klanker-Hop") == "1"
    assert h.status == 200


def test_dispatch_bound_to_other_spoke_uses_remote_proxy(
        local_env, monkeypatch):
    rows = {"host_hub": {"hub_url": "http://hub-target.example",
                         "device_id": "dev-me"}}
    _bind_hub_spoke(monkeypatch, "dev-other-spoke", rows)
    reqs = _capture_proxy_requests(monkeypatch)
    h = _Handler({"Accept": "application/json"})
    assert rd.remote_turn_dispatch(
        h, "/v1/chat/stream",
        {"session": "s1", "workspace": "w1", "text": "hi"}) is True
    assert len(reqs) == 1
    assert reqs[0].full_url == (
        "http://hub-target.example/v1/remote/dev-other-spoke"
        "/v1/chat/stream")


def test_dispatch_unknown_remote_falls_through_to_next_hub(
        local_env, monkeypatch):
    rows = {
        "hub_one": {"hub_url": "http://hub-one.example",
                    "device_id": "dev-me"},
        "hub_two": {"hub_url": "http://hub-two.example",
                    "device_id": "dev-me"},
    }
    _bind_hub_spoke(monkeypatch, "dev-other-spoke", rows)

    def responder(req):
        if "hub-one" in req.full_url:
            raise urllib.error.HTTPError(
                req.full_url, 404, "missing", None,
                io.BytesIO(b'{"error":"unknown remote: dev-other-spoke"}'))
        return _ProxyResp()

    reqs = _capture_proxy_requests(monkeypatch, responder)
    h = _Handler({"Accept": "application/json"})
    assert rd.remote_turn_dispatch(
        h, "/v1/chat/stream",
        {"session": "s1", "workspace": "w1", "text": "hi"}) is True
    assert [req.full_url for req in reqs] == [
        "http://hub-one.example/v1/remote/dev-other-spoke/v1/chat/stream",
        "http://hub-two.example/v1/remote/dev-other-spoke/v1/chat/stream",
    ]
    assert h.status == 200


def test_dispatch_replays_unknown_remote_when_no_hub_owns_spoke(
        local_env, monkeypatch):
    rows = {
        "hub_one": {"hub_url": "http://hub-one.example",
                    "device_id": "dev-me"},
        "hub_two": {"hub_url": "http://hub-two.example",
                    "device_id": "dev-me"},
    }
    _bind_hub_spoke(monkeypatch, "dev-other-spoke", rows)

    def responder(req):
        raise urllib.error.HTTPError(
            req.full_url, 404, "missing", None,
            io.BytesIO(b'{"error":"unknown remote: dev-other-spoke"}'))

    reqs = _capture_proxy_requests(monkeypatch, responder)
    h = _Handler({"Accept": "application/json"})
    assert rd.remote_turn_dispatch(
        h, "/v1/chat/stream",
        {"session": "s1", "workspace": "w1", "text": "hi"}) is True
    assert len(reqs) == 2
    assert h.status == 404
    assert b"unknown remote: dev-other-spoke" in h.wfile.getvalue()


class _DeviceHandler(_Handler):
    def __init__(self, headers=None, *, device_id="dev-guest"):
        super().__init__(headers)
        self._device_id = device_id

    def _auth_ctx(self):
        return {"kind": "device", "device_id": self._device_id,
                "role": "ws_member"}


def _actor_ws(monkeypatch, tmp_path):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from agents_workspace.members import write_members

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws = host.create("w1")
    write_members(ws, [
        {"id": "dev-guest", "role": "member", "user_id": "u_guest0000001"},
    ])
    return ws


def test_channel_dispatch_forwards_resolved_actor_and_strips_client_claim(
        local_env, monkeypatch, tmp_path):
    _actor_ws(monkeypatch, tmp_path)
    monkeypatch.setattr(rd, "_session_state",
                        lambda s, w: {"host": "dev-b", "branch": "",
                                      "repo": "", "wip_unpushed": False})
    seen = {}

    class _Hub:
        def is_connected(self, dev):
            return dev == "dev-b"

        def rpc_call(self, device_id, kind, req, timeout_sec=0):
            seen.update(req["req"])
            yield {"status": 200, "content_type": "application/json",
                   "body": json.dumps({"ok": True})}

    import agents_relay.channel as ch_mod
    monkeypatch.setattr(ch_mod, "hub", lambda: _Hub())
    h = _DeviceHandler()
    assert rd.remote_turn_dispatch(
        h, "/v1/turn",
        {"session": "s1", "workspace": "w1",
         "actor": {"provider": "discord", "subject": "123",
                   "uid": "u_attacker000", "member_id": "dev-owner"},
         "text": "hi"}) is True
    assert seen["caller_actor"] == "u_guest0000001"
    import base64

    body = json.loads(base64.b64decode(seen["body_b64"]).decode())
    assert body["actor"]["uid"] == "u_guest0000001"
    assert body["actor"]["member_id"] == "dev-guest"
    assert body["actor"]["provider"] == "discord"
    assert body["actor"]["subject"] == "123"


def test_spoke_dispatch_forwards_actor_header_and_rewritten_body(
        local_env, monkeypatch, tmp_path):
    _actor_ws(monkeypatch, tmp_path)
    rows = {"host_hub": {"hub_url": "http://hub-target.example",
                         "device_id": "dev-me"}}
    _bind_hub_spoke(monkeypatch, "dev-other-spoke", rows)
    reqs = _capture_proxy_requests(monkeypatch)
    h = _DeviceHandler({"Accept": "application/json"})
    assert rd.remote_turn_dispatch(
        h, "/v1/chat/stream",
        {"session": "s1", "workspace": "w1",
         "actor": {"provider": "web", "uid": "u_attacker000"},
         "text": "hi"}) is True
    req = reqs[0]
    assert _req_header(req, "X-Caller-Actor") == "u_guest0000001"
    body = json.loads(req.data.decode())
    assert body["actor"]["uid"] == "u_guest0000001"
    assert body["actor"]["member_id"] == "dev-guest"
    assert body["actor"]["provider"] == "web"


def test_resolve_request_actor_direct_claims_are_erased_but_hop_claims_survive(
        monkeypatch, tmp_path):
    ws = _actor_ws(monkeypatch, tmp_path)
    from klanker.actorplane import resolve_request_actor

    direct = _DeviceHandler()
    assert resolve_request_actor(
        ws, direct,
        fallback_actor={"uid": "u_attacker000", "member_id": "dev-owner"}) == {
        "member_id": "dev-guest", "uid": "u_guest0000001"}

    class _AdminHandler(_Handler):
        def _auth_ctx(self):
            return {"kind": "admin", "device_id": "", "role": ""}

    forwarded = _AdminHandler({
        "X-Klanker-Hop": "1",
        "X-Caller-Actor": "u_guest0000001",
    })
    assert resolve_request_actor(
        ws, forwarded,
        fallback_actor={"uid": "u_guest0000001", "member_id": "dev-guest"}) == {
        "member_id": "dev-guest", "uid": "u_guest0000001"}

    malicious_direct = _Handler()
    assert resolve_request_actor(
        ws, malicious_direct,
        fallback_actor={"uid": "u_guest0000001", "member_id": "dev-guest"}) == {}

    spoofed_member_hop = _DeviceHandler({
        "X-Klanker-Hop": "1",
        "X-Caller-Actor": "u_attacker000",
    })
    assert resolve_request_actor(
        ws, spoofed_member_hop,
        fallback_actor={"uid": "u_attacker000", "member_id": "dev-owner"}) == {
        "member_id": "dev-guest", "uid": "u_guest0000001"}

    malformed_forward = _AdminHandler({
        "X-Klanker-Hop": "1",
        "X-Caller-Actor": "bad id",
    })
    assert resolve_request_actor(
        ws, malformed_forward,
        fallback_actor={"uid": "u_guest0000001", "member_id": "dev-guest"}) == {}
    contradictory_forward = _AdminHandler({
        "X-Klanker-Hop": "1",
        "X-Caller-Actor": "u_guest0000001",
    })
    assert resolve_request_actor(
        ws, contradictory_forward,
        fallback_actor={"uid": "u_other00000001", "member_id": "dev-guest"}) == {}


# -- leases -----------------------------------------------------------------

@pytest.fixture
def clean_held(monkeypatch):
    rd._HELD.clear()
    yield
    rd._HELD.clear()


def test_lease_guard_hub_mode_acquire_and_contend(
        clean_held, monkeypatch, tmp_path):
    """No hubs.json -> in-process LeaseBook; second acquire contends."""
    monkeypatch.setattr(rd, "_hub_rows", lambda: {})
    monkeypatch.setattr(rd, "_own_device_ids", lambda: {"dev-me"})
    monkeypatch.setattr(rd, "_ws_obj", lambda w: _FakeWs(tmp_path))
    monkeypatch.setattr(rd, "_inject_workdir",
                        lambda b, w, s: None)
    from agents_relay.leases import hub_leases

    book = hub_leases()
    for s in list(book.snapshot()):
        book.release(s["ws"], s["session"], s["holder"],
                     int(s.get("fence") or 0))
    h = _Handler()
    out = rd.turn_lease_guard(
        h, {"session": "s1", "workspace": "w1", "run": "r1"}, {})
    assert out is None
    assert ("w1", "s1") in rd._HELD
    # a FOREIGN holder (other process/device) contends on (w1, s2)
    book.acquire("w1", "s2", "dev-other", "r0",
                 ttl=rd._lease_ttl("w1"))
    out = rd.turn_lease_guard(
        h, {"session": "s2", "workspace": "w1", "run": "r2"}, {})
    assert out is not None
    assert out["error"] == "lease_held"
    assert out["status"] == 409
    # release frees it
    rd.turn_lease_release({"session": "s1", "workspace": "w1"}, {})
    assert ("w1", "s1") not in rd._HELD
    out = rd.turn_lease_guard(
        h, {"session": "s1", "workspace": "w1", "run": "r3"}, {})
    assert out is None


class _FakeWs:
    def __init__(self, root, ws_id="w1"):
        self.dir = root
        self.id = ws_id
        self.execution = {}

    def is_syncable(self):
        return False

    def allows_device(self, d):
        return False


def test_lease_guard_no_session_is_noop(clean_held):
    assert rd.turn_lease_guard(_Handler(), {}, {}) is None


def test_lease_guard_spoke_offline_falls_back_to_lockfile(
        clean_held, monkeypatch, tmp_path):
    """Spoke with dead hub -> ws-local lockfile, never a double-run."""
    monkeypatch.setattr(
        rd, "_hub_rows",
        lambda: {"h": {"hub_url": "http://127.0.0.1:1",
                       "device_id": "dev-me"}})
    monkeypatch.setattr(rd, "_own_device_ids", lambda: {"dev-me"})
    monkeypatch.setattr(rd, "_ws_obj", lambda w: _FakeWs(tmp_path))
    monkeypatch.setattr(rd, "_inject_workdir", lambda b, w, s: None)
    monkeypatch.setattr(rd, "_hub_lease_call",
                        lambda *a, **k: {})  # hub dead
    out = rd.turn_lease_guard(
        _Handler(), {"session": "s1", "workspace": "w1"}, {})
    assert out is None
    lock = tmp_path / "run" / "session-s1.lock"
    assert lock.is_file()
    # a fresh lock from a FOREIGN holder (other process) conflicts —
    # simulate the other process' lockfile on a different session
    import json as _json
    import time as _time

    other = tmp_path / "run" / "session-s2.lock"
    other.write_text(_json.dumps(
        {"holder": "dev-x", "ts": _time.time(), "ttl": 45.0}))
    out = rd.turn_lease_guard(
        _Handler(), {"session": "s2", "workspace": "w1"}, {})
    assert out["error"] == "lease_held"
    assert out["holder"] == "dev-x"
    # release removes the lockfile
    monkeypatch.setattr(rd, "_own_device_ids", lambda: {"dev-me"})
    rd.turn_lease_release({"session": "s1", "workspace": "w1"}, {})
    assert not lock.exists()


# -- switch_host --------------------------------------------------------------

def test_switch_host_lease_held_blocks(tmp_path, monkeypatch):
    from agents_store.db import connect

    from klanker.session import bind_session, switch_host

    conn = connect(tmp_path / "store.db")
    bind_session(conn, "s1", "dev-a")
    monkeypatch.setattr(
        "klanker.session._lease_holder_for",
        lambda ws, s: "dev-b")
    monkeypatch.setattr(
        "klanker.session._own_holder_id", lambda: "dev-a")
    res = switch_host(conn, "s1", "dev-c", ws_id="w1")
    assert res["bound"] is False
    assert res["error"] == "lease_held"
    assert res["holder"] == "dev-b"
    assert res["status"] == 409
    conn.close()


def test_switch_host_wip_unpushed_blocks_unless_forced(
        tmp_path, monkeypatch):
    from agents_store.db import connect

    from klanker.session import (bind_session, set_wip_unpushed,
                                 switch_host)

    conn = connect(tmp_path / "store.db")
    bind_session(conn, "s1", "dev-a")
    set_wip_unpushed(conn, "s1", True)
    monkeypatch.setattr(
        "klanker.session._lease_holder_for", lambda ws, s: "")
    res = switch_host(conn, "s1", "dev-b", ws_id="w1")
    assert res["bound"] is False
    assert res["error"] == "wip_unpushed"
    res = switch_host(conn, "s1", "dev-b", ws_id="w1", force=True)
    assert res["bound"] is True
    conn.close()


def test_switch_host_rebinds_clean_session(tmp_path, monkeypatch):
    from agents_store.db import connect

    from klanker.session import (bind_session, session_view,
                                 switch_host)

    conn = connect(tmp_path / "store.db")
    bind_session(conn, "s1", "dev-a")
    monkeypatch.setattr(
        "klanker.session._lease_holder_for", lambda ws, s: "")
    res = switch_host(conn, "s1", "dev-b", ws_id="w1")
    assert res["bound"] is True
    assert session_view(conn, "s1")["host"] == "dev-b"
    conn.close()


# -- approval mirroring -------------------------------------------------------

def test_approval_req_creates_mirror_record(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    # member ACL is covered separately (test_ws_share_acl); these tests
    # exercise the mirror mechanics with a member-shaped frame
    monkeypatch.setattr(wssync, "_ws_allows_device", lambda w, d: True)
    wssync.approval_apply(
        "approval-req",
        {"id": "ap1", "ws": "w1",
         "request": {"tool": "git", "summary": "push"}},
        device_id="dev-remote")
    from agents_relay.approvals import read_approval
    from agents_relay.config import RelayConfig

    rec = read_approval(RelayConfig.from_env(), "ap1")
    assert rec is not None
    assert rec["status"] == "pending"
    assert rec["request"]["__device"] == "dev-remote"


def test_approval_req_overwrites_spoofed_origin_device(
        tmp_path, monkeypatch):
    """The authenticated sender owns the return route; a member cannot
    mirror an ask while naming another device as the decision target."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setattr(wssync, "_ws_allows_device", lambda w, d: True)
    wssync.approval_apply(
        "approval-req",
        {"id": "ap-spoof", "ws": "w1",
         "request": {"tool": "git", "__device": "dev-victim"}},
        device_id="dev-remote")
    from agents_relay.approvals import read_approval
    from agents_relay.config import RelayConfig

    rec = read_approval(RelayConfig.from_env(), "ap-spoof")
    assert rec is not None
    assert rec["request"]["__device"] == "dev-remote"


def test_approval_res_wrong_workspace_never_decides_or_forwards(
        tmp_path, monkeypatch):
    """A decision frame is valid only for the workspace on the durable
    approval record — claiming another member ws must fail closed."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setattr(wssync, "_ws_allows_device", lambda w, d: True)
    wssync.approval_apply(
        "approval-req",
        {"id": "ap-ws", "ws": "w1", "request": {"tool": "git"}},
        device_id="dev-remote")
    sent = []

    class _Hub:
        def publish(self, dev, kind, payload):
            sent.append((dev, kind, payload))

    import agents_relay.channel as ch_mod
    monkeypatch.setattr(ch_mod, "hub", lambda: _Hub())
    wssync.approval_apply(
        "approval-res",
        {"id": "ap-ws", "status": "approved", "note": "cross-ws",
         "device": "dev-remote", "ws": "w2"},
        device_id="dev-member")
    from agents_relay.approvals import read_approval
    from agents_relay.config import RelayConfig

    rec = read_approval(RelayConfig.from_env(), "ap-ws")
    assert rec is not None
    assert rec["status"] == "pending"
    assert sent == []


def test_approval_res_records_decision_and_forwards(
        tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setattr(wssync, "_ws_allows_device", lambda w, d: True)
    wssync.approval_apply(
        "approval-req",
        {"id": "ap2", "ws": "w1", "request": {"tool": "git"}},
        device_id="dev-remote")
    sent = []

    class _Hub:
        def publish(self, dev, kind, payload):
            sent.append((dev, kind, payload))

    import agents_relay.channel as ch_mod
    monkeypatch.setattr(ch_mod, "hub", lambda: _Hub())
    wssync.approval_apply(
        "approval-res",
        {"id": "ap2", "status": "approved", "note": "ok",
         "device": "dev-remote", "ws": "w1"})
    from agents_relay.approvals import read_approval
    from agents_relay.config import RelayConfig

    rec = read_approval(RelayConfig.from_env(), "ap2")
    assert rec is not None
    assert rec["status"] == "approved"
    # res forwarded to the origin device
    assert sent == [("dev-remote", "approval-res",
                     {"id": "ap2", "status": "approved", "note": "ok",
                      "device": "dev-remote", "ws": "w1"})]


def test_approval_mirror_apply_never_echoes(tmp_path, monkeypatch):
    """A mirror-applied pending must not re-fire on_pending_fn."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setattr(wssync, "_ws_allows_device", lambda w, d: True)
    fired = []
    import agents_relay.approvals as appr

    old = appr.on_pending_fn
    appr.on_pending_fn = lambda rec: fired.append(rec.get("id"))
    try:
        wssync.approval_apply(
            "approval-req",
            {"id": "ap3", "ws": "w1", "request": {"tool": "t"}},
            device_id="dev-r")
    finally:
        appr.on_pending_fn = old
    assert fired == []


# -- session workdir materialization -----------------------------------------

def _git(repo, *args):
    return subprocess.run(["git", "-C", str(repo), *args],
                          capture_output=True, text=True, check=True)


def _init_repo(path):
    path.mkdir()
    _git(path, "init", "-b", "main")
    _git(path, "config", "user.email", "t@t")
    _git(path, "config", "user.name", "t")
    (path / "f.txt").write_text("v1", encoding="utf-8")
    _git(path, "add", "-A")
    _git(path, "commit", "-m", "init")


def test_inject_workdir_fetches_then_materializes_session_worktree(
        tmp_path, monkeypatch):
    """A synced binding may reach the executor before the switch prepare
    RPC. Injection must fetch and ensure the worktree itself — never run
    a coding turn in the workspace root because the tree was absent."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setenv("KLANKER_WORKTREE_DIR", str(tmp_path / "wts"))
    from agents_store.db import connect
    from agents_workspace import Host

    from klanker import session as session_mod
    from klanker.session import bind_session, session_branch

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws = host.create("w1")
    repo = tmp_path / "repo"
    _init_repo(repo)
    _git(repo, "remote", "add", "origin", str(tmp_path / "remote.git"))
    rd.write_host_path("w1", "repo", str(repo))
    conn = connect(ws.dir / "store.db")
    bind_session(conn, "sess1", "dev-me", branch=session_branch("sess1"),
                 repo="repo")
    conn.close()

    events = []
    real_git_ok = session_mod._git_ok
    real_ensure = session_mod.ensure_worktree

    def spy_git_ok(repo_path, *args, **kw):
        if args and args[0] == "fetch":
            events.append("fetch")
            return True
        return real_git_ok(repo_path, *args, **kw)

    def spy_ensure(repo_path, session_id, **kw):
        events.append("ensure")
        return real_ensure(repo_path, session_id, **kw)

    monkeypatch.setattr(session_mod, "_git_ok", spy_git_ok)
    monkeypatch.setattr(session_mod, "ensure_worktree", spy_ensure)
    body = {"session": "sess1", "workspace": "w1"}
    assert rd._inject_workdir(body, ws, "sess1") is None
    assert events == ["fetch", "ensure"]
    assert body["workdir"]
    assert session_mod.find_worktree(repo, session_branch("sess1")) is not None


def test_lease_guard_releases_when_workdir_injection_fails(
        clean_held, monkeypatch, tmp_path):
    """The lease is acquired before materialization; a materialization
    refusal must not strand the (ws, session) lease behind its 503."""
    monkeypatch.setattr(rd, "_hub_rows", lambda: {})
    monkeypatch.setattr(rd, "_own_device_ids", lambda: {"dev-me"})
    monkeypatch.setattr(rd, "_ws_obj", lambda w: _FakeWs(tmp_path))
    conflict = {"ok": False, "error": "worktree_unavailable",
                "status": 503}
    monkeypatch.setattr(rd, "_inject_workdir", lambda b, w, s: conflict)
    from agents_relay.leases import hub_leases

    book = hub_leases()
    for row in list(book.snapshot()):
        book.release(row["ws"], row["session"], row["holder"],
                     int(row.get("fence") or 0))
    out = rd.turn_lease_guard(
        _Handler(), {"session": "s-worktree", "workspace": "w1"}, {})
    assert out == conflict
    assert ("w1", "s-worktree") not in rd._HELD
    monkeypatch.setattr(rd, "_inject_workdir", lambda b, w, s: None)
    assert rd.turn_lease_guard(
        _Handler(), {"session": "s-worktree", "workspace": "w1"}, {}) is None
    rd.turn_lease_release({"session": "s-worktree", "workspace": "w1"}, {})


def test_inject_worktree_failure_is_loud(tmp_path, monkeypatch):
    """Failure to materialize returns a 503 conflict payload instead of
    silently falling through to the wrong cwd."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_store.db import connect
    from agents_workspace import Host

    from klanker import session as session_mod
    from klanker.session import bind_session, session_branch

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws = host.create("w1")
    repo = tmp_path / "repo"
    _init_repo(repo)
    rd.write_host_path("w1", "repo", str(repo))
    conn = connect(ws.dir / "store.db")
    bind_session(conn, "sess2", "dev-me", branch=session_branch("sess2"),
                 repo="repo")
    conn.close()
    monkeypatch.setattr(
        session_mod, "ensure_worktree",
        lambda *a, **k: (_ for _ in ()).throw(RuntimeError("git refused")))
    out = rd._inject_workdir({}, ws, "sess2")
    assert out is not None
    assert out["error"] == "worktree_unavailable"
    assert out["status"] == 503
    assert "git refused" in out["detail"]


# -- sync notify on turn completion (klanker#184) ----------------------------

@pytest.fixture
def sync_runtime():
    """Install a real SyncRuntime as the process-global one; restore after."""
    rt = wssync.SyncRuntime()
    wssync._set_runtime(rt)
    try:
        yield rt
    finally:
        wssync._set_runtime(None)


def test_run_done_release_wakes_sync_runtime(clean_held, sync_runtime):
    """A finished turn must not wait 60s for projection + drain: releasing
    its lease kicks the sync runtime inside the debounce window."""
    rt = sync_runtime
    assert not rt._dirty.is_set()
    rd.run_done_release(
        "run-1", {"meta": {"workspace": "w1", "session": "s1"}})
    assert rt._dirty.is_set()


def test_turn_lease_release_wakes_sync_runtime(clean_held, sync_runtime):
    rt = sync_runtime
    rd.turn_lease_release({"session": "s1", "workspace": "w1"}, {})
    assert rt._dirty.is_set()


def test_run_done_release_without_workspace_skips_notify(
        clean_held, sync_runtime):
    """The notify hook is workspace-scoped — an unscoped run completion
    must not fabricate a drain wake (spec: `if rt is not None and ws_id`)."""
    rt = sync_runtime
    rd.run_done_release("run-2", {"meta": {"workspace": "", "session": "s1"}})
    assert not rt._dirty.is_set()


def test_run_done_release_survives_broken_runtime(
        clean_held, monkeypatch):
    """Lease release is never broken by a failing sync runtime."""

    class _Exploding:
        def notify(self, ws_id=""):
            raise RuntimeError("sync exploded")

    wssync._set_runtime(_Exploding())
    try:
        # must not raise even though notify blows up
        rd.run_done_release(
            "run-3", {"meta": {"workspace": "w1", "session": "s1"}})
    finally:
        wssync._set_runtime(None)


# -- w20b: caller_role forwarding -----------------------------------------


class _RoleHandler(_Handler):
    def __init__(self, headers=None, role=""):
        super().__init__(headers)
        self._role = role

    def _auth_ctx(self):
        return {"role": self._role} if self._role else {}


def test_proxy_channel_forwards_caller_role(local_env, monkeypatch):
    """Hub -> spoke RPC carries the original caller role so the target
    spoke enforces guest_execution_allowed — a ws_member turn must not
    launder into host execution by crossing the hub (klanker w20b)."""
    monkeypatch.setattr(rd, "_session_state",
                        lambda s, w: {"host": "dev-b", "branch": "",
                                      "repo": "", "wip_unpushed": False})
    seen = {}

    class _Hub:
        def is_connected(self, dev):
            return dev == "dev-b"

        def rpc_call(self, device_id, kind, req, timeout_sec=0):
            seen["caller_role"] = req["req"].get("caller_role")
            yield {"status": 200, "content_type": "application/json",
                   "body": json.dumps({"ok": True})}

    import agents_relay.channel as ch_mod
    monkeypatch.setattr(ch_mod, "hub", lambda: _Hub())
    h = _RoleHandler(role="ws_member")
    assert rd.remote_turn_dispatch(
        h, "/v1/turn", {"session": "s1", "workspace": "w1"}) is True
    assert seen["caller_role"] == "ws_member"


def test_proxy_channel_admin_caller_role_empty(local_env, monkeypatch):
    monkeypatch.setattr(rd, "_session_state",
                        lambda s, w: {"host": "dev-b", "branch": "",
                                      "repo": "", "wip_unpushed": False})
    seen = {}

    class _Hub:
        def is_connected(self, dev):
            return dev == "dev-b"

        def rpc_call(self, device_id, kind, req, timeout_sec=0):
            seen["caller_role"] = req["req"].get("caller_role")
            yield {"status": 200, "content_type": "application/json",
                   "body": json.dumps({"ok": True})}

    import agents_relay.channel as ch_mod
    monkeypatch.setattr(ch_mod, "hub", lambda: _Hub())
    h = _RoleHandler()  # no _auth_ctx role: admin/cookie caller
    assert rd.remote_turn_dispatch(
        h, "/v1/turn", {"session": "s1", "workspace": "w1"}) is True
    assert seen["caller_role"] == ""


def test_proxy_spoke_forwards_x_caller_role_header(local_env, monkeypatch):
    """Spoke -> hub HTTP proxy carries X-Caller-Role: the hub-side auth
    ctx only ever sees this device's host-role credential, so without
    the header a guest turn would re-dispatch as host (klanker w20b)."""
    rows = {"host_hub": {"hub_url": "http://hub-target.example",
                         "device_id": "dev-me"}}
    _bind_hub_spoke(monkeypatch, "host_hub", rows)
    reqs = _capture_proxy_requests(monkeypatch)
    h = _RoleHandler({"Accept": "application/json"}, role="ws_member")
    assert rd.remote_turn_dispatch(
        h, "/v1/chat/stream",
        {"session": "s1", "workspace": "w1", "text": "hi"}) is True
    assert len(reqs) == 1
    assert _req_header(reqs[0], "X-Caller-Role") == "ws_member"


def test_caller_role_missing_auth_ctx_is_empty(local_env):
    h = _Handler()  # no _auth_ctx attribute at all
    assert rd._caller_role(h) == ""


def test_caller_role_narrows_from_x_caller_role_header_only(local_env):
    """Spoke -> hub -> spoke hops preserve ws_member via X-Caller-Role,
    while a ws_member caller can never widen itself via the header."""
    narrowed = _RoleHandler({"X-Caller-Role": "ws_member"}, role="host")
    assert rd._caller_role(narrowed) == "ws_member"
    not_widened = _RoleHandler({"X-Caller-Role": "host"}, role="ws_member")
    assert rd._caller_role(not_widened) == "ws_member"


def _shared_actor_ws(monkeypatch, tmp_path, uid="u_bob000000001"):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from agents_workspace.members import write_members

    host = Host.from_env()
    ws = host.create("wshared")
    host.update_workspace("wshared", sync_policy="shared", sync_hosts=["dev-bob"])
    ws = host.workspace("wshared")
    write_members(ws, [{"id": "dev-bob", "role": "member", "user_id": uid}])
    monkeypatch.setattr(rd, "_ws_obj", lambda _ws_id: ws)
    monkeypatch.setattr(rd, "_session_state",
                        lambda s, w: {"host": "", "branch": "", "repo": "", "wip_unpushed": False})
    monkeypatch.setattr(rd, "_own_device_ids", lambda: {"dev-hub"})
    monkeypatch.setattr(rd, "_hub_rows", lambda: {})
    return host, ws, uid


def test_shared_actor_routes_to_connected_actor_device(local_env, monkeypatch, tmp_path):
    _host, _ws, uid = _shared_actor_ws(monkeypatch, tmp_path)
    seen = {}

    class _Hub:
        def connected_devices(self):
            return ["dev-bob"]

        def is_connected(self, dev):
            return dev == "dev-bob"

        def rpc_call(self, device_id, kind, req, timeout_sec=0):
            seen["device_id"] = device_id
            seen.update(req["req"])
            yield {"status": 200, "content_type": "application/json", "body": json.dumps({"ok": True})}

    import agents_relay.channel as ch_mod
    monkeypatch.setattr(ch_mod, "hub", lambda: _Hub())
    h = _DeviceHandler(device_id="dev-bob")
    assert rd.remote_turn_dispatch(
        h, "/v1/turn", {"session": "s1", "workspace": "wshared", "text": "hi"}) is True
    assert h.status == 200
    assert seen["device_id"] == "dev-bob"
    assert seen["caller_actor"] == uid


def test_shared_actor_offline_refuses_planeless_hub_fallback(local_env, monkeypatch, tmp_path):
    _host, _ws, uid = _shared_actor_ws(monkeypatch, tmp_path)
    emitted = []

    class _Hub:
        def connected_devices(self):
            return []

        def is_connected(self, _dev):
            return False

    import agents_relay.channel as ch_mod
    monkeypatch.setattr(ch_mod, "hub", lambda: _Hub())
    monkeypatch.setattr(rd, "_emit_actor_offline", lambda *args: emitted.append(args))
    h = _DeviceHandler(device_id="dev-bob")
    assert rd.remote_turn_dispatch(
        h, "/v1/turn", {"session": "s1", "workspace": "wshared", "text": "hi"}) is True
    assert h.status == 503
    assert h.json_body["error"] == "actor_offline"
    assert h.json_body["actor_uid"] == uid
    assert h.json_body["actor_member"] == "dev-bob"
    assert h.json_body["bound_host"] == "dev-bob"
    assert emitted


def test_shared_actor_executes_locally_when_plane_is_execution_local(local_env, monkeypatch, tmp_path):
    host, _ws, uid = _shared_actor_ws(monkeypatch, tmp_path)
    host.user(uid).init()
    host.update_workspace("wshared", default_host="dev-other")
    monkeypatch.setattr(rd, "_execution_policy", lambda _ws: {"failover": "none"})
    h = _DeviceHandler(device_id="dev-bob")
    assert rd.remote_turn_dispatch(
        h, "/v1/turn", {"session": "s1", "workspace": "wshared", "text": "hi"}) is False
    assert h.status is None

"""Owner-user identity convergence over channel ``hello`` frames.

The rules under test are deliberately content-following, not hub-authoritative:

1. same uid -> no identity move (missing DID may be stamped);
2. exactly one side content-bearing -> the empty side adopts that uid;
3. neither side content-bearing -> only the spoke adopts the hub uid;
4. two different content-bearing uids -> the larger uid gives way and is
   merged; the other side waits and keeps its account.
"""

from __future__ import annotations

import json
import os
import queue
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

import pytest


def _write_pref(user_dir, node: str, value: str):
    from agents_store.ingest import ingest

    from klanker.store_domains import ensure_domains

    user_dir = Path(user_dir)
    user_dir.mkdir(parents=True, exist_ok=True)
    from agents_store import connect

    conn = connect(user_dir / "store.db")
    ensure_domains(conn)
    ingest(
        conn,
        f"notif@{node}:prefs",
        1,
        f"0000000000001.00000.{node}",
        [("notif_pref:user_prefs", "notif_pref:updated_at", value, True)],
    )
    return conn


def _pref_value(user_dir) -> str:
    from agents_store import connect

    conn = connect(Path(user_dir) / "store.db")
    try:
        row = conn.execute(
            "SELECT v FROM v_current WHERE e = ? AND a = ?",
            ("notif_pref:user_prefs", "notif_pref:updated_at"),
        ).fetchone()
        return str(row[0]) if row else ""
    finally:
        conn.close()


def _pref_value_if_present(user_dir) -> str:
    try:
        return _pref_value(user_dir)
    except Exception:  # noqa: BLE001 - polling before the first replicated op
        return ""


def _hello(uid: str, fresh: bool, did: str = "") -> dict:
    return {"owner_user": uid, "owner_did": did, "owner_fresh": fresh}


@pytest.fixture
def owner_host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host

    host = Host.from_env()
    yield host
    try:
        from klanker import usersync

        usersync._set_runtime(None)
    except Exception:  # noqa: BLE001
        pass


def _tree_bytes(root: Path) -> dict[str, bytes]:
    if not root.exists():
        return {}
    return {
        str(path.relative_to(root)): path.read_bytes()
        for path in sorted(root.rglob("*"))
        if path.is_file()
    }


def _write_devices(host, rows: dict) -> None:
    """Write a minimal paired-device registry in agents-relay's shape."""
    host.clients.mkdir(parents=True, exist_ok=True)
    norm = {}
    for did, meta in rows.items():
        norm[did] = {
            "label": did,
            "host_id": f"h-{did}",
            "created_at": 1,
            "last_seen": 1,
            **meta,
        }
    (host.clients / "devices.json").write_text(
        json.dumps({"devices": norm}), encoding="utf-8")


def test_same_uid_only_stamps_missing_did(owner_host):
    from klanker.usersync import converge_owner_hello

    local = owner_host.ensure_owner_user()
    res = converge_owner_hello(
        _hello(local.id, False, "did:example:owner"), side="spoke")

    assert res["action"] == "none"
    assert res["reason"] == "same-owner"
    assert owner_host.owner_user_id(create=False) == local.id
    assert owner_host.user(local.id).did == "did:example:owner"


def test_old_or_malformed_hello_is_feature_detected_and_inert(owner_host):
    from klanker.usersync import converge_owner_hello

    local = owner_host.ensure_owner_user()
    old_peer = converge_owner_hello(
        {"device_id": "dev-peer", "generation": 1, "seq": 0}, side="spoke")
    bad_fresh = converge_owner_hello(
        {"owner_user": "u_peer", "owner_did": "", "owner_fresh": 1},
        side="spoke")

    assert old_peer["action"] == "ignored"
    assert old_peer["reason"] == "no-owner-user"
    assert bad_fresh["action"] == "ignored"
    assert bad_fresh["reason"] == "missing-owner-fresh"
    assert owner_host.owner_user_id(create=False) == local.id


def test_empty_hub_adopts_content_spoke_uid(owner_host):
    """Rule 2 includes the hub moving onto a content-bearing spoke's uid."""
    from klanker.usersync import converge_owner_hello

    local = owner_host.ensure_owner_user()
    peer_uid = "u_spokecontent"
    res = converge_owner_hello(
        _hello(peer_uid, False, "did:example:spoke"), side="hub",
        peer_device_id="dev-spoke")

    assert res["action"] == "adopted"
    assert owner_host.owner_user_id(create=False) == peer_uid
    assert owner_host.owner_user_id(create=False) != local.id
    assert owner_host.user(peer_uid).did == "did:example:spoke"


def test_content_side_does_not_move_toward_empty_peer(owner_host):
    """When exactly one side is empty, only that empty side may move."""
    from klanker.usersync import converge_owner_hello

    local = owner_host.ensure_owner_user()
    conn = _write_pref(local.dir, "nodeLocal", "content")
    conn.close()

    res = converge_owner_hello(
        _hello("u_emptypeer", True), side="spoke", peer_device_id="dev-hub")

    assert res["action"] == "none"
    assert owner_host.owner_user_id(create=False) == local.id
    assert _pref_value(local.dir) == "content"


def test_content_side_hello_runs_sync_hosts_reconcile_without_waiting_for_boot(
        owner_host, monkeypatch):
    """Live first-pairing activation: the content side cannot wait for a
    future boot reconcile when it is the side that keeps its uid."""
    import klanker.usersync as usersync

    local = owner_host.ensure_owner_user()
    conn = _write_pref(local.dir, "nodeLocal", "content")
    conn.close()
    calls = []
    original = usersync.reconcile_owner_user_sync

    def counting_reconcile(host=None):
        calls.append(host)
        return original(host)

    monkeypatch.setattr(usersync, "reconcile_owner_user_sync", counting_reconcile)
    res = usersync.converge_owner_hello(
        _hello("u_emptypeer", True), side="spoke", peer_device_id="dev-hub")

    assert res["action"] == "none"
    assert len(calls) == 1
    assert "reconcile" in res


@pytest.mark.parametrize(
    ("side", "should_adopt"),
    [("spoke", True), ("hub", False)],
)
def test_neither_content_bearing_only_spoke_adopts(
        owner_host, side: str, should_adopt: bool):
    from klanker.usersync import converge_owner_hello

    local = owner_host.ensure_owner_user()
    peer_uid = "u_emptyhub" if side == "spoke" else "u_emptyspoke"
    res = converge_owner_hello(
        _hello(peer_uid, True), side=side, peer_device_id="dev-peer")

    if should_adopt:
        assert res["action"] == "adopted"
        assert owner_host.owner_user_id(create=False) == peer_uid
    else:
        assert res["action"] == "none"
        assert owner_host.owner_user_id(create=False) == local.id


def test_both_content_conflict_writes_no_owner_and_is_queryable(owner_host):
    from agents_relay import events
    from klanker.usersync import converge_owner_hello, owner_identity_conflicts

    local = owner_host.ensure_owner_user()
    conn = _write_pref(local.dir, "nodeLocal", "keep-me")
    conn.close()
    peer_uid = "u_peercontent"
    # Other klanker shutdown tests may close the module-level singleton bus;
    # production keeps it open for the serve lifetime, so re-open it here
    # exactly like the existing wssync SSE tests do.
    events.reset_bus()
    sub = events.subscribe()
    try:
        res = converge_owner_hello(
            _hello(peer_uid, False, "did:example:peer"), side="hub",
            peer_device_id="dev-spoke")
        evt = sub.queue.get(timeout=1.0)
    finally:
        events.unsubscribe(sub)

    assert res["action"] == "conflict"
    assert owner_host.owner_user_id(create=False) == local.id
    assert _pref_value(local.dir) == "keep-me"
    assert evt["kind"] == "migration.user_split"
    payload = evt["payload"]
    assert payload["action"] == "owner_identity_conflict"
    assert payload["local_uid"] == local.id
    assert payload["peer_uid"] == peer_uid

    rows = owner_identity_conflicts(owner_host)
    assert len(rows) == 1
    assert rows[0]["local_uid"] == local.id
    assert rows[0]["peer_uid"] == peer_uid
    assert rows[0]["status"] == "unresolved"


def test_owner_conflicts_mgmt_endpoint_returns_rows(owner_host):
    from klanker import mgmt
    from klanker.usersync import converge_owner_hello

    local = owner_host.ensure_owner_user()
    conn = _write_pref(local.dir, "nodeLocal", "keep-me")
    conn.close()
    converge_owner_hello(
        _hello("u_peercontent", False), side="spoke", peer_device_id="dev-hub")

    class _H:
        def __init__(self):
            self.status = 0
            self.payload = None

        def _write_json(self, payload, status):
            self.payload = payload
            self.status = status

        def send_error(self, status, message):
            self.status = status
            self.payload = {"error": message}

    h = _H()
    mgmt._get(h, "/v1/klanker/user/conflicts", {})
    assert h.status == 200
    assert h.payload["ok"] is True
    assert len(h.payload["conflicts"]) == 1
    assert h.payload["conflicts"][0]["peer_uid"] == "u_peercontent"


def test_owner_identity_conflicts_query_tolerates_bad_state_shape(owner_host):
    from klanker.usersync import owner_identity_conflicts

    path = owner_host.run / "owner-identity-conflicts.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("not json", encoding="utf-8")
    assert owner_identity_conflicts(owner_host) == []

    path.write_text(json.dumps({"conflicts": {"x": {
        "local_uid": "u_a", "peer_uid": "u_b", "last_seen": "bad"}}}),
        encoding="utf-8")
    rows = owner_identity_conflicts(owner_host)
    assert len(rows) == 1
    assert rows[0]["peer_uid"] == "u_b"


def test_second_hello_after_adoption_is_a_zero_action_noop(owner_host, monkeypatch):
    import klanker.usersync as usersync

    calls = []
    original = usersync.reconcile_owner_user_sync

    def counting_reconcile(host=None):
        calls.append(host)
        return original(host)

    monkeypatch.setattr(usersync, "reconcile_owner_user_sync", counting_reconcile)
    peer_uid = "u_contentpeer"
    first = usersync.converge_owner_hello(
        _hello(peer_uid, False), side="hub", peer_device_id="dev-spoke")
    assert first["action"] == "adopted"
    reconcile_calls = len(calls)
    owner_bytes = owner_host.agents_json.read_bytes()

    second = usersync.converge_owner_hello(
        _hello(peer_uid, False), side="hub", peer_device_id="dev-spoke")

    assert second["action"] == "none"
    assert second["reason"] == "same-owner"
    assert len(calls) == reconcile_calls
    assert owner_host.agents_json.read_bytes() == owner_bytes


def test_empty_store_adoption_preserves_non_user_plane_bytes(owner_host):
    from klanker.usersync import converge_owner_hello

    ws = owner_host.create("wsstate", label="state")
    ws.memory.mkdir(parents=True, exist_ok=True)
    (ws.memory / "local-note.md").write_text("not user-plane", encoding="utf-8")
    before = _tree_bytes(owner_host.workspaces_dir)

    res = converge_owner_hello(
        _hello("u_contentpeer", False), side="spoke", peer_device_id="dev-hub")

    assert res["action"] == "adopted"
    assert _tree_bytes(owner_host.workspaces_dir) == before


def test_attach_client_composes_convergence_with_existing_hello_hook(owner_host):
    from klanker.usersync import UserSyncRuntime

    class _Client:
        hub_id = "hub1"
        device_id = "dev-spoke"

        def __init__(self):
            self.sent = []
            self.on_user_op = None
            self.on_user_ack = None
            self.on_hello = None

        def send(self, kind, payload):
            self.sent.append((kind, payload))

    client = _Client()
    prior_calls = []
    client.on_hello = lambda payload: prior_calls.append(payload)
    rt = UserSyncRuntime()
    try:
        assert rt.attach_client(client, []) is True
        client.on_hello(_hello("u_spokecontent", False))
        assert owner_host.owner_user_id(create=False) == "u_spokecontent"
        assert prior_calls == [_hello("u_spokecontent", False)]
    finally:
        rt.stop()


def test_attach_hub_installs_owner_hello_handler_when_supported(owner_host):
    from klanker.usersync import UserSyncRuntime

    class _Hub:
        def __init__(self):
            self.hello_handler = None

        def set_user_op_handler(self, fn):
            self.user_op_handler = fn

        def set_user_ack_handler(self, fn):
            self.user_ack_handler = fn

        def set_hello_handler(self, fn):
            self.hello_handler = fn

        def connected_devices(self):
            return []

    hub = _Hub()
    _write_devices(owner_host, {"dev-spoke": {"role": "host"}})
    rt = UserSyncRuntime()
    try:
        assert rt.attach_hub(hub, {}, "hub-node") is True
        assert callable(hub.hello_handler)
        hub.hello_handler("dev-spoke", _hello("u_spokecontent", False))
        assert owner_host.owner_user_id(create=False) == "u_spokecontent"
    finally:
        rt.stop()


class _FakeConvergenceHub:
    def __init__(self):
        self.hello_handler = None

    def set_user_op_handler(self, fn):
        self.user_op_handler = fn

    def set_user_ack_handler(self, fn):
        self.user_ack_handler = fn

    def set_hello_handler(self, fn):
        self.hello_handler = fn

    def connected_devices(self):
        return []


def test_ws_member_upstream_hello_never_influences_owner_identity(owner_host):
    """Defense in depth below the relay gate: guest/client hellos are inert."""
    from klanker.usersync import UserSyncRuntime

    local = owner_host.ensure_owner_user()
    _write_devices(owner_host, {
        "dev-guest": {"role": "ws_member", "allowlist": ["wsx"]},
        "dev-client": {"role": "client", "allowlist": []},
    })
    hub = _FakeConvergenceHub()
    rt = UserSyncRuntime()
    try:
        assert rt.attach_hub(hub, {}, "hub-node") is True
        for did in ("dev-guest", "dev-client", "dev-unknown"):
            hub.hello_handler(did, _hello("u_spokecontent", False))
        assert owner_host.owner_user_id(create=False) == local.id
    finally:
        rt.stop()


def test_ws_member_spoke_link_never_applies_hub_owner_identity(owner_host):
    from klanker.usersync import UserSyncRuntime

    class _Client:
        hub_id = "hub1"
        device_id = "dev-guest"
        device_role = "ws_member"

        def __init__(self):
            self.on_user_op = None
            self.on_user_ack = None
            self.on_hello = None

        def send(self, kind, payload):
            pass

    local = owner_host.ensure_owner_user()
    client = _Client()
    rt = UserSyncRuntime()
    try:
        assert rt.attach_client(client, []) is True
        client.on_hello(_hello("u_hubcontent", False))
        assert owner_host.owner_user_id(create=False) == local.id
    finally:
        rt.stop()


# ---------------------------------------------------------------------------
# Real loopback roundtrip: hub process + in-process spoke channel client
# ---------------------------------------------------------------------------

_HUB_PROCESS = r'''
import os
import sys

from agents_relay import channel
from agents_relay.config import RelayConfig
from agents_relay.http_adapter import serve_http
from agents_workspace import Host
from klanker.usersync import UserSyncRuntime, _set_runtime, sync_users

cfg = RelayConfig(
    loop_cmd=(sys.executable, "-c", "print('skip')"),
    loop_provider="echo",
    relay_secret="expected",
    telegram_bot_token="",
    telegram_allowed_chat_ids=(),
    relay_host="127.0.0.1",
    relay_port=int(os.environ["OWNER_CONVERGENCE_TEST_PORT"]),
    telegram_poll_timeout=1,
    web_token="",
    web_user="",
)
host = Host.from_env()
host.resolve_entry_workspace().ensure()
server = serve_http(cfg)
rt = UserSyncRuntime()
rt.attach_hub(channel.hub(), sync_users(), str(host.host_id()))
_set_runtime(rt)
rt.start()
print("ready", flush=True)
server.serve_forever()
'''


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _json_req(method: str, url: str, body: dict | None = None,
              *, token: str = "", device_id: str = "",
              timeout: float = 5.0) -> tuple[int, dict]:
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if device_id:
        headers["X-Device-Id"] = device_id
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode() or "{}")
    except urllib.error.HTTPError as exc:
        try:
            return exc.code, json.loads(exc.read().decode() or "{}")
        except Exception:  # noqa: BLE001
            return exc.code, {}


def _wait_port(port: int, timeout: float = 8.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.5):
                return True
        except OSError:
            time.sleep(0.1)
    return False


def _relay_cfg(port: int):
    from agents_relay.config import RelayConfig

    return RelayConfig(
        loop_cmd=(sys.executable, "-c", "print('skip')"),
        loop_provider="echo",
        relay_secret="expected",
        telegram_bot_token="",
        telegram_allowed_chat_ids=(),
        relay_host="127.0.0.1",
        relay_port=port,
        telegram_poll_timeout=1,
        web_token="",
        web_user="",
    )


def test_two_host_loopback_empty_hub_adopts_spoke_and_user_ops_flow(
        owner_host, tmp_path):
    """Real HTTP channel roundtrip for the canonical PC-content/VPS-empty case.

    The hub runs in a separate Python process so ``Host.from_env()`` resolves
    to a genuinely different host dir there.  The spoke is this test process.
    No convergence logic is simulated: pairing, upstream hello, hub adoption,
    sync_host reconciliation, user:op upload, ingest, and user:ack all use the
    real channel and user-sync workers.
    """
    from agents_relay.channel_client import ChannelClient, connect_hub
    from agents_workspace import Host
    from klanker.usersync import UserSyncRuntime

    hub_dir = tmp_path / "hub-host"
    port = _free_port()
    env = dict(os.environ)
    env["AGENTS_HOST_DIR"] = str(hub_dir)
    env["OWNER_CONVERGENCE_TEST_PORT"] = str(port)
    env["KLANKER_SYNC_TICK_SEC"] = "1"
    src = Path(__file__).resolve().parents[1] / "src"
    env["PYTHONPATH"] = str(src) + os.pathsep + env.get("PYTHONPATH", "")
    log_path = tmp_path / "hub-process.log"
    log_handle = log_path.open("w", encoding="utf-8")
    proc = subprocess.Popen(
        [sys.executable, "-c", _HUB_PROCESS],
        stdout=log_handle, stderr=subprocess.STDOUT, env=env)

    client = None
    spoke_rt = None
    try:
        assert _wait_port(port), (
            f"hub process did not listen; log:\n"
            f"{log_path.read_text(encoding='utf-8', errors='replace') if log_path.exists() else ''}")
        base = f"http://127.0.0.1:{port}"

        # The spoke owner is content-bearing before the link is redeemed.
        spoke_user = owner_host.ensure_owner_user()
        spoke_uid = spoke_user.id
        # UserSync spoke drains are origin_only: the datom must carry an
        # actor prefix for THIS host id, exactly as klanker's real memory
        # projection would mint it.  A synthetic foreign node id is correctly
        # filtered out as re-broadcast traffic.
        conn = _write_pref(
            spoke_user.dir, str(owner_host.host_id()), "roundtrip-777")
        conn.close()

        st, created = _json_req(
            "POST", base + "/v1/pair/create",
            {"mode": "remote", "ttl_sec": 60}, token="expected")
        assert st == 200, created
        link = connect_hub(base, created["token"], label="loopback-spoke")
        hub_id = link["hub_id"]
        device_id = link["device_id"]

        # mgmt.hub_connect writes owner_link in production.  This harness uses
        # the lower-level connect_hub API, so mark the row exactly the same
        # way.  No explicit reconcile call follows: the first content/empty
        # hello exchange itself must perform the idempotent sync_hosts
        # backfill, otherwise a live first pairing would wait for a reboot.
        hubs_file = owner_host.clients / "hubs.json"
        hubs_data = json.loads(hubs_file.read_text(encoding="utf-8"))
        hubs_data["hubs"][hub_id]["owner_link"] = True
        hubs_file.write_text(json.dumps(hubs_data), encoding="utf-8")

        client = ChannelClient(hub_id, config=_relay_cfg(port))
        spoke_rt = UserSyncRuntime()
        assert spoke_rt.attach_client(client, [(spoke_uid, spoke_user.dir)]) is True
        threading.Thread(target=client.run_forever, daemon=True).start()
        spoke_rt.start()

        hub_host = Host(dir=hub_dir)
        deadline = time.monotonic() + 25.0
        adopted = ""
        while time.monotonic() < deadline:
            adopted = str(hub_host.owner_user_id(create=False) or "")
            if adopted == spoke_uid:
                break
            time.sleep(0.05)
        assert adopted == spoke_uid, (
            f"hub owner did not converge; owner={adopted!r}; log:\n"
            f"{log_path.read_text(encoding='utf-8', errors='replace') if log_path.exists() else ''}")

        deadline = time.monotonic() + 30.0
        replicated = ""
        while time.monotonic() < deadline:
            # The first user:op can race the upstream hello and is correctly
            # dropped unacked.  notify() wakes the spoke runtime for redelivery.
            spoke_rt.notify()
            replicated = _pref_value_if_present(hub_dir / "users" / spoke_uid)
            if replicated == "roundtrip-777":
                break
            time.sleep(0.05)
        assert replicated == "roundtrip-777", (
            f"user datom did not replicate; log:\n"
            f"{log_path.read_text(encoding='utf-8', errors='replace') if log_path.exists() else ''}")

        # End-to-end means the ack leg too: the spoke's durable peer cursor
        # must advance once the hub ingest commits.
        peers_file = Path(spoke_user.dir) / "sync_peers.json"
        deadline = time.monotonic() + 15.0
        acked = 0
        while time.monotonic() < deadline:
            try:
                acked = int((json.loads(peers_file.read_text(encoding="utf-8"))
                             .get(hub_id) or {}).get("acked") or 0)
            except Exception:  # noqa: BLE001 - ack may not have landed yet
                acked = 0
            if acked > 0:
                break
            time.sleep(0.05)
        assert acked > 0
    finally:
        if client is not None:
            client.stop()
        if spoke_rt is not None:
            spoke_rt.stop()
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)
        log_handle.close()

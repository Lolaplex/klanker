"""sync-v2 Stage 1/2: canonical machines, atomic admission, bootstrap, telemetry."""
from __future__ import annotations

import json
import threading

import pytest
from agents_workspace import Host

from klanker import mgmt


@pytest.fixture
def host_env(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    host.clients.mkdir(parents=True, exist_ok=True)
    return host


@pytest.fixture
def authed(monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)


class HttpDouble:
    def __init__(self, path: str, *, body: dict | None = None, ctx: dict | None = None):
        self.path = path
        self.relay_secret = "sec"
        self._body = body if body is not None else {}
        self._ctx = ctx if ctx is not None else {"kind": "admin"}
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


def _write_hubs(host, rows):
    path = host.clients / "hubs.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"hubs": rows}), encoding="utf-8")


def test_machine_reconcile_registers_self_remote_and_excludes_loopback(host_env):
    from agents_relay.devices import mint_device

    from klanker.ownership import (
        paired_host_devices,
        reconcile_user_machine_directory,
        upsert_user_device,
    )

    host = host_env
    owner = host.ensure_owner_user()
    own = str(host.host_id())
    host.set_host_label("Fleet Mac")
    mint_device("dev-main", label="Main PC", host_id="host-main", role="host")
    mint_device("dev-loop", label="klanker-desktop-desktop", host_id=own,
                role="host", local_ipc=True)
    _write_hubs(host, {
        "host-vps": {"hub_url": "https://hub.example.test", "device_id": "dev-out",
                     "owner_link": True, "label": "vps"},
    })
    # Legacy loopback row from a pre-sync-v2 install: migration must fold it
    # into the one physical machine rather than displaying the Mac twice.
    upsert_user_device(host, owner.id, "dev-loop", label="klanker-desktop-desktop")

    result = reconcile_user_machine_directory(host, strict=True)
    rows = result["rows"]
    by_host = {row["host_id"]: row for row in rows}

    assert set(by_host) == {own, "host-main"}
    assert by_host[own]["is_self"] is True
    assert by_host[own]["display_name"] == "Fleet Mac"
    assert by_host[own]["os"] in {"macos", "windows", "linux"}
    assert set(by_host[own]["credential_ids"]) == {"dev-loop", "dev-out"}
    assert by_host["host-main"]["credential_ids"] == ["dev-main"]
    assert all(row["display_name"] not in {"dev-loop", "dev-out"} for row in rows)
    assert "dev-loop" not in paired_host_devices(host)
    assert reconcile_user_machine_directory(host, strict=True)["changed"] is False


def test_legacy_user_device_folds_by_host_without_duplicate_machine(host_env):
    from agents_relay.devices import mint_device

    from klanker.ownership import reconcile_user_machine_directory, upsert_user_device

    host = host_env
    owner = host.ensure_owner_user()
    mint_device("dev-legacy", label="dev-legacy", host_id="host-main", role="host")
    upsert_user_device(host, owner.id, "dev-legacy", label="dev-legacy")

    rows = reconcile_user_machine_directory(host, strict=True)["rows"]
    matches = [row for row in rows if "dev-legacy" in (row["credential_ids"] or [])]
    assert len(matches) == 1
    assert matches[0]["host_id"] == "host-main"
    assert matches[0]["display_name"] != "dev-legacy"


def test_patch_device_rename_heals_machine_devices_and_hub_label(host_env, authed):
    from agents_relay.devices import load_devices, mint_device

    host = host_env
    host.ensure_owner_user()
    mint_device("dev-main", label="vps.example.test", host_id="host-main", role="host")
    _write_hubs(host, {
        "host-main": {"hub_url": "https://vps.example.test", "device_id": "dev-upstream",
                      "owner_link": True, "label": "vps.example.test"},
    })

    h = call(HttpDouble("/v1/devices/dev-main", body={"display_name": "VPS"}), "PATCH")

    assert h.error is None
    status, payload = h.json_body
    assert status == 200
    assert payload["device"]["display_name"] == "VPS"
    assert payload["device"]["label"] == "VPS"
    assert payload["device"]["host_id"] == "host-main"
    assert load_devices()["dev-main"]["label"] == "VPS"
    hubs = json.loads((host.clients / "hubs.json").read_text(encoding="utf-8"))["hubs"]
    assert hubs["host-main"]["label"] == "VPS"


def test_patch_host_rename_propagates_to_self_machine(host_env, authed):
    from klanker.ownership import list_user_machines, owner_uid

    host = host_env
    owner = host.ensure_owner_user()
    h = call(HttpDouble("/v1/host", body={"label": "Studio Mac"}), "PATCH")

    assert h.error is None
    status, payload = h.json_body
    assert status == 200
    assert payload["host_label"] == "Studio Mac"
    assert json.loads((host.dir / "agents.json").read_text(encoding="utf-8"))["host_label"] == "Studio Mac"
    machines = list_user_machines(host, owner_uid(host), strict=True)
    self_row = next(row for row in machines if row["host_id"] == str(host.host_id()))
    assert self_row["display_name"] == "Studio Mac"


def test_atomic_owner_fleet_admission_before_workspace_projection(host_env):
    from agents_relay.devices import mint_device

    from klanker.ownership import (
        compile_workspace_devices,
        install_atomic_workspace_admission,
        merge_user_machine,
        reconcile_user_machine_directory,
        write_device_sync_row,
    )

    host = host_env
    owner = host.ensure_owner_user()
    ws = host.create("atomic", sync_policy="synced", sync_hosts=[])
    mint_device("dev-new", label="New Machine", host_id="host-new", role="host")

    assert "dev-new" not in (ws.sync_hosts or [])
    assert "dev-new" in compile_workspace_devices(host, ws)
    assert install_atomic_workspace_admission() is True
    assert ws.allows_device("dev-new") is True

    write_device_sync_row(host, "dev-new", excluded_workspaces=["atomic"])
    assert ws.allows_device("dev-new") is False

    write_device_sync_row(host, "dev-new", excluded_workspaces=[])
    reconcile_user_machine_directory(host, strict=True)
    merge_user_machine(host, owner.id, "host-new", status="revoked")
    assert ws.allows_device("dev-new") is False


def test_spoke_hosts_distinguishes_bootstrapping_403_from_collision(host_env, monkeypatch):
    host = host_env
    host.ensure_owner_user()
    host.create("bootws", sync_policy="synced", sync_hosts=[])
    _write_hubs(host, {
        "hub1": {"hub_url": "https://hub.example.test", "device_id": "dev-me",
                 "owner_link": True, "label": "vps"},
    })
    monkeypatch.setattr("agents_relay.channel_client.hub_token", lambda _hub: "tok")

    class FakeRt:
        def client_connected(self, _hub):
            return True

        def workspace_states(self):
            return {}

        def notify(self, *_args):
            pass

    monkeypatch.setattr(mgmt, "_runtime", lambda: FakeRt())
    monkeypatch.setattr(mgmt, "_user_runtime", lambda: None)

    def fake_http(url, **_kwargs):
        if url.endswith("/v1/hub/peers"):
            return 200, {"peers": []}
        if "/v1/workspaces/bootws/hosts" in url:
            return 403, {"error": "device not admitted to workspace"}
        return 404, {}

    monkeypatch.setattr(mgmt, "_http_json", fake_http)
    out = mgmt.spoke_hosts("bootws")
    assert out["sync_state"] == "bootstrapping"
    assert out.get("sync_rejected") is not True

    def collision_http(url, **kwargs):
        if url.endswith("/v1/hub/peers"):
            return 200, {"peers": []}
        if "/v1/workspaces/bootws/hosts" in url:
            return 409, {"error": "workspace_id_collision"}
        return 404, {}

    monkeypatch.setattr(mgmt, "_http_json", collision_http)
    out = mgmt.spoke_hosts("bootws")
    assert out["sync_rejected"] is True
    assert "collision" in out["sync_error"]


def test_cold_snapshot_threshold_wired_for_workspace_and_user_planes(tmp_path, monkeypatch):
    from klanker import usersync, wssync

    monkeypatch.setenv("KLANKER_COLD_SNAPSHOT_THRESHOLD", "7")
    calls = []

    def fake_deliver(*_args, snapshot_builder=None, cold_snapshot_threshold=None, **kwargs):
        calls.append(dict(kwargs, snapshot_builder=snapshot_builder,
                          cold_snapshot_threshold=cold_snapshot_threshold))
        return 0

    monkeypatch.setattr(wssync, "deliver", fake_deliver)
    monkeypatch.setattr(usersync, "deliver", fake_deliver)

    ws_worker = wssync.WsSync("ws1", tmp_path / "ws", "nodeA", "peer", lambda _k, _p: None)
    user_worker = usersync.UserSync("u_test", tmp_path / "user", "nodeA", "peer", lambda _k, _p: None)
    try:
        monkeypatch.setattr(ws_worker, "_snapshot_sender_available", lambda: True)
        monkeypatch.setattr(user_worker, "_snapshot_sender_available", lambda: True)
        ws_worker._deliver_once()
        user_worker._deliver_once()
    finally:
        ws_worker.close()
        user_worker.close()
    assert len(calls) == 2
    assert all(call.get("cold_snapshot_threshold") == 7 for call in calls)
    assert all(call.get("snapshot_builder") is not None for call in calls)


def test_post_ack_wake_and_parallel_workspace_drain(tmp_path, monkeypatch):
    from klanker import wssync

    wakes = []

    class FakeRt:
        def notify(self, *_args):
            wakes.append(1)

        def _observe_worker(self, *_args, **_kwargs):
            pass

        def hub_peer_offline(self, _worker):
            return False

    worker = wssync.WsSync("ws1", tmp_path / "ws", "nodeA", "peer", lambda _k, _p: None)
    monkeypatch.setattr(wssync, "_runtime", lambda: FakeRt())
    try:
        worker.on_ack({"ws": "ws1", "cursor": 1})
    finally:
        worker.close()
    assert wakes

    rt = wssync.SyncRuntime()
    monkeypatch.setattr(rt, "_reconcile_shares", lambda: None)
    monkeypatch.setattr(rt, "_project_msgs", lambda _w: None)
    barrier = threading.Barrier(2, timeout=2)
    drained = []

    class FakeWorker:
        def __init__(self, ws_id):
            self.ws_id = ws_id
            self.ws_dir = tmp_path / ws_id

        def drain(self):
            barrier.wait()
            drained.append(self.ws_id)
            return 0

        def drain_events(self):
            return 0

    workers = [FakeWorker("w1"), FakeWorker("w2")]
    monkeypatch.setattr(rt, "_workers", lambda: workers)
    rt.tick()
    assert sorted(drained) == ["w1", "w2"]


def test_sync_status_and_workspace_annotations(host_env, authed, monkeypatch):
    from klanker.ownership import upsert_workspace_member

    monkeypatch.setattr(mgmt, "_runtime", lambda: None)
    monkeypatch.setattr(mgmt, "_user_runtime", lambda: None)

    host = host_env
    owner = host.ensure_owner_user()
    host.create("team", sync_policy="synced", sync_hosts=[])

    status_h = call(HttpDouble("/v1/sync/status"), "GET")
    assert status_h.error is None
    status, payload = status_h.json_body
    assert status == 200
    assert payload["ok"] is True
    assert payload["phase"] in {"local", "bootstrapping", "syncing", "synced", "offline", "error"}
    assert set(payload["user_plane"]) == {"state", "pending_ops", "last_synced_at", "error"}
    assert "team" in payload["workspaces"]
    assert payload["workspaces"]["team"]["state"] == "local"  # no hub, no second device

    list_h = call(HttpDouble("/v1/workspaces?refresh=1"), "GET")
    assert list_h.error is None
    _status, body = list_h.json_body
    row = next(row for row in body["workspaces"] if row["id"] == "team")
    assert row["shared_externally"] is False
    assert row["shared_member_count"] == 1
    assert row["sync_state"] in {"local", "bootstrapping", "syncing", "synced", "offline", "error"}

    upsert_workspace_member(host.workspace("team"), "u_external", role="member", granted_by=owner.id)
    list_h = call(HttpDouble("/v1/workspaces?refresh=1"), "GET")
    _status, body = list_h.json_body
    row = next(row for row in body["workspaces"] if row["id"] == "team")
    assert row["shared_externally"] is True
    assert row["shared_member_count"] == 2


def test_devices_get_returns_canonical_rows_and_workspace_union(host_env, authed):
    from agents_relay.devices import mint_device

    host = host_env
    host.ensure_owner_user()
    host.create("alpha")
    host.create("beta")
    mint_device("dev-main", label="Main PC", host_id="host-main", role="host")

    h = call(HttpDouble("/v1/devices"), "GET")

    assert h.error is None
    status, payload = h.json_body
    assert status == 200
    assert {row["id"] for row in payload["workspaces"]} >= {"alpha", "beta"}
    rows = payload["devices"]
    by_host = {row["host_id"]: row for row in rows}
    assert "host-main" in by_host
    assert str(host.host_id()) in by_host
    for row in rows:
        assert row["label"] == row["display_name"]
        assert row["device_id"] == (row["credential_ids"][0] if row["credential_ids"] else row["host_id"])
        for key in ("role", "is_hub", "is_self", "online", "os", "pubkey",
                    "credential_ids", "capabilities", "status", "sync_mode",
                    "excluded_workspaces", "paired_at", "revoked_at"):
            assert key in row



def test_cold_snapshot_trusts_paired_owner_hub_did_and_rejects_untrusted(host_env):
    from klanker.usersync import UserSync
    from klanker.wssync import WsSync

    host = host_env
    uid = host.ensure_owner_user().id
    ws = host.create("snap-ws", label="Snap WS")
    hub_did = "did:key:z6Mkg4SQwfw9R18WmW4DafgpHZvBqCRhJNYa73tF6QvVNC5a"
    guest_hub_did = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK"
    _write_hubs(host, {
        "hub-owner": {
            "hub_url": "https://hub.example.test",
            "device_id": "dev-spoke-1",
            "owner_link": True,
            "hub_did": hub_did,
            "label": "VPS",
        },
        "hub-guest": {
            "hub_url": "https://guest.example.test",
            "device_id": "dev-spoke-2",
            "owner_link": False,
            "hub_did": guest_hub_did,
            "label": "GuestHub",
        },
    })

    us_owner = UserSync(uid, host.users_dir / uid, "node-a", "hub-owner", lambda *_a, **_kw: None)
    us_guest = UserSync(uid, host.users_dir / uid, "node-a", "hub-guest", lambda *_a, **_kw: None)
    ws_sync = WsSync(ws.id, ws.dir, "node-a", "hub-owner", lambda *_a, **_kw: None)
    try:
        assert hub_did in us_owner._snapshot_trusted_signers()
        assert guest_hub_did not in us_guest._snapshot_trusted_signers()
        assert hub_did in ws_sync._snapshot_trusted_signers()
    finally:
        for obj in (us_owner, us_guest, ws_sync):
            if hasattr(obj, "close"):
                obj.close()
            elif hasattr(obj, "conn"):
                obj.conn.close()


def test_hub_role_persists_from_inbound_devices_without_live_runtime(host_env):
    from agents_relay.devices import mint_device
    from klanker.ownership import reconcile_user_machine_directory

    host = host_env
    host.ensure_owner_user()
    mint_device("dev-spoke-x", label="Laptop", host_id="host-laptop", role="host")
    rows = reconcile_user_machine_directory(host, strict=True)["rows"]
    self_rows = [r for r in rows if r["host_id"] == host.host_id()]
    assert len(self_rows) == 1
    assert self_rows[0]["role"] == "hub"
    assert self_rows[0]["is_hub"] is True


def test_sync_status_excludes_archived_and_local_from_progress(host_env, authed, monkeypatch):
    """klanker sync fraction: archived + local-only workspaces never count."""
    host = host_env
    host.ensure_owner_user()
    host.create("localws")  # default sync_policy=local
    host.create("syncedws", sync_policy="synced", sync_hosts=[])
    host.create("gone", sync_policy="synced", sync_hosts=[])
    # Entry/home resolution guards deletion; move home away from "gone".
    host.set_home_workspace("syncedws")
    host.delete("gone")  # soft delete -> workspaces/.trash archive
    assert not host.workspace_exists("gone")
    archived = host.list_archived_workspaces()
    assert any(str(row.get("id") or "") == "gone" for row in archived)

    states = {
        # The archived worker keeps draining lifecycle datoms (klanker#268);
        # its mid-sync state must not drag the fleet phase off "synced".
        "gone": {"state": "syncing", "pending_ops": 3, "last_synced_at": 0.0, "error": ""},
        "syncedws": {"state": "synced", "pending_ops": 0, "last_synced_at": 1.0, "error": ""},
    }

    class FakeWsRt:
        def workspace_states(self):
            return {key: dict(row) for key, row in states.items()}

        def hub_connected(self):
            return True

    monkeypatch.setattr(mgmt, "_runtime", lambda: FakeWsRt())
    monkeypatch.setattr(mgmt, "_user_runtime", lambda: None)

    payload = mgmt._sync_status_payload()
    assert payload["ok"] is True
    # Only the one synced-policy live workspace is a fleet member.
    assert payload["total_count"] == 1
    assert payload["synced_count"] == 1
    assert payload["phase"] == "synced"
    # Rows stay visible — exclusion is a counting rule, not a hiding rule.
    assert "gone" in payload["workspaces"]
    assert payload["workspaces"]["gone"]["archived"] is True
    assert payload["workspaces"]["gone"]["state"] == "syncing"
    assert "localws" in payload["workspaces"]
    assert payload["workspaces"]["localws"]["archived"] is False
    assert payload["workspaces"]["localws"]["sync_policy"] == "local"


def test_sync_status_local_workspace_does_not_drag_phase_offline(host_env, authed, monkeypatch):
    """A local-policy workspace has no worker; it must not read as offline fleet debt."""
    host = host_env
    host.ensure_owner_user()
    host.create("localws")
    host.create("syncedws", sync_policy="synced", sync_hosts=[])

    class FakeWsRt:
        def workspace_states(self):
            return {"syncedws": {"state": "synced", "pending_ops": 0,
                                 "last_synced_at": 1.0, "error": ""}}

        def hub_connected(self):
            return True

    monkeypatch.setattr(mgmt, "_runtime", lambda: FakeWsRt())
    monkeypatch.setattr(mgmt, "_user_runtime", lambda: None)

    payload = mgmt._sync_status_payload()
    assert payload["phase"] == "synced"
    assert payload["total_count"] == 1
    assert payload["workspaces"]["localws"]["state"] == "local"


def test_home_switch_invalidates_workspace_and_sidebar_caches(host_env, authed):
    """POST .../home must invalidate read caches so an immediate refetch is fresh."""
    host = host_env
    host.ensure_owner_user()
    host.create("alpha")
    host.create("beta")
    host.set_home_workspace("alpha")

    first = call(HttpDouble("/v1/workspaces"), "GET")
    assert first.error is None
    _status, body = first.json_body
    rows = {row["id"]: row for row in body["workspaces"]}
    assert rows["alpha"]["is_home"] is True
    assert rows["beta"]["is_home"] is False

    post = call(HttpDouble("/v1/klanker/workspaces/beta/home"), "POST")
    assert post.error is None, post.error
    status, payload = post.json_body
    assert status == 200
    assert payload["home_workspace"] == "beta"

    # No ?refresh=1: a stale cache would still show alpha as home here.
    second = call(HttpDouble("/v1/workspaces"), "GET")
    assert second.error is None
    _status, body = second.json_body
    rows = {row["id"]: row for row in body["workspaces"]}
    assert rows["beta"]["is_home"] is True
    assert rows["alpha"]["is_home"] is False


def test_home_switch_rejects_device_callers(host_env, authed):
    host = host_env
    host.ensure_owner_user()
    host.create("alpha")
    host.create("beta")
    host.set_home_workspace("alpha")

    device_h = HttpDouble("/v1/klanker/workspaces/beta/home", ctx={"kind": "device"})
    call(device_h, "POST")
    assert device_h.error is not None
    assert device_h.error[0] == 403


def test_workspace_annotation_overlays_catalog_origin_and_machine_label(host_env, monkeypatch):
    from klanker import ownership
    from klanker.ownership import upsert_user_machine

    host = host_env
    owner = host.ensure_owner_user()
    ws = host.create("originws", sync_policy="synced", sync_hosts=[])
    upsert_user_machine(host, owner.id, "host-origin", display_name="Origin Box")

    def fake_read_user_workspaces(_host, _uid):
        return [{
            "workspace_id": "originws",
            "origin_host_id": "host-origin",
            "status": "active",
            "deleted_at": "",
        }]

    monkeypatch.setattr(ownership, "read_user_workspaces", fake_read_user_workspaces)

    row = mgmt._annotate_workspace_row(host, {
        "id": ws.id,
        "sync_policy": "synced",
        "origin_host_id": str(host.host_id()),
    })

    assert row["origin_host_id"] == "host-origin"
    assert row["origin_host_label"] == "Origin Box"


def test_sync_status_scopes_user_plane_and_synced_fleet_stays_synced(host_env, monkeypatch):
    host = host_env
    owner = host.ensure_owner_user()
    host.create("syncedws", sync_policy="synced", sync_hosts=[])
    calls = []

    class FakeWsRt:
        def workspace_states(self):
            return {"syncedws": {"state": "synced", "pending_ops": 0,
                                 "last_synced_at": 1.0, "error": ""}}

        def hub_connected(self):
            return True

    class FakeUserRt:
        def user_plane_state(self, **kwargs):
            calls.append(kwargs)
            return {"state": "bootstrapping", "pending_ops": 0,
                    "last_synced_at": 0.0, "error": ""}

        def hub_connected(self):
            return True

    monkeypatch.setattr(mgmt, "_runtime", lambda: FakeWsRt())
    monkeypatch.setattr(mgmt, "_user_runtime", lambda: FakeUserRt())

    payload = mgmt._sync_status_payload()

    assert calls == [{"owner_uid": owner.id}]
    assert payload["synced_count"] == 1
    assert payload["total_count"] == 1
    assert payload["phase"] == "synced"

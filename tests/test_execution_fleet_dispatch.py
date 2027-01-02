"""Fleet-aware execution routing regressions for historical machine spellings."""
from __future__ import annotations

import io
import json

import pytest
from agents_store.db import connect

from klanker import msgsync, ownership
from klanker import remote_dispatch as rd
from klanker.session import bind_session, session_bind_gate, session_view
from tests.test_execution_fleet_integration import (  # noqa: F401 - pytest fixtures
    HUB_DID,
    SESSION_ID,
    WS_ID,
    fleet_state,
    fleet_wire,
)


class Handler:
    def __init__(self):
        self.headers = {}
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


def _proxying_hub(monkeypatch, admitted_device: str, calls: list[str]):
    class Hub:
        def connected_devices(self):
            return {admitted_device}

        def is_connected(self, device_id):
            return device_id == admitted_device

        def rpc_call(self, device_id, kind, req, timeout_sec=0):
            calls.append(device_id)
            yield {
                "status": 200,
                "content_type": "application/json",
                "body": json.dumps({"ok": True, "device": device_id}),
            }

    import agents_relay.channel as channel_mod

    monkeypatch.setattr(channel_mod, "hub", lambda: Hub())


class ShareHub:
    def __init__(self):
        self.ws_handler = None
        self.published = []

    def set_op_handler(self, handler):
        pass

    def set_ack_handler(self, handler):
        pass

    def set_ws_handler(self, handler):
        self.ws_handler = handler

    def broadcast(self, kind, payload, skip=frozenset()):
        pass

    def connected_devices(self):
        return []

    def publish(self, device_id, kind, payload):
        self.published.append((device_id, kind, payload))


def _close_sync_runtime(runtime) -> None:
    for worker in runtime._workers():
        try:
            worker.close()
        except Exception:  # noqa: BLE001
            pass


def _persisted_host(state, session_id: str = SESSION_ID) -> str:
    ws = state.host.workspace(WS_ID)
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    try:
        return str(session_view(conn, session_id).get("host") or "")
    finally:
        conn.close()


def _rebind(state, spelling: str, session_id: str = SESSION_ID) -> None:
    ws = state.host.workspace(WS_ID)
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    try:
        bind_session(conn, session_id, spelling, node="test")
    finally:
        conn.close()


def _message(state, session_id: str, node: str, text: str, ts: str) -> None:
    ws = state.host.workspace(WS_ID)
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    try:
        msgsync.ensure_domain(conn)
        origin = msgsync.actor("proj", node, session_id)
        entity = msgsync.message_entity(session_id, ts, "user", text)
        msgsync.ingest(
            conn,
            origin,
            msgsync.next_seq(conn, origin),
            f"{1_767_225_600_000 + len(text):013d}.00000.{node}",
            [
                (entity, "msg:session", session_id, True),
                (entity, "msg:role", "user", True),
                (entity, "msg:text", text, True),
                (entity, "msg:ts", ts, True),
                (entity, "msg:host", node, True),
            ],
        )
    finally:
        conn.close()


def test_alias_binding_uses_real_current_channel_without_rewrite(
        fleet_state, fleet_wire, monkeypatch):
    current = fleet_state.mac_credentials[2]
    calls: list[str] = []
    _proxying_hub(monkeypatch, current, calls)

    assert rd.resolve_session_host(SESSION_ID, WS_ID) == current
    handler = Handler()
    assert rd.remote_turn_dispatch(
        handler,
        "/v1/turn",
        {"session": SESSION_ID, "workspace": WS_ID, "text": "run"},
    ) is True

    assert handler.status == 200
    assert calls == [current]
    assert current not in fleet_state.mac_credentials[:2]
    assert _persisted_host(fleet_state) == fleet_state.mac_credentials[1]


def test_default_and_derived_owner_spellings_resolve_to_current_channel(
        fleet_state, fleet_wire):
    current = fleet_state.mac_credentials[2]
    owner_session = "sesfleetownerhint"

    # The workspace default is the oldest Mac alias in the fixture.  Routing
    # resolves it at read time but leaves workspace.json untouched.
    assert rd.resolve_session_host("sesfleetunbound", WS_ID) == current
    ws = fleet_state.host.workspace(WS_ID)
    assert str(ws.default_host or "") == fleet_state.mac_credentials[0]

    _message(fleet_state, owner_session, fleet_state.mac_credentials[0],
             "hello", "2026-01-01T00:00:00Z")
    assert rd._resolve_target(owner_session, WS_ID) == current

    # A new message from the old hub wins over the Mac default for this
    # chat only. It does not make that spelling a general execution grant.
    reset = fleet_state.old_hub_ids[1]
    _message(fleet_state, owner_session, reset, "later", "2026-01-02T00:00:00Z")
    assert rd._resolve_target(owner_session, WS_ID) == fleet_state.own_host
    assert rd._route_or_blocked(reset, WS_ID) == rd._BLOCKED_ROUTE

    conn = connect(ws.dir / "store.db", check_same_thread=False)
    try:
        assert str(session_view(conn, owner_session).get("host") or "") == ""
    finally:
        conn.close()


def test_self_reset_alias_needs_scoped_proof_and_never_self_heals(
        fleet_state, fleet_wire, monkeypatch, tmp_path):
    owner_scoped = fleet_state.old_hub_ids[0]
    binding_scoped = fleet_state.old_hub_ids[1]
    transfer_scoped = fleet_state.old_hub_ids[2]
    workdir = tmp_path / "not-a-repo"
    workdir.mkdir()
    monkeypatch.setenv("AGENTS_WORKSPACE", WS_ID)
    monkeypatch.setenv("AGENTS_WORKDIR", str(workdir))

    # Same user-plane DID + server shape alone is not execution proof.  The
    # exact reset row becomes routable only when the workspace scope names it
    # (execution.owner/default or a current durable session binding).
    assert rd._route_or_blocked(binding_scoped, WS_ID) == rd._BLOCKED_ROUTE
    assert rd._route_or_blocked(owner_scoped, WS_ID) == fleet_state.own_host

    _rebind(fleet_state, binding_scoped)
    assert rd.resolve_session_host(SESSION_ID, WS_ID) == fleet_state.own_host
    gate = session_bind_gate(SESSION_ID, "mcp.terminal.list")
    assert gate["bound"] is True
    assert gate["already_bound"] is True
    assert _persisted_host(fleet_state) == binding_scoped

    # Explicit owner-plane hub-transfer evidence is independently scoped and
    # does not require a workspace binding.
    ownership.merge_user_machine(
        fleet_state.host,
        fleet_state.owner_uid,
        fleet_state.own_host,
        hub_transfer={
            "target_host_id": fleet_state.own_host,
            "from_host_id": transfer_scoped,
            "requested_at": "2026-01-01T00:00:00Z",
            "nonce": "resetproof",
        },
    )
    assert rd._route_or_blocked(transfer_scoped, WS_ID) == fleet_state.own_host

    # Timestamp-only revocation is the same negative evidence as a status flip:
    # scoped proof never resurrects that reset spelling.
    ownership.merge_user_machine(
        fleet_state.host, fleet_state.owner_uid, transfer_scoped,
        revoked_at="2026-01-02T00:00:00Z")
    assert rd._route_or_blocked(transfer_scoped, WS_ID) == rd._BLOCKED_ROUTE

    unproven = "host_reset_unproven"
    _rebind(fleet_state, unproven)
    assert rd.resolve_session_host(SESSION_ID, WS_ID) == rd._BLOCKED_ROUTE
    gate = session_bind_gate(SESSION_ID, "mcp.terminal.list")
    assert gate["bound"] is False
    assert _persisted_host(fleet_state) == unproven

    did_only = "host_reset_did_only"
    ownership.upsert_user_machine(
        fleet_state.host,
        fleet_state.owner_uid,
        did_only,
        display_name="DID-only lookalike",
        role="host",
        os="linux",
        pubkey=HUB_DID,
        credential_ids=[],
        status="active",
    )
    _rebind(fleet_state, did_only)
    assert rd.resolve_session_host(SESSION_ID, WS_ID) == rd._BLOCKED_ROUTE
    assert _persisted_host(fleet_state) == did_only


def _assert_blocked_without_transport(fleet_state, monkeypatch) -> None:
    current = fleet_state.mac_credentials[2]
    calls: list[str] = []
    _proxying_hub(monkeypatch, current, calls)
    assert rd.resolve_session_host(SESSION_ID, WS_ID) == rd._BLOCKED_ROUTE
    handler = Handler()
    assert rd.remote_turn_dispatch(
        handler,
        "/v1/turn",
        {"session": SESSION_ID, "workspace": WS_ID, "text": "run"},
    ) is True
    assert handler.status == 503
    assert handler.json_body["error"] == "host_offline"
    assert handler.json_body["route_blocked"] is True
    assert calls == []


def test_revoked_current_channel_never_routes(
        fleet_state, fleet_wire, monkeypatch):
    ownership.revoke_user_device_everywhere(
        fleet_state.host, fleet_state.mac_credentials[2])
    _assert_blocked_without_transport(fleet_state, monkeypatch)
    assert _persisted_host(fleet_state) == fleet_state.mac_credentials[1]


def test_ambiguous_machine_binding_never_routes(
        fleet_state, fleet_wire, monkeypatch):
    ownership.merge_user_machine(
        fleet_state.host,
        fleet_state.owner_uid,
        fleet_state.pc_host,
        credential_ids=[fleet_state.pc_credential, fleet_state.mac_credentials[2]],
    )
    _assert_blocked_without_transport(fleet_state, monkeypatch)
    assert _persisted_host(fleet_state) == fleet_state.mac_credentials[1]


def test_workspace_excluded_sibling_never_routes(
        fleet_state, fleet_wire, monkeypatch):
    ownership.merge_user_device(
        fleet_state.host,
        fleet_state.owner_uid,
        fleet_state.mac_credentials[2],
        excluded_workspaces=[WS_ID],
    )
    _assert_blocked_without_transport(fleet_state, monkeypatch)
    assert _persisted_host(fleet_state) == fleet_state.mac_credentials[1]


def test_remote_machine_binding_never_standalone_self_heals(
        fleet_state, fleet_wire, monkeypatch, tmp_path):
    workdir = tmp_path / "not-a-repo"
    workdir.mkdir()
    monkeypatch.setenv("AGENTS_WORKSPACE", WS_ID)
    monkeypatch.setenv("AGENTS_WORKDIR", str(workdir))

    # The fixture is already bound to the secondary Mac alias.  Even with no
    # hub links/owned channel credentials (the old standalone shape), typed
    # fleet proof makes the Mac a real remote machine rather than a stale
    # pre-fleet spelling.
    gate = session_bind_gate(SESSION_ID, "mcp.terminal.list")
    assert gate["bound"] is False
    assert _persisted_host(fleet_state) == fleet_state.mac_credentials[1]


def test_unknown_binding_in_fleet_mode_never_standalone_self_heals(
        fleet_state, fleet_wire, monkeypatch, tmp_path):
    workdir = tmp_path / "not-a-repo"
    workdir.mkdir()
    monkeypatch.setenv("AGENTS_WORKSPACE", WS_ID)
    monkeypatch.setenv("AGENTS_WORKDIR", str(workdir))

    unknown = "dev_unknown_unproven_remote"
    _rebind(fleet_state, unknown)
    gate = session_bind_gate(SESSION_ID, "mcp.terminal.list")
    assert gate["bound"] is False
    assert _persisted_host(fleet_state) == unknown


def test_unproven_local_link_spelling_never_executes_locally(
        fleet_state, fleet_wire, monkeypatch):
    import json as _json

    path = fleet_state.host.clients / "hubs.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(_json.dumps({"hubs": {
        "hub-stale": {
            "device_id": "dev_stale_local_only",
            "owner_link": False,
            "hub_url": "https://hub.invalid",
        },
    }}), encoding="utf-8")
    stale = "dev_stale_local_only"
    monkeypatch.setenv("AGENTS_WORKSPACE", WS_ID)
    _rebind(fleet_state, stale)

    assert rd.resolve_session_host(SESSION_ID, WS_ID) == rd._BLOCKED_ROUTE
    gate = session_bind_gate(SESSION_ID, "mcp.terminal.list")
    assert gate["bound"] is False
    assert _persisted_host(fleet_state) == stale


def test_self_machine_with_eligible_channel_stays_local_for_gate_and_dispatch(
        fleet_state, fleet_wire, monkeypatch, tmp_path):
    from agents_relay.devices import mint_device

    own = fleet_state.own_host
    channel = "dev-self-net"
    mint_device(channel, label="Self network credential", host_id=own, role="host")
    workdir = tmp_path / "not-a-repo"
    workdir.mkdir()
    monkeypatch.setenv("AGENTS_WORKSPACE", WS_ID)
    monkeypatch.setenv("AGENTS_WORKDIR", str(workdir))
    _rebind(fleet_state, own)

    assert rd.resolve_session_host(SESSION_ID, WS_ID) == own
    gate = session_bind_gate(SESSION_ID, "mcp.terminal.list")
    assert gate["bound"] is True
    handler = Handler()
    assert rd.remote_turn_dispatch(
        handler,
        "/v1/turn",
        {"session": SESSION_ID, "workspace": WS_ID, "text": "run"},
    ) is False

    ownership.upsert_user_device(
        fleet_state.host, fleet_state.owner_uid, channel,
        label="revoked self credential", status="revoked")
    assert rd._route_or_blocked(channel, WS_ID) == rd._BLOCKED_ROUTE
    # The revoked credential is negative for its exact spelling, but it does
    # not delete the physical self machine's canonical local execution.
    assert rd._route_or_blocked(own, WS_ID) == own


def test_announce_replay_keeps_legacy_channel_machine_and_drops_revoked(
        tmp_path, monkeypatch):
    from agents_relay.devices import mint_device
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    host.clients.mkdir(parents=True, exist_ok=True)
    owner = host.ensure_owner_user()
    for device_id, label in (
            ("dev-owner", "Owner login"),
            ("dev-legacy", "Legacy login"),
            ("dev-revoked", "Revoked login")):
        mint_device(device_id, label=label, host_id=device_id, role="host")
    ownership.upsert_user_device(
        host, owner.id, "dev-revoked", label="revoked", status="revoked")
    host.update_user(
        owner.id,
        sync_policy="synced",
        sync_hosts=["dev-owner", "dev-legacy", "dev-revoked"],
    )
    host.create(
        "wlegacy",
        sync_policy="synced",
        sync_hosts=["dev-owner", "dev-legacy", "dev-revoked"],
        execution={"owner": "dev-owner", "failover": "none"},
    )
    runtime = SyncRuntime()
    hub = ShareHub()
    runtime.attach_hub(hub, {}, "hubNode")

    hub.ws_handler("dev-revoked", "ws:announce", {
        "ws": "forbidden", "sync_hosts": ["dev-revoked"], "seq": 1,
    })
    assert not host.workspace_exists("forbidden")

    hub.ws_handler("dev-owner", "ws:announce", {
        "ws": "wlegacy",
        "label": "legacy replay",
        "sync_hosts": ["dev-owner", "dev-legacy", "dev-revoked"],
        "seq": 1,
    })

    members = set(host.workspace("wlegacy").sync_hosts)
    assert "dev-owner" in members
    assert "dev-legacy" in members
    assert "dev-revoked" not in members

    from klanker.usersync import UserSyncRuntime

    assert UserSyncRuntime._user_allows_device(owner.id, "dev-legacy") is True
    assert UserSyncRuntime._user_allows_device(owner.id, "dev-revoked") is False
    _close_sync_runtime(runtime)


def test_revoked_machine_never_falls_into_unknown_device_passthrough(
        fleet_state, fleet_wire, monkeypatch):
    ownership.merge_user_machine(
        fleet_state.host, fleet_state.owner_uid, fleet_state.mac_host,
        status="revoked")
    _assert_blocked_without_transport(fleet_state, monkeypatch)
    assert _persisted_host(fleet_state) == fleet_state.mac_credentials[1]


def test_revoked_only_machine_evidence_never_reenters_legacy_passthrough(
        fleet_state, fleet_wire):
    for row in ownership.read_user_machines(fleet_state.host, fleet_state.owner_uid):
        ownership.merge_user_machine(
            fleet_state.host, fleet_state.owner_uid, row["host_id"],
            status="revoked")

    assert rd.resolve_session_host(SESSION_ID, WS_ID) == rd._BLOCKED_ROUTE
    assert _persisted_host(fleet_state) == fleet_state.mac_credentials[1]


def test_revoked_machineless_credential_never_uses_legacy_passthrough(
        fleet_state, monkeypatch):
    projection = {
        "machines": [],
        "channel_credentials": [{
            "device_id": "dev_revoked_machineless",
            "status": "revoked",
            "eligible": False,
            "channel_eligible": False,
        }],
        "historical_credentials": [],
        "bindings": [],
        "blocked": {"dev_revoked_machineless": "revoked"},
    }
    monkeypatch.setattr(
        rd, "_owner_fleet_context",
        lambda: (fleet_state.host, fleet_state.owner_uid, projection))

    assert rd._route_or_blocked("dev_revoked_machineless", WS_ID) == rd._BLOCKED_ROUTE


def test_fleet_projection_error_fail_closed(
        fleet_state, fleet_wire, monkeypatch):
    def _broken_projection(*args, **kwargs):
        raise RuntimeError("synthetic projection corruption")

    monkeypatch.setattr(ownership, "project_user_fleet", _broken_projection)
    assert rd.resolve_session_host(SESSION_ID, WS_ID) == rd._BLOCKED_ROUTE
    assert _persisted_host(fleet_state) == fleet_state.mac_credentials[1]


def test_foreign_only_claim_never_uses_legacy_passthrough(fleet_state, fleet_wire):
    foreign_only = "dev_foreign_only"
    _rebind(fleet_state, foreign_only)
    assert rd.resolve_session_host(SESSION_ID, WS_ID) == rd._BLOCKED_ROUTE
    assert _persisted_host(fleet_state) == foreign_only


def test_multiple_unrevoked_channels_are_never_guessed(
        fleet_state, fleet_wire, monkeypatch):
    extra = "dev_mac_second_current"
    ownership.upsert_user_device(fleet_state.host, fleet_state.owner_uid, extra)
    ownership.merge_user_machine(
        fleet_state.host, fleet_state.owner_uid, fleet_state.mac_host,
        credential_ids=[*fleet_state.mac_credentials, extra],
    )
    monkeypatch.setattr(rd, "_connected_channel_devices", lambda: set())

    assert rd.resolve_session_host(SESSION_ID, WS_ID) == rd._BLOCKED_ROUTE
    assert _persisted_host(fleet_state) == fleet_state.mac_credentials[1]


def test_exact_current_channel_survives_multi_credential_history(
        fleet_state, fleet_wire, monkeypatch):
    extra = "dev_mac_second_current"
    ownership.upsert_user_device(fleet_state.host, fleet_state.owner_uid, extra)
    ownership.merge_user_machine(
        fleet_state.host, fleet_state.owner_uid, fleet_state.mac_host,
        credential_ids=[*fleet_state.mac_credentials, extra],
    )
    monkeypatch.setattr(rd, "_connected_channel_devices", lambda: set())
    _rebind(fleet_state, fleet_state.mac_credentials[2])

    assert rd.resolve_session_host(SESSION_ID, WS_ID) == fleet_state.mac_credentials[2]
    assert _persisted_host(fleet_state) == fleet_state.mac_credentials[2]


def test_forward_abi_refuses_blocked_route(fleet_state, fleet_wire):
    from klanker.kernel.turns import HostUnreachable

    with pytest.raises(HostUnreachable):
        rd.forward_abi_call(rd._BLOCKED_ROUTE, {"schema": "abi/v1"}, 0)


def test_spoke_reaches_only_its_admitted_owner_hub(fleet_state, fleet_wire):
    host = fleet_state.host
    hub = "host_remote_hub"
    local = "dev_spoke"
    ownership.upsert_user_machine(
        host, fleet_state.owner_uid, hub, role="hub", credential_ids=["old-a", "old-b"],
        status="active")
    ownership.merge_user_machine(
        host, fleet_state.owner_uid, fleet_state.own_host, credential_ids=[local])
    _rebind(fleet_state, hub)
    assert rd.resolve_session_host(SESSION_ID, WS_ID) == rd._BLOCKED_ROUTE

    (host.clients / "hubs.json").write_text(json.dumps({"hubs": {hub: {
        "device_id": local, "owner_link": True, "hub_url": "https://hub.invalid",
    }}}), encoding="utf-8")
    assert rd.resolve_session_host(SESSION_ID, WS_ID) == hub
    for alias in ("old-a", "old-b"):
        _rebind(fleet_state, alias)
        assert rd.resolve_session_host(SESSION_ID, WS_ID) == hub
    assert rd.fleet_channel_for_identity(hub, ws_id=WS_ID) == ""
    ownership.upsert_user_device(host, fleet_state.owner_uid, local, status="revoked")
    assert rd.resolve_session_host(SESSION_ID, WS_ID) == rd._BLOCKED_ROUTE


def test_revoked_exact_local_spelling_never_falls_back_to_local(
        fleet_state, fleet_wire):
    current = "dev_self_current_revoked_later"
    hubs_path = fleet_state.host.clients / "hubs.json"
    hubs_path.write_text(json.dumps({"hubs": {
        "hub-local": {
            "device_id": current,
            "owner_link": True,
            "hub_url": "https://hub.invalid",
        },
    }}), encoding="utf-8")
    ownership.merge_user_machine(
        fleet_state.host,
        fleet_state.owner_uid,
        fleet_state.own_host,
        credential_ids=[current],
    )
    _rebind(fleet_state, current)
    assert rd.resolve_session_host(SESSION_ID, WS_ID) == fleet_state.own_host

    ownership.upsert_user_device(
        fleet_state.host,
        fleet_state.owner_uid,
        current,
        label="stale local spelling",
        status="revoked",
    )

    assert rd.resolve_session_host(SESSION_ID, WS_ID) == rd._BLOCKED_ROUTE
    assert _persisted_host(fleet_state) == current

    fleet_state.host.update_workspace(WS_ID, default_host=current)
    assert rd.resolve_session_host("ses-unbound-revoked-default", WS_ID) == rd._BLOCKED_ROUTE

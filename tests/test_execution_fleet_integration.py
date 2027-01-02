"""End-to-end execution-fleet regression over the real HTTP management surface.

The fixture models a persisted pre-reconcile owner fleet whose legacy
``sync_hosts`` projections contain eight ids: three credentials of one Mac
(only one of them still present in the transport registry), one registered
PC credential, and four credential-less hub host ids produced across host-id
resets (one of them is the current self host).  The HTTP host projection must
present those eight ids as three execution targets — self/hub, Mac, PC — even
before any ownership reconcile runs.

The foreign-user rows are deliberate hostile evidence: a matching DID or a
re-claimed credential in another account never authorizes merging or relabels
an owner-fleet machine.
"""
from __future__ import annotations

from dataclasses import dataclass
from types import SimpleNamespace

import pytest
from agents_store.db import connect
from agents_workspace import Host

from klanker import mgmt
from klanker import ownership
from klanker import remote_dispatch as rd
from klanker.session import bind_session

WS_ID = "fleetws"
SESSION_ID = "sesfleetbinding"
HUB_DID = "did:key:zSyntheticFleetHub"
MAC_LABEL = "Fleet Mac"
PC_LABEL = "Fleet PC"
SELF_LABEL = "Fleet Hub"
FOREIGN_LABEL = "Foreign Lookalike"


@dataclass(frozen=True)
class FleetState:
    host: Host
    owner_uid: str
    own_host: str
    mac_host: str
    pc_host: str
    mac_credentials: tuple[str, str, str]
    pc_credential: str
    old_hub_ids: tuple[str, str, str]
    legacy_member_ids: tuple[str, ...]


class HttpDouble:
    """The established mgmt dispatch harness: minimal relay handler edge."""

    def __init__(self, path: str, *, ctx: dict | None = None):
        self.path = path
        self.relay_secret = "sec"
        self._ctx = ctx if ctx is not None else {"kind": "admin"}
        self.server = SimpleNamespace(spoke_hosts_fn=None)
        self.error = None
        self.json_body = None

    def _auth_ctx(self):
        return self._ctx

    def _read_json(self):
        return {}

    def _write_json(self, payload, status):
        self.json_body = (status, payload)

    def send_error(self, code, msg=""):
        self.error = (code, msg)


def call(h: HttpDouble, method: str) -> HttpDouble:
    assert mgmt._dispatch(h, method) is True
    return h


def get_json(path: str) -> dict:
    h = call(HttpDouble(path), "GET")
    assert h.error is None, h.error
    status, payload = h.json_body
    assert status == 200, payload
    assert payload.get("ok") is True, payload
    return payload


@pytest.fixture
def authed(monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)


@pytest.fixture
def fleet_state(tmp_path, monkeypatch):
    """Real isolated host/user/workspace stores in the persisted legacy shape.

    No reconcile or enrollment pass runs here.  The test itself must prove
    that the read path understands the already-persisted evidence.
    """
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    host.clients.mkdir(parents=True, exist_ok=True)
    owner = host.ensure_owner_user()
    own_host = str(host.host_id())
    host.set_host_label(SELF_LABEL)

    mac_host = "host_mac_machine"
    pc_host = "host_pc_machine"
    mac_credentials = ("dev_mac_alpha", "dev_mac_beta", "dev_mac_pair")
    pc_credential = "dev_pc_pair"
    old_hub_ids = ("host_reset_alpha", "host_reset_beta", "host_reset_gamma")
    hub_ids = (*old_hub_ids, own_host)
    legacy_member_ids = (*mac_credentials, pc_credential, *hub_ids)
    assert len(legacy_member_ids) == 8

    ownership.upsert_user_machine(
        host, owner.id, mac_host,
        display_name=MAC_LABEL,
        role="host",
        os="macos",
        pubkey="did:key:zSyntheticMac",
        credential_ids=list(mac_credentials),
        status="active",
    )
    ownership.upsert_user_machine(
        host, owner.id, pc_host,
        display_name=PC_LABEL,
        role="host",
        os="windows",
        pubkey="did:key:zSyntheticPc",
        credential_ids=[pc_credential],
        status="active",
    )
    # Four credential-less hub identities, all active and carrying the same
    # machine DID.  In the owner plane this is reset evidence around the one
    # current self row; it is not a licence to merge across accounts.
    for host_id in hub_ids:
        ownership.upsert_user_machine(
            host, owner.id, host_id,
            display_name=SELF_LABEL,
            role="hub",
            host_kind="server",
            os="linux",
            pubkey=HUB_DID,
            credential_ids=[],
            status="active",
        )

    from agents_relay.devices import mint_device

    # Exactly one Mac credential and the PC credential remain paired transport
    # credentials.  The other two Mac credentials exist only in the canonical
    # machine row, as they do after re-pairing/registry cleanup.
    mint_device(mac_credentials[2], label=MAC_LABEL, host_id=mac_host, role="host")
    mint_device(pc_credential, label=PC_LABEL, host_id=pc_host, role="host")

    ws = host.create(WS_ID, label="Fleet Workspace")
    host.update_workspace(
        WS_ID,
        sync_policy="synced",
        sync_hosts=list(legacy_member_ids),
        default_host=mac_credentials[0],
        execution={"owner": old_hub_ids[0], "failover": "none"},
    )
    host.update_user(
        owner.id,
        sync_policy="synced",
        sync_hosts=list(legacy_member_ids),
    )

    # Cross-account lookalikes must stay inert: same hub DID on a foreign
    # self-claim and a foreign claim to one owner credential are both hostile
    # input, never merge authorization.
    foreign = host.user("u_foreign").init(did="did:key:zSyntheticForeign")
    ownership.upsert_user_machine(
        host, foreign.id, own_host,
        display_name=FOREIGN_LABEL,
        role="hub",
        pubkey=HUB_DID,
        credential_ids=[],
        status="active",
    )
    ownership.upsert_user_machine(
        host, foreign.id, "host_foreign_mac_claim",
        display_name=FOREIGN_LABEL,
        role="host",
        pubkey="did:key:zSyntheticMac",
        credential_ids=[mac_credentials[0]],
        status="active",
    )
    ownership.upsert_user_machine(
        host, foreign.id, "host_foreign_only",
        display_name=FOREIGN_LABEL,
        role="host",
        pubkey="did:key:zSyntheticForeignOnly",
        credential_ids=["dev_foreign_only"],
        status="active",
    )
    host.update_user(
        foreign.id,
        sync_policy="synced",
        sync_hosts=[own_host, mac_credentials[0], "dev_foreign_only"],
    )

    # A durable session binding to a secondary Mac alias uses the real
    # workspace store.  No message/persona projection is needed for routing.
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    try:
        bind_session(conn, SESSION_ID, mac_credentials[1], node=mac_host)
    finally:
        conn.close()

    return FleetState(
        host=host,
        owner_uid=owner.id,
        own_host=own_host,
        mac_host=mac_host,
        pc_host=pc_host,
        mac_credentials=mac_credentials,
        pc_credential=pc_credential,
        old_hub_ids=old_hub_ids,
        legacy_member_ids=legacy_member_ids,
    )


@pytest.fixture
def fleet_wire(monkeypatch, fleet_state):
    """Live wire facts for the synthetic fleet: Mac online, PC offline."""
    mac_paired = fleet_state.mac_credentials[2]
    pc = fleet_state.pc_credential

    class Channel:
        def connected_devices(self):
            return {mac_paired}

        def presence(self, device_id):
            if device_id == mac_paired:
                return {"connected": True, "status": "busy", "ts": 123.0}
            if device_id == pc:
                return {"connected": False, "status": "busy", "ts": 122.0}
            return {}

    class LeaseBook:
        def snapshot(self):
            return [{
                "ws": WS_ID,
                "session": SESSION_ID,
                "holder": fleet_state.mac_credentials[0],
                "run_id": "runfleet1",
                "fence": 7,
                "expires_in": 30.0,
            }]

    import agents_relay.channel as channel_mod
    import agents_relay.leases as leases_mod

    monkeypatch.setattr(channel_mod, "hub", lambda: Channel())
    monkeypatch.setattr(leases_mod, "hub_leases", lambda: LeaseBook())
    return fleet_state


def _rows_by_machine_host(payload: dict) -> dict[str, dict]:
    rows = payload.get("hosts")
    assert isinstance(rows, list), payload
    return {str(row.get("host_id") or ""): row for row in rows if isinstance(row, dict)}


def _assert_three_http_targets(payload: dict, state: FleetState) -> dict[str, dict]:
    rows = payload.get("hosts")
    assert isinstance(rows, list), payload
    assert len(rows) == 3, rows

    by_host = _rows_by_machine_host(payload)
    assert set(by_host) == {state.own_host, state.mac_host, state.pc_host}

    self_row = by_host[state.own_host]
    mac_row = by_host[state.mac_host]
    pc_row = by_host[state.pc_host]
    assert self_row["self"] is True
    assert sum(bool(row.get("self")) for row in rows) == 1
    assert self_row["label"] == SELF_LABEL
    assert mac_row["label"] == MAC_LABEL
    assert pc_row["label"] == PC_LABEL

    # Workspace execution metadata uses historical aliases.  The HTTP rows
    # keep those aliases valid by annotating the canonical targets they name:
    # the pre-reset hub owner is the self/hub machine, and the default-host
    # credential alias is the Mac.
    assert self_row["role"] == "owner"
    assert mac_row["role"] == "default"

    # Presence is a property of the machine, not of whichever credential row
    # happened to be expanded first: one online Mac credential makes the one
    # Mac target online; the disconnected PC stays offline; self is online.
    assert self_row["online"] is True
    assert mac_row["online"] is True
    assert pc_row["online"] is False

    # Reset-hub ids are aliases of the self target, never independent raw
    # picker rows.  The current self id is of course allowed on the self row.
    flat_ids = {
        str(value)
        for row in rows
        for value in (row.get("device_id"), row.get("host_id"))
        if str(value or "")
    }
    assert not flat_ids.intersection(state.old_hub_ids)

    # Foreign-account DID/credential lookalikes neither appear nor relabel the
    # owner fleet.
    assert all(row.get("label") != FOREIGN_LABEL for row in rows)
    assert "host_foreign_mac_claim" not in flat_ids
    return by_host


def test_workspace_hosts_collapses_eight_legacy_ids_to_three_targets(
        fleet_state, fleet_wire, authed):
    ws = fleet_state.host.workspace(WS_ID)
    owner = fleet_state.host.user(fleet_state.owner_uid)
    assert tuple(ws.sync_hosts) == fleet_state.legacy_member_ids
    assert tuple(owner.sync_hosts) == fleet_state.legacy_member_ids

    payload = get_json(f"/v1/workspaces/{WS_ID}/hosts")
    by_host = _assert_three_http_targets(payload, fleet_state)

    # A lease acquired under one secondary Mac credential remains valid, but
    # is projected onto the single Mac execution target rather than creating
    # a raw credential row.
    mac_row = by_host[fleet_state.mac_host]
    leases = mac_row.get("leases") or []
    assert len(leases) == 1
    assert leases[0]["session"] == SESSION_ID
    assert leases[0]["run_id"] == "runfleet1"
    assert sum(len(row.get("leases") or []) for row in payload["hosts"]) == 1

    # A durable binding to another Mac alias routes to that same machine.  A
    # durable binding to a pre-reset hub id is local-self execution, never a
    # fourth ghost target.
    routed_mac = rd.resolve_session_host(SESSION_ID, WS_ID)
    assert routed_mac == fleet_state.mac_credentials[2]

    conn = connect(ws.dir / "store.db", check_same_thread=False)
    try:
        bind_session(conn, SESSION_ID, fleet_state.old_hub_ids[0], node=fleet_state.own_host)
    finally:
        conn.close()
    routed_reset_hub = rd.resolve_session_host(SESSION_ID, WS_ID)
    assert routed_reset_hub == fleet_state.own_host




def test_reconcile_replay_reload_and_permissions_keep_three_targets(
        fleet_state, fleet_wire, authed, monkeypatch):
    host = fleet_state.host
    ws = host.workspace(WS_ID)
    good = {fleet_state.mac_credentials[2], fleet_state.pc_credential}

    # The pre-reconcile route is already canonical.  The marker models the
    # completed uid-v2 cutover: after that point local positive transport
    # evidence participates in reconcile.  Reconcile then projects the same
    # channel set into both legacy ACL views; replaying it is idempotent and
    # does not resurrect aliases.
    assert rd.resolve_session_host(SESSION_ID, WS_ID) == fleet_state.mac_credentials[2]
    mirrored = ownership.reconcile_user_device_directory(host, strict=True)
    assert set(mirrored["devices"]) == good
    ownership.mark_uid_v2_complete(host)
    first = ownership.reconcile_user_sync_hosts(host, force=True)
    assert set(first["hosts"]) == good
    assert set(host.user(fleet_state.owner_uid).sync_hosts) == good
    effective = ownership.compile_workspace_devices(host, ws, strict=False)
    assert set(effective) == good
    assert ownership.project_workspace_devices(host, ws, effective, cataloged=True) is True
    assert set(host.workspace(WS_ID).sync_hosts or ()) == good

    replay = ownership.reconcile_user_sync_hosts(host, force=True)
    assert replay["changed"] is False
    ws = host.workspace(WS_ID)
    assert ownership.project_workspace_devices(host, ws, effective, cataloged=True) is False

    # Reload the host/workspace/session stores from disk rather than reusing
    # in-memory object state.  The durable session still spells the old Mac
    # credential; only routing resolves it, nothing rewrites history.
    reloaded = Host.from_env()
    assert set(reloaded.user(fleet_state.owner_uid).sync_hosts) == good
    assert set(reloaded.workspace(WS_ID).sync_hosts or ()) == good
    conn = connect(reloaded.workspace(WS_ID).dir / "store.db", check_same_thread=False)
    try:
        from klanker.session import session_view

        assert session_view(conn, SESSION_ID)["host"] == fleet_state.mac_credentials[1]
    finally:
        conn.close()

    payload = get_json(f"/v1/workspaces/{WS_ID}/hosts")
    _assert_three_http_targets(payload, fleet_state)
    assert rd.resolve_session_host(SESSION_ID, WS_ID) == fleet_state.mac_credentials[2]

    # Device callers use the same workspace admission boundary after the
    # projection.  Current channels may read even while offline; alias-only
    # credentials and foreign/unadmitted devices may not.
    from agents_workspace import Workspace

    monkeypatch.setattr(Workspace, "allows_device", Workspace.allows_device)
    ownership.install_atomic_workspace_admission()
    for device_id in sorted(good):
        h = call(HttpDouble(
            f"/v1/workspaces/{WS_ID}/hosts",
            ctx={"kind": "device", "device_id": device_id, "role": "host"},
        ), "GET")
        assert h.error is None
        assert h.json_body[0] == 200
    for device_id in (fleet_state.mac_credentials[0], "dev_foreign"):
        h = call(HttpDouble(
            f"/v1/workspaces/{WS_ID}/hosts",
            ctx={"kind": "device", "device_id": device_id, "role": "host"},
        ), "GET")
        assert h.error is not None
        assert h.error[0] == 403

    # The user-plane ACL uses the same typed distinction: current channel
    # credentials pass; machine host_ids, credentialless reset spellings,
    # alias-only credentials, and foreign-only claims never do.
    from klanker.usersync import UserSyncRuntime
    from klanker.wssync import (
        _execution_owner_device,
        _owner_announce_authorized,
        _owner_fleet_negative_ids,
        _owner_member_channel,
    )

    uid = fleet_state.owner_uid
    assert UserSyncRuntime._user_allows_device(uid, fleet_state.mac_credentials[2])
    assert UserSyncRuntime._user_allows_device(uid, fleet_state.pc_credential)
    for spelling in (
            fleet_state.mac_host, fleet_state.pc_host, fleet_state.own_host,
            *fleet_state.old_hub_ids,
            fleet_state.mac_credentials[0], fleet_state.mac_credentials[1],
            "dev_foreign_only"):
        assert not UserSyncRuntime._user_allows_device(uid, spelling), spelling
    negative = _owner_fleet_negative_ids(host)
    assert {fleet_state.mac_host, fleet_state.pc_host, fleet_state.own_host,
            *fleet_state.old_hub_ids,
            fleet_state.mac_credentials[0], fleet_state.mac_credentials[1]} <= negative
    assert not {fleet_state.mac_credentials[2], fleet_state.pc_credential} & negative

    # Workspace control authorization resolves the historic owner spelling to
    # its current admitted channel.  Raw equality with the alias is not
    # authority, even when the sender uses exactly that persisted spelling.
    owner_alias = fleet_state.mac_credentials[0]
    members = set(good)
    assert _owner_member_channel(host, owner_alias, WS_ID) == fleet_state.mac_credentials[2]
    assert _owner_member_channel(host, fleet_state.old_hub_ids[0], WS_ID) == ""
    assert _owner_member_channel(host, "dev_foreign_only", WS_ID) == ""
    assert _execution_owner_device(
        host, owner_alias, fleet_state.mac_credentials[2], ws_id=WS_ID)
    assert not _execution_owner_device(host, owner_alias, owner_alias, ws_id=WS_ID)
    assert not _execution_owner_device(host, owner_alias, "dev_foreign_only", ws_id=WS_ID)
    assert _owner_announce_authorized(
        host, fleet_state.mac_credentials[2], "host", owner_alias, members,
        ws_id=WS_ID)
    assert not _owner_announce_authorized(
        host, owner_alias, "host", owner_alias, members | {owner_alias},
        ws_id=WS_ID)
    assert not _owner_announce_authorized(
        host, fleet_state.mac_credentials[2], "client", owner_alias, members,
        ws_id=WS_ID)
    assert not _owner_announce_authorized(
        host, fleet_state.pc_credential, "host", owner_alias, members,
        ws_id=WS_ID)
    assert not _owner_announce_authorized(
        host, "dev_foreign_only", "host", owner_alias,
        members | {"dev_foreign_only"}, ws_id=WS_ID)

    # Scrub authority is live positive channel authority too.  A revoked
    # credential remains closed even when its transport-registry row is still
    # present during a partially replicated revocation.
    from klanker.wssync import _sender_scrub_authorizer

    assert _sender_scrub_authorizer(fleet_state.mac_credentials[2], WS_ID)("actor", None)
    from agents_relay.devices import mint_device

    mint_device(owner_alias, label=MAC_LABEL, host_id=fleet_state.mac_host, role="host")
    ownership.merge_user_device(host, uid, owner_alias, status="revoked")
    assert not _sender_scrub_authorizer(owner_alias, WS_ID)("actor", None)


def test_sidebar_hosts_match_workspace_hosts_without_cross_account_leakage(
        fleet_state, fleet_wire, authed):
    direct = get_json(f"/v1/workspaces/{WS_ID}/hosts")
    sidebar = get_json(f"/v1/sidebar?workspace={WS_ID}&refresh=1")

    assert sidebar["active_workspace"] == WS_ID
    rows = sidebar.get("hosts_by_workspace", {}).get(WS_ID)
    assert isinstance(rows, list), sidebar
    sidebar_payload = {"hosts": rows}
    _assert_three_http_targets(sidebar_payload, fleet_state)

    def projection(payload_rows):
        return sorted(
            (
                str(row.get("host_id") or ""),
                str(row.get("device_id") or ""),
                str(row.get("label") or ""),
                bool(row.get("self")),
                bool(row.get("online")),
                len(row.get("leases") or []),
            )
            for row in payload_rows
        )

    assert projection(rows) == projection(direct["hosts"])

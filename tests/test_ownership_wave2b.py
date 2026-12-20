"""OWN-2/OWN-3 backend wave tests."""
from __future__ import annotations

import json

import pytest
from agents_workspace import Host

from klanker import mgmt


@pytest.fixture
def host_env(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    return Host.from_env()


def test_shared_workspace_compiles_user_device_union_and_revocation_closes(host_env):
    from klanker.blobfetch import _compiled_workspace_devices
    from klanker.ownership import (
        compile_workspace_devices,
        merge_user_device,
        upsert_user_device,
        upsert_workspace_member,
    )
    from klanker.wssync import sync_workspaces

    host = host_env
    owner = host.ensure_owner_user()
    bob = "u_bob12345678"
    ws = host.create("sharedws", sync_policy="synced", sync_hosts=[])
    upsert_user_device(host, owner.id, "alice-pc", label="Alice PC")
    upsert_user_device(host, owner.id, "alice-vps", label="Alice VPS")
    upsert_user_device(host, bob, "bob-laptop", label="Bob Laptop")
    upsert_workspace_member(ws, bob, role="member", granted_by=owner.id)

    assert compile_workspace_devices(host, ws) == frozenset({"alice-pc", "alice-vps", "bob-laptop"})
    assert sync_workspaces()["sharedws"]["hosts"] == frozenset({"alice-pc", "alice-vps", "bob-laptop"})
    assert _compiled_workspace_devices(ws) == frozenset({"alice-pc", "alice-vps", "bob-laptop"})

    merge_user_device(host, bob, "bob-laptop", status="revoked")
    assert compile_workspace_devices(host, ws) == frozenset({"alice-pc", "alice-vps"})
    assert "bob-laptop" not in _compiled_workspace_devices(ws)

    upsert_workspace_member(ws, bob, role="member", status="revoked")
    merge_user_device(host, bob, "bob-laptop", status="active", revoked_at=None)
    assert compile_workspace_devices(host, ws) == frozenset({"alice-pc", "alice-vps"})
    assert "bob-laptop" not in _compiled_workspace_devices(ws)


def test_shared_ws_invite_guest_survives_compile_transition(host_env, monkeypatch):
    """Pre-uid invite guests are not clobbered while uid binding converges."""
    from klanker.ownership import compile_workspace_devices, mark_uid_v2_complete, upsert_user_device

    host = host_env
    owner = host.ensure_owner_user()
    ws = host.create("guestws", sync_policy="shared", sync_hosts=["guestdev"])
    upsert_user_device(host, owner.id, "ownerdev")
    mark_uid_v2_complete(host)

    import agents_relay.devices as devices
    monkeypatch.setattr(devices, "load_devices", lambda: {
        "guestdev": {"role": "ws_member", "allowlist": ["guestws"]},
    })
    assert compile_workspace_devices(host, ws) == frozenset({"ownerdev", "guestdev"})

    # On the authoritative hub an unknown/deleted guest registry row closes.
    monkeypatch.setattr(devices, "load_devices", lambda: {})
    assert compile_workspace_devices(host, ws) == frozenset({"ownerdev"})

    # A spoke is not guest-registry authority: it preserves the already closed
    # foreign projection row instead of re-announcing a smaller member set.
    hubs = host.clients / "hubs.json"
    hubs.parent.mkdir(parents=True, exist_ok=True)
    hubs.write_text(json.dumps({"hubs": {"hub": {"device_id": "ownerdev"}}}), encoding="utf-8")
    assert compile_workspace_devices(host, ws) == frozenset({"ownerdev", "guestdev"})


def test_legacy_local_execution_owner_remains_workspace_owner(host_env):
    from klanker.ownership import compile_workspace_devices, enroll_local_workspaces, read_user_workspaces, upsert_user_device

    host = host_env
    owner = host.ensure_owner_user()
    ws = host.create("legacylocal", execution={"owner": "local"}, sync_policy="synced", sync_hosts=[])
    upsert_user_device(host, owner.id, "fleetdev")

    enroll_local_workspaces(host)
    row = next(row for row in read_user_workspaces(host, owner.id)
               if row["workspace_id"] == "legacylocal")
    assert row["role"] == "owner"
    assert compile_workspace_devices(host, ws) == frozenset({"fleetdev"})


def test_user_ws_catalog_merge_is_additive_set_union(tmp_path):
    from klanker.ownership import upsert_store_record, user_ws_entity
    from klanker.usersync import UserSync

    uid = "u_test"
    dir_a = tmp_path / "user-a"
    dir_b = tmp_path / "user-b"
    for path in (dir_a, dir_b):
        path.mkdir(parents=True)
    rows_a = {
        "user_ws:workspace_id": "mainpc",
        "user_ws:role": "owner",
        "user_ws:status": "active",
    }
    rows_b = {
        "user_ws:workspace_id": "online",
        "user_ws:role": "owner",
        "user_ws:status": "active",
    }
    assert upsert_store_record(dir_a / "store.db", user_ws_entity(uid, "mainpc"), rows_a, node="nodeA")
    assert upsert_store_record(dir_b / "store.db", user_ws_entity(uid, "online"), rows_b, node="nodeB")

    a2b, b2a = [], []
    a = UserSync(uid, dir_a, "nodeA", "hub", lambda k, p: a2b.append((k, p)), origin_only=True)
    b = UserSync(uid, dir_b, "nodeB", "nodeA", lambda k, p: b2a.append((k, p)))
    try:
        a.drain()
        b.drain()
        for _ in range(8):
            if not a2b and not b2a:
                break
            left, right = a2b[:], b2a[:]
            a2b.clear()
            b2a.clear()
            for kind, payload in left:
                if kind == "user:op":
                    b.on_op(payload)
                elif kind == "user:ack":
                    b.on_ack(payload)
            for kind, payload in right:
                if kind == "user:op":
                    a.on_op(payload)
                elif kind == "user:ack":
                    a.on_ack(payload)
        from agents_store import connect

        for path in (dir_a, dir_b):
            conn = connect(path / "store.db")
            try:
                rows = {
                    str(e): str(v)
                    for e, v in conn.execute(
                        "SELECT e, v FROM v_current WHERE a = 'user_ws:workspace_id'")
                }
            finally:
                conn.close()
            assert sorted(rows.values()) == ["mainpc", "online"]
    finally:
        a.close()
        b.close()


def test_pre_uid_backup_and_custom_default_persona_rescue(host_env):
    from klanker.usermigrate import ensure_pre_uid_v2_backup, rescue_legacy_default_personas

    host = host_env
    ws = host.create("webengine", label="web-engine")
    manifest = ws.dir / "personas" / "default" / "persona.json"
    data = json.loads(manifest.read_text(encoding="utf-8"))
    data["name"] = "alak"
    data["system_prompt"] = "custom oracle"
    manifest.write_text(json.dumps(data), encoding="utf-8")
    (host.dir / "users.json").write_text(json.dumps({"users": {}}), encoding="utf-8")
    (ws.dir / "store.db").write_bytes(b"store-bytes")

    backup = ensure_pre_uid_v2_backup(host)
    assert backup is not None and backup.name.startswith("pre-uid-v2-")
    assert (backup / "users.json").is_file()
    assert (backup / "workspaces" / ws.id / "workspace.json").is_file()
    assert (backup / "workspaces" / ws.id / "store.db").read_bytes() == b"store-bytes"
    assert ensure_pre_uid_v2_backup(host) == backup

    rescued = rescue_legacy_default_personas(host)
    assert rescued == {ws.id: "alak"}
    rescued_row = json.loads((ws.dir / "personas" / "alak" / "persona.json").read_text(encoding="utf-8"))
    assert rescued_row["role"] == "specialist"
    assert rescued_row["migrated_from"] == "default"
    assert rescued_row["name"] == "alak"
    assert manifest.is_file(), "legacy default source is never deleted"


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


@pytest.fixture
def authed(monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)


def test_devices_http_list_pair_revoke_and_sync_config(host_env, authed):
    from agents_relay.devices import load_devices, mint_device

    from klanker.ownership import owner_uid, read_device_sync, read_user_devices, upsert_user_device

    host = host_env
    owner = host.ensure_owner_user()
    mint_device("dev-a", label="Device A", host_id=str(host.host_id()), role="host")
    upsert_user_device(host, owner.id, "dev-a", label="Device A")

    h = call(H("/v1/devices"), "GET")
    assert h.error is None
    status, payload = h.json_body
    assert status == 200
    assert payload["uid"] == owner_uid(host)
    assert payload["devices"][0]["device_id"] == "dev-a"

    h = call(H("/v1/devices/pair", body={"ttl_sec": 30}), "POST")
    assert h.error is None
    assert h.json_body[0] == 201
    assert h.json_body[1]["mode"] == "remote"
    assert h.json_body[1]["code"]

    h = call(H("/v1/devices/sync-config", body={
        "device_id": "dev-a",
        "sync_mode": "metadata-only",
        "excluded_workspaces": ["secretws"],
    }), "PATCH")
    assert h.error is None
    assert h.json_body[0] == 200
    assert h.json_body[1]["sync_mode"] == "metadata-only"
    assert h.json_body[1]["excluded_workspaces"] == ["secretws"]
    assert read_device_sync(host)["devices"]["dev-a"]["excluded_workspaces"] == ["secretws"]
    from klanker.ownership import local_discovery_exclusions

    assert local_discovery_exclusions(host) == {"*", "secretws"}

    h = call(H("/v1/devices/sync-config", body={
        "device_id": "dev-never-paired",
        "sync_mode": "full",
    }), "PATCH")
    assert h.error is not None and h.error[0] == 400
    assert not any(row.get("device_id") == "dev-never-paired"
                   for row in read_user_devices(host, owner.id))

    h = call(H("/v1/devices/dev-a/revoke"), "POST")
    assert h.error is None
    assert h.json_body[0] == 200
    assert h.json_body[1]["transport_revoked"] is True
    assert "dev-a" not in load_devices()
    h = call(H("/v1/devices"), "GET")
    row = next(r for r in h.json_body[1]["devices"] if r["device_id"] == "dev-a")
    assert row["status"] == "revoked"


def test_device_cli_list_sync_config_and_revoke(host_env, capsys):
    from argparse import Namespace

    from agents_relay.devices import load_devices, mint_device

    from klanker.devices_cli import cmd_device_list, cmd_device_revoke, cmd_device_sync_config
    from klanker.ownership import owner_uid, read_user_devices, upsert_user_device

    host = host_env
    owner = host.ensure_owner_user()
    mint_device("dev-cli", label="CLI Device", host_id=str(host.host_id()), role="host")
    upsert_user_device(host, owner.id, "dev-cli", label="CLI Device")

    assert cmd_device_list(Namespace(json=True)) == 0
    listed = json.loads(capsys.readouterr().out)
    assert listed["devices"][0]["device_id"] == "dev-cli"

    assert cmd_device_sync_config(Namespace(
        device_id="dev-cli", sync_mode="full", exclude="secretws")) == 0
    assert cmd_device_revoke(Namespace(device_id="dev-cli")) == 0
    out = capsys.readouterr().out
    assert "transport credential revoked" in out
    assert "dev-cli" not in load_devices()
    row = next(row for row in read_user_devices(host, owner_uid(host))
               if row["device_id"] == "dev-cli")
    assert row["status"] == "revoked"


def test_dual_scope_specialists_get_post_patch_delete(host_env, authed):
    from agents_relay.workspaces import create_persona

    host = host_env
    owner = host.ensure_owner_user()
    ws = host.create("w1")
    create_persona(ws, "workspace-spec", {"name": "Workspace Spec", "role": "specialist"})

    h = call(H("/v1/specialists?workspace=w1"), "GET")
    assert h.error is None
    payload = h.json_body[1]
    assert [row["id"] for row in payload["workspace"]] == ["workspace-spec"]
    assert payload["workspace"][0]["scope"] == "workspace"
    assert "default" not in {row["id"] for row in payload["specialists"]}
    assert "main_client" not in {row["id"] for row in payload["specialists"]}

    h = call(H("/v1/specialists", body={
        "scope": "personal", "slug": "personal-spec", "name": "Personal Spec",
        "system_prompt": "personal prompt",
    }), "POST")
    assert h.error is None
    assert h.json_body[0] == 201

    h = call(H("/v1/specialists/personal-spec", body={
        "scope": "personal", "name": "Personal Renamed",
    }), "PATCH")
    assert h.error is None
    assert h.json_body[1]["specialist"]["name"] == "Personal Renamed"

    h = call(H("/v1/specialists"), "GET")
    payload = h.json_body[1]
    personal = next(row for row in payload["personal"] if row["id"] == "personal-spec")
    assert personal["scope"] == "personal"
    assert personal["name"] == "Personal Renamed"

    h = call(H("/v1/specialists/personal-spec?scope=personal"), "DELETE")
    assert h.error is None
    assert h.json_body[1]["deleted"] == "personal-spec"
    h = call(H("/v1/specialists"), "GET")
    assert "personal-spec" not in {row["id"] for row in h.json_body[1]["personal"]}


def pump_user_sync(a, b, a2b, b2a, rounds=8):
    a.drain()
    b.drain()
    for _ in range(rounds):
        if not a2b and not b2a:
            break
        left, right = a2b[:], b2a[:]
        a2b.clear()
        b2a.clear()
        for kind, payload in left:
            if kind == "user:op":
                b.on_op(payload)
            elif kind == "user:ack":
                b.on_ack(payload)
        for kind, payload in right:
            if kind == "user:op":
                a.on_op(payload)
            elif kind == "user:ack":
                a.on_ack(payload)


def test_two_host_user_ws_catalog_auto_materializes_workspace(tmp_path):
    """A pre-existing workspace enrolled on device A appears on device B."""
    from klanker.ownership import read_user_workspaces, reconcile_user_wide_state
    from klanker.usersync import UserSync

    host_a = Host.open(tmp_path / "host-a")
    host_b = Host.open(tmp_path / "host-b")
    owner = host_a.ensure_owner_user()
    host_b.set_owner_user(owner.id)
    host_b.user(owner.id).init(display_name="Owner")
    host_a.create("wsalpha", label="Alpha")
    host_b.create("wsbeta", label="Beta")

    stats_a = reconcile_user_wide_state(host_a, node="dev-a")
    stats_b0 = reconcile_user_wide_state(host_b, node="dev-b")
    assert "wsalpha" in stats_a["cataloged"]
    assert "wsbeta" in stats_b0["cataloged"]
    assert any(row["workspace_id"] == "wsalpha"
               for row in read_user_workspaces(host_a, owner.id))
    assert any(row["workspace_id"] == "wsbeta"
               for row in read_user_workspaces(host_b, owner.id))

    a2b, b2a = [], []
    a = UserSync(owner.id, host_a.users_dir / owner.id, "dev-a", "dev-b",
                 lambda k, p: a2b.append((k, p)), origin_only=True)
    b = UserSync(owner.id, host_b.users_dir / owner.id, "dev-b", "dev-a",
                 lambda k, p: b2a.append((k, p)))
    try:
        pump_user_sync(a, b, a2b, b2a)
    finally:
        a.close()
        b.close()

    for host in (host_a, host_b):
        assert {row["workspace_id"] for row in read_user_workspaces(host, owner.id)} == {
            "wsalpha", "wsbeta"}
    assert not host_b.workspace_exists("wsalpha")
    assert not host_a.workspace_exists("wsbeta")
    stats_b = reconcile_user_wide_state(host_b, node="dev-b")
    stats_a2 = reconcile_user_wide_state(host_a, node="dev-a")
    assert "wsalpha" in stats_b["created"]
    assert "wsbeta" in stats_a2["created"]
    assert host_b.workspace_exists("wsalpha")
    assert host_a.workspace_exists("wsbeta")
    assert str(host_b.workspace("wsalpha").sync_policy) == "synced"
    assert str(host_a.workspace("wsbeta").sync_policy) == "synced"


def test_chat_projection_is_uid_stamped_user_plane_only(host_env):
    from agents_store.db import connect

    from klanker.msgsync import project_traces

    host = host_env
    owner = host.ensure_owner_user()
    ws = host.create("chatws")
    tdir = ws.dir / "traces"
    tdir.mkdir(parents=True)
    day = tdir / "2026-11-22.jsonl"

    def line(ts, content, actor_uid=""):
        meta = {"role": "user", "content": content}
        if actor_uid:
            meta["actor"] = {"uid": actor_uid}
        return {"ts": ts, "session": "s1", "type": "message", "metadata": meta}

    day.write_text(
        json.dumps(line("2026-11-22T10:00:00Z", "hello owner")) + "\n",
        encoding="utf-8")
    ws_conn = connect(ws.dir / "store.db")
    try:
        stats = project_traces(ws_conn, ws.dir, node="dev-a", ws_id=ws.id)
        assert stats["projected"] == 1
        assert not list(ws_conn.execute(
            "SELECT e FROM v_current WHERE e LIKE 'chat_msg:%'"))
    finally:
        ws_conn.close()

    user_conn = connect(host.users_dir / owner.id / "store.db")
    try:
        rows = {str(a): str(v) for a, v in user_conn.execute(
            "SELECT a, v FROM v_current WHERE e LIKE 'chat_msg:%'")}
        assert rows["chat_msg:uid"] == owner.id
        assert rows["chat_msg:workspace_id"] == "chatws"
        assert rows["chat_msg:content"] == "hello owner"
        count_before = user_conn.execute(
            "SELECT COUNT(DISTINCT e) FROM v_current WHERE e LIKE 'chat_msg:%'").fetchone()[0]
    finally:
        user_conn.close()
    assert count_before == 1

    # A foreign actor in the same shared workspace must never enter the
    # owner's private continuum store.
    with day.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(line(
            "2026-11-22T10:01:00Z", "foreign", "u_other123456")) + "\n")
    ws_conn = connect(ws.dir / "store.db")
    try:
        project_traces(ws_conn, ws.dir, node="dev-a", ws_id=ws.id)
    finally:
        ws_conn.close()
    user_conn = connect(host.users_dir / owner.id / "store.db")
    try:
        count_after = user_conn.execute(
            "SELECT COUNT(DISTINCT e) FROM v_current WHERE e LIKE 'chat_msg:%'").fetchone()[0]
        assert count_after == 1
    finally:
        user_conn.close()


def test_legacy_msg_rows_migrate_to_owner_user_plane(host_env):
    from agents_store.db import connect

    from klanker.msgsync import migrate_workspace_legacy_chat, project_session

    host = host_env
    owner = host.ensure_owner_user()
    ws = host.create("legacychat")
    conn = connect(ws.dir / "store.db")
    try:
        project_session(conn, ws.dir, "legacy-session", [
            type("Ev", (), {
                "ts": "2026-11-22T10:00:00Z",
                "session": "legacy-session",
                "type": "message",
                "metadata": {"role": "user", "content": "legacy hello"},
            })(),
        ], node="dev-a")
    finally:
        conn.close()

    stats = migrate_workspace_legacy_chat(host, ws, node="dev-a", uid=owner.id)
    assert stats["projected"] == 1
    user_conn = connect(host.users_dir / owner.id / "store.db")
    try:
        rows = {str(a): str(v) for a, v in user_conn.execute(
            "SELECT a, v FROM v_current WHERE e LIKE 'chat_msg:%'")}
        assert rows["chat_msg:uid"] == owner.id
        assert rows["chat_msg:workspace_id"] == "legacychat"
        assert rows["chat_msg:content"] == "legacy hello"
    finally:
        user_conn.close()


def test_uid_turn_lease_is_workspace_wide_across_sessions(host_env, monkeypatch, tmp_path):
    from agents_relay.leases import hub_leases

    from klanker import remote_dispatch as rd

    owner = host_env.ensure_owner_user()
    rd._HELD.clear()
    try:
        monkeypatch.setattr(rd, "_hub_rows", lambda: {})
        monkeypatch.setattr(rd, "_own_device_ids", lambda: {"dev-a"})
        monkeypatch.setattr(rd, "_ws_obj", lambda _w: type("WS", (), {
            "dir": tmp_path,
            "id": "w1",
            "execution": {},
            "is_syncable": lambda self: False,
        })())
        monkeypatch.setattr(rd, "_inject_workdir", lambda *_a: None)
        book = hub_leases()
        for row in list(book.snapshot()):
            book.release(row["ws"], row["session"], row["holder"], int(row.get("fence") or 0))

        body = {"session": "s-one", "workspace": "w1", "run": "r-one",
                "actor": {"uid": owner.id}}
        assert rd.turn_lease_guard(object(), body, {}) is None
        monkeypatch.setattr(rd, "_own_device_ids", lambda: {"dev-b"})
        body2 = {"session": "s-two", "workspace": "w1", "run": "r-two",
                 "actor": {"uid": owner.id}}
        conflict = rd.turn_lease_guard(object(), body2, {})
        assert conflict is not None
        assert conflict["error"] == "lease_held"
        rd.turn_lease_release({"session": "s-one", "workspace": "w1"}, {})
    finally:
        rd._HELD.clear()


def test_turn_lease_uses_edge_user_id_without_owner_fallback(host_env, monkeypatch, tmp_path):
    from klanker import remote_dispatch as rd

    owner = host_env.ensure_owner_user()
    monkeypatch.setattr(rd, "_hub_rows", lambda: {})
    monkeypatch.setattr(rd, "_own_device_ids", lambda: {"dev-a"})
    monkeypatch.setattr(rd, "_ws_obj", lambda _w: type("WS", (), {
        "dir": tmp_path,
        "id": "w1",
        "execution": {},
        "is_syncable": lambda self: False,
    })())
    assert rd._lease_uid({"actor": {"user_id": "u_guest123456"}}, {"kind": "device"}) == "u_guest123456"
    assert rd._lease_uid({"user_id": "u_guest123456"}, {"kind": "device"}) == "u_guest123456"
    assert rd._lease_uid({}, {"kind": "device"}) == ""
    assert rd._lease_uid({}, {}) == owner.id


def test_user_sync_replicates_main_client_profile(tmp_path):
    from agents_workspace import userplane as up

    from klanker.ownership import project_main_client_record
    from klanker.usersync import UserSync

    uid = "u_test"
    dir_a = tmp_path / "u_test"
    dir_b = tmp_path / "peer" / "u_test"
    dir_a.mkdir()
    dir_b.mkdir(parents=True)

    class U:
        main_client_file = dir_a / "main_client.json"

    profile = up.update_main_client(U(), {
        "name": "Jarvis", "avatar": "fox", "default_model": "model-x",
        "system_prompt": "terse", "voice_profile": {"voice": "v"},
    })
    class HostRow:
        pass
    host = HostRow()
    host.users_dir = tmp_path
    host.dir = tmp_path / "host"
    assert project_main_client_record(host, dir_a, uid, node="dev-a")

    a2b, b2a = [], []
    a = UserSync(uid, dir_a, "dev-a", "dev-b",
                 lambda k, p: a2b.append((k, p)), origin_only=True)
    b = UserSync(uid, dir_b, "dev-b", "dev-a",
                 lambda k, p: b2a.append((k, p)))
    try:
        pump_user_sync(a, b, a2b, b2a)
    finally:
        a.close()
        b.close()
    replicated = json.loads((dir_b / "main_client.json").read_text(encoding="utf-8"))
    assert replicated["name"] == "Jarvis"
    assert replicated["avatar"] == "fox"
    assert replicated["default_model"] == "model-x"
    assert replicated["system_prompt"] == "terse"
    assert replicated["voice_profile"] == {"voice": "v"}
    assert replicated["created_at"] == profile["created_at"]


def test_user_sync_replicates_canonical_chat_datoms(tmp_path):
    from agents_store.db import connect

    from klanker.msgsync import project_chat_message
    from klanker.store_domains import ensure_domains
    from klanker.usersync import UserSync

    uid = "u_test"
    dir_a = tmp_path / "chat-user-a"
    dir_b = tmp_path / "chat-user-b"
    dir_a.mkdir()
    dir_b.mkdir()
    conn = connect(dir_a / "store.db")
    try:
        ensure_domains(conn)
        assert project_chat_message(
            conn, "dev-a", uid, "ws1", "s1", "k1", "user", "hello",
            "2026-11-22T10:00:00Z", {}) == "projected"
    finally:
        conn.close()

    a2b, b2a = [], []
    a = UserSync(uid, dir_a, "dev-a", "dev-b",
                 lambda k, p: a2b.append((k, p)), origin_only=True)
    b = UserSync(uid, dir_b, "dev-b", "dev-a",
                 lambda k, p: b2a.append((k, p)))
    try:
        pump_user_sync(a, b, a2b, b2a)
    finally:
        a.close()
        b.close()
    conn = connect(dir_b / "store.db")
    try:
        row = {str(a): str(v) for a, v in conn.execute(
            "SELECT a, v FROM v_current WHERE e LIKE 'chat_msg:%'")}
        assert row["chat_msg:uid"] == uid
        assert row["chat_msg:workspace_id"] == "ws1"
        assert row["chat_msg:content"] == "hello"
    finally:
        conn.close()


def test_derivable_control_plane_rows_do_not_count_as_owner_content(host_env):
    from klanker.ownership import upsert_store_record, upsert_user_workspace, user_store_only_derivable_control_plane

    host = host_env
    owner = host.ensure_owner_user()
    assert user_store_only_derivable_control_plane(owner) is True
    upsert_user_workspace(host, owner.id, "wsx")
    assert user_store_only_derivable_control_plane(owner) is True
    from klanker.ownership import upsert_main_client_record

    upsert_main_client_record(host, owner.id, {
        "name": "Klanker", "avatar": "", "default_model": "",
        "system_prompt": "", "voice_profile": {},
        "created_at": "2026-01-01T00:00:00+00:00",
    })
    assert user_store_only_derivable_control_plane(owner) is True
    upsert_main_client_record(host, owner.id, {
        "name": "Jarvis", "avatar": "", "default_model": "",
        "system_prompt": "", "voice_profile": {},
        "created_at": "2026-01-01T00:00:00+00:00",
    })
    assert user_store_only_derivable_control_plane(owner) is False


def test_custom_main_client_seed_counts_as_owner_content(host_env):
    from klanker.ownership import upsert_main_client_record, user_store_only_derivable_control_plane

    host = host_env
    owner = host.ensure_owner_user()
    upsert_main_client_record(host, owner.id, {
        "name": "Klanker", "avatar": "", "default_model": "",
        "system_prompt": "custom inherited persona prompt", "voice_profile": {},
        "created_at": "2026-01-01T00:00:00+00:00",
    })
    assert user_store_only_derivable_control_plane(owner) is False


def test_real_memory_rows_count_as_owner_content(host_env):
    from klanker.ownership import upsert_store_record, user_store_only_derivable_control_plane

    host = host_env
    owner = host.ensure_owner_user()
    upsert_store_record(
        host.users_dir / owner.id / "store.db", "mem:fact",
        {"mem:text": "real user content"}, node="test")
    assert user_store_only_derivable_control_plane(owner) is False


def test_direct_host_role_hub_link_is_owner_evidence(host_env):
    from klanker.usersync import owner_link_state

    assert owner_link_state({"role": "host", "device_id": "dev-direct"}) == "owner"
    assert owner_link_state({"role": "ws_member", "device_id": "dev-guest"}) == "ws_member"
    assert owner_link_state({"device_id": "dev-legacy"}) == "legacy"


def test_control_plane_only_owner_still_adopts_first_fleet_identity(host_env):
    from agents_relay.channel_client import _adopt_owner_identity

    from klanker.ownership import install_owner_freshness_compat, upsert_main_client_record, upsert_user_workspace

    host = host_env
    owner = host.ensure_owner_user()
    upsert_user_workspace(host, owner.id, "preexisting")
    upsert_main_client_record(host, owner.id, {
        "name": "Klanker", "avatar": "", "default_model": "",
        "system_prompt": "", "voice_profile": {},
        "created_at": "2026-01-01T00:00:00+00:00",
    })
    install_owner_freshness_compat()
    out = _adopt_owner_identity(
        "u_hubowner123", "did:key:hub", peer_fresh=True,
        spoke_side=True, peer_label="hub")
    assert out["action"] == "adopted"
    assert out["adopted_uid"] == "u_hubowner123"
    assert str(host.owner_user_id(create=False) or "") == "u_hubowner123"


def test_transport_device_revoke_projects_into_uid_control_plane(host_env):
    from klanker.ownership import read_user_devices, revoke_user_device_everywhere, upsert_user_device

    host = host_env
    owner = host.ensure_owner_user()
    upsert_user_device(host, owner.id, "dev-revoked", label="Revoked")
    out = revoke_user_device_everywhere(host, "dev-revoked", node="hub")
    assert out["changed"] is True
    assert out["uids"] == [owner.id]
    row = next(row for row in read_user_devices(host, owner.id)
               if row["device_id"] == "dev-revoked")
    assert row["status"] == "revoked"
    assert row["revoked_at"]


def test_reconcile_enforces_replicated_revocation_on_transport_registry(host_env):
    from agents_relay.devices import load_devices, mint_device

    from klanker.ownership import reconcile_user_device_directory, upsert_user_device

    host = host_env
    owner = host.ensure_owner_user()
    mint_device("dev-replication-revoked", label="Replica", host_id=str(host.host_id()), role="host")
    upsert_user_device(
        host, owner.id, "dev-replication-revoked",
        status="revoked", revoked_at="2026-01-01T00:00:00+00:00")
    out = reconcile_user_device_directory(host, node="hub")
    assert "dev-replication-revoked" in out["transport_revoked"]
    assert "dev-replication-revoked" not in load_devices()


def test_foreign_user_plane_revocation_cannot_delete_owner_transport(host_env):
    from agents_relay.devices import load_devices, mint_device

    from klanker.ownership import enforce_revoked_transport_devices, upsert_user_device

    host = host_env
    host.ensure_owner_user()
    mint_device("dev-owner-transport", label="Owner", host_id=str(host.host_id()), role="host")
    upsert_user_device(
        host, "u_foreign12345", "dev-owner-transport",
        status="revoked", revoked_at="2026-01-01T00:00:00+00:00")
    out = enforce_revoked_transport_devices(host, node="hub")
    assert out["removed"] == []
    assert "dev-owner-transport" in load_devices()


def test_additive_control_plane_upserts_never_resurrect_revocations(host_env):
    from klanker.ownership import (
        read_user_devices,
        read_user_workspaces,
        upsert_user_device,
        upsert_user_workspace,
    )

    host = host_env
    owner = host.ensure_owner_user()
    upsert_user_device(host, owner.id, "dev-x", status="revoked")
    upsert_user_device(host, owner.id, "dev-x", label="Renamed X")
    row = next(row for row in read_user_devices(host, owner.id)
               if row["device_id"] == "dev-x")
    assert row["status"] == "revoked"
    assert row["label"] == "Renamed X"

    upsert_user_workspace(host, owner.id, "wsx", status="revoked")
    upsert_user_workspace(host, owner.id, "wsx", role="owner")
    row = next(row for row in read_user_workspaces(host, owner.id)
               if row["workspace_id"] == "wsx")
    assert row["status"] == "revoked"

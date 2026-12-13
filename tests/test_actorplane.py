"""Per-actor user-plane edge resolution and child-env threading (klanker#319)."""

import os

import pytest


@pytest.fixture(autouse=True)
def _restore_environ():
    # apply_actor_plane_env mutates os.environ directly as the child-process
    # choke point; tests must not leak those mutations into later modules.
    before = dict(os.environ)
    yield
    os.environ.clear()
    os.environ.update(before)


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host

    h = Host.from_env()
    h.dir.mkdir(parents=True, exist_ok=True)
    return h


def _plane_user(host, uid: str):
    user = host.user(uid)
    user.init()
    return user


def test_hardened_env_resolvable_actor_gets_exact_shared_plane(host):
    from agents_workspace.members import write_members
    from klanker.userplane import hardened_workspace_env

    owner = host.ensure_owner_user()
    guest = _plane_user(host, "u_guest0000001")
    ws = host.create("w1")
    host.update_workspace("w1", sync_policy="shared")
    ws = host.workspace("w1")
    write_members(ws, [
        {"id": "dev-owner", "role": "owner", "user_id": owner.id},
        {"id": "dev-guest", "role": "member", "user_id": guest.id},
    ])

    env = hardened_workspace_env(
        ws,
        base={"AGENTS_USER": owner.id, "AGENTS_USER_DIR": str(owner.dir)},
        actor={"member_id": "dev-guest", "uid": guest.id},
    )
    assert env["AGENTS_USER"] == guest.id
    assert env["AGENTS_USER_DIR"] == str(guest.dir)
    assert env["AGENTS_USER_DIR"] != str(owner.dir)
    assert env["AGENTS_WORKDIR_LOCK"] == "1"


def test_hardened_env_container_strips_even_resolvable_actor(host):
    from klanker.userplane import hardened_workspace_env

    guest = _plane_user(host, "u_guest0000001")
    ws = host.create("w1", isolation="container")
    env = hardened_workspace_env(ws, actor={"uid": guest.id})
    assert "AGENTS_USER" not in env
    assert "AGENTS_USER_DIR" not in env


def test_hardened_env_no_or_unresolvable_actor_strips_inherited_plane(host):
    from klanker.userplane import hardened_workspace_env

    owner = host.ensure_owner_user()
    ws = host.create("w1")
    host.update_workspace("w1", sync_policy="shared")
    ws = host.workspace("w1")
    base = {"AGENTS_USER": owner.id, "AGENTS_USER_DIR": str(owner.dir)}

    for actor in (None, {}, {"member_id": "dev-guest"}, {"uid": "u_missing000"}):
        env = hardened_workspace_env(ws, base=base, actor=actor)
        assert "AGENTS_USER" not in env
        assert "AGENTS_USER_DIR" not in env


def test_edge_actor_device_cookie_and_fail_closed_shapes(host):
    from agents_workspace.members import write_members
    from klanker.actorplane import resolve_edge_actor

    uid = "u_guest0000001"
    _plane_user(host, uid)
    ws = host.create("w1")
    write_members(ws, [
        {"id": "dev-guest", "role": "member", "user_id": uid},
        {
            "id": "dev-web",
            "role": "member",
            "user_id": "u_web00000001",
            "known_as": [{"provider": "web", "subject": "cypoe"}],
        },
    ])
    _plane_user(host, "u_web00000001")

    assert resolve_edge_actor(ws, {"kind": "device", "device_id": "dev-guest"}) == {
        "member_id": "dev-guest",
        "uid": uid,
    }
    assert resolve_edge_actor(ws, {"kind": "cookie", "user": "cypoe"}) == {
        "member_id": "dev-web",
        "uid": "u_web00000001",
    }
    assert resolve_edge_actor(ws, {"kind": "cookie", "user": "dev-guest"}) == {
        "member_id": "dev-guest",
        "uid": uid,
    }
    assert resolve_edge_actor(ws, {"kind": "admin"}) == {}
    assert resolve_edge_actor(ws, {"kind": "device", "device_id": "missing"}) == {}


def test_edge_actor_unbound_member_and_malformed_registry_are_planeless(host):
    from agents_workspace.members import write_members
    from klanker.actorplane import resolve_edge_actor

    ws = host.create("w1")
    write_members(ws, [{"id": "dev-guest", "role": "member"}])
    assert resolve_edge_actor(ws, {"kind": "device", "device_id": "dev-guest"}) == {}

    ws.members.write_text(
        '{"members": [{"id": "dev-guest", "role": "member", "user_id": 42}]}',
        encoding="utf-8",
    )
    assert resolve_edge_actor(ws, {"kind": "device", "device_id": "dev-guest"}) == {}


def test_turn_child_reconciles_exact_actor_plane_and_strips_planeless(host, monkeypatch):
    import json

    from klanker.turn import apply_actor_plane_env

    owner = host.ensure_owner_user()
    guest = _plane_user(host, "u_guest0000001")
    ws = host.create("w1")
    host.update_workspace("w1", sync_policy="shared")
    ws = host.workspace("w1")
    actor = {"member_id": "dev-guest", "uid": guest.id}
    monkeypatch.setenv("AGENTS_USER", owner.id)
    monkeypatch.setenv("AGENTS_USER_DIR", str(owner.dir))
    monkeypatch.setenv("KLANKER_TURN_ACTOR_RESOLVED", "0")

    apply_actor_plane_env(ws, ["--actor-json", json.dumps(actor)])
    import os
    assert os.environ["AGENTS_USER"] == guest.id
    assert os.environ["AGENTS_USER_DIR"] == str(guest.dir)

    monkeypatch.setenv("AGENTS_USER", owner.id)
    monkeypatch.setenv("AGENTS_USER_DIR", str(owner.dir))
    apply_actor_plane_env(ws, [])
    assert "AGENTS_USER" not in os.environ
    assert "AGENTS_USER_DIR" not in os.environ


def test_turn_child_resolves_relay_legacy_user_id_member_bridge(host, monkeypatch):
    import json

    from agents_workspace.members import write_members
    from klanker.turn import apply_actor_plane_env

    owner = host.ensure_owner_user()
    guest = _plane_user(host, "u_guest0000001")
    ws = host.create("w1")
    host.update_workspace("w1", sync_policy="shared")
    ws = host.workspace("w1")
    write_members(ws, [{"id": "dev-guest", "role": "member", "user_id": guest.id}])
    monkeypatch.setenv("AGENTS_USER", owner.id)
    monkeypatch.setenv("AGENTS_USER_DIR", str(owner.dir))
    monkeypatch.setenv("KLANKER_TURN_ACTOR_RESOLVED", "0")

    # Telegram/Discord adapters carry their already-resolved workspace member
    # principal in legacy actor.user_id. At the execution choke point that
    # member principal resolves to exactly its bound plane.
    apply_actor_plane_env(ws, ["--actor-json", json.dumps({"provider": "telegram", "user_id": "dev-guest"})])
    import os
    assert os.environ["AGENTS_USER"] == guest.id
    assert os.environ["AGENTS_USER_DIR"] == str(guest.dir)


def test_legacy_turn_submission_resolves_actor_at_edge(host, monkeypatch):
    from agents_workspace.members import write_members
    from klanker.legacy_turns import _submit_legacy_turn

    uid = "u_guest0000001"
    ws = host.create("w1")
    write_members(ws, [{"id": "dev-guest", "role": "member", "user_id": uid}])
    captured = {}

    class _Sub:
        def close(self):
            pass

    class _Kernel:
        host_id = "local"

        def subscribe(self, topics):
            return _Sub()

        def invoke(self, envelope, **kwargs):
            captured.update(envelope)
            return {"ok": True, "result": {"operation_id": "op1", "turn_id": "t1"}}

    class _Handler:
        headers = {}

        def _auth_ctx(self):
            return {"kind": "device", "device_id": "dev-guest", "role": "ws_member"}

    monkeypatch.setattr("klanker.legacy_turns._kernel_for", lambda handler: _Kernel())
    _kernel, _sub, response, _ws_id, _session = _submit_legacy_turn(
        _Handler(),
        text="hi",
        workspace="w1",
        session="s1",
        persona="",
        legacy={"actor": {"provider": "web", "uid": "u_attacker000", "user_id": "dev-owner"}},
    )
    assert response["ok"] is True
    mediated = captured["params"]["input"]["_klanker_legacy"]["actor"]
    assert mediated["uid"] == uid
    assert mediated["member_id"] == "dev-guest"
    assert mediated["provider"] == "web"
    assert "user_id" not in mediated


def test_turn_kwargs_mediation_strips_client_user_plane_extra_env(host):
    from agents_workspace.members import write_members
    from klanker.legacy_turns import mediate_turn_kwargs_actor

    uid = "u_guest0000001"
    _plane_user(host, uid)
    ws = host.create("w1")
    write_members(ws, [{"id": "dev-guest", "role": "member", "user_id": uid}])

    class _Handler:
        headers = {}

        def _auth_ctx(self):
            return {"kind": "device", "device_id": "dev-guest", "role": "ws_member"}

    out = mediate_turn_kwargs_actor(_Handler(), {
        "workspace": "w1",
        "actor": {"uid": "u_attacker000"},
        "extra_env": {
            "AGENTS_USER": "u_attacker000",
            "AGENTS_USER_DIR": str(host.users_dir / "u_attacker000"),
            "SAFE_FLAG": "1",
        },
    })
    assert out["actor"]["uid"] == uid
    assert out["extra_env"] == {"SAFE_FLAG": "1"}


def test_owner_actor_is_explicit_cli_resolution_not_fallback(host):
    from agents_workspace.members import write_members
    from klanker.actorplane import owner_actor

    owner = host.ensure_owner_user()
    ws = host.create("w1")
    write_members(ws, [{"id": "dev-owner", "role": "owner", "user_id": owner.id}])
    assert owner_actor(ws) == {"uid": owner.id, "member_id": "dev-owner"}

    host.user(owner.id).dir.mkdir(parents=True, exist_ok=True)
    (host.user(owner.id).dir / "user.json").unlink()
    assert owner_actor(ws) == {}


def test_memory_context_local_routed_none_and_portable(host, monkeypatch):
    import json
    import os

    from klanker.actorplane import build_memory_context, portable_memory_context
    from klanker.turn import apply_actor_plane_env

    guest = _plane_user(host, "u_guest0000001")
    ws = host.create("w1")
    actor = {"member_id": "dev-guest", "uid": guest.id}
    ctx = build_memory_context(ws, actor)
    assert ctx == {
        "uid": guest.id,
        "plane_dir": str(guest.dir),
        "source": "local",
        "declared_planeless": False,
    }
    assert portable_memory_context(ctx) == {
        "uid": guest.id,
        "plane_dir": f"users/{guest.id}",
        "source": "local",
        "declared_planeless": False,
    }
    assert build_memory_context(ws, {"uid": "u_missing000"})["source"] == "none"
    assert build_memory_context(ws, None)["source"] == "none"

    monkeypatch.setenv("KLANKER_TURN_ROUTED", "1")
    out = apply_actor_plane_env(ws, [
        "--actor-json", json.dumps(actor), "--session", "ses_ctx"])
    assert out["source"] == "routed"
    assert json.loads(os.environ["KLANKER_MEMORY_CONTEXT"]) == out
    trace_text = "\n".join(
        p.read_text(encoding="utf-8") for p in ws.traces.glob("*.jsonl"))
    assert '"memory_context"' in trace_text
    assert guest.id in trace_text


def test_kernel_turn_record_carries_memory_context(host, monkeypatch):
    from klanker.kernel.events import StreamHub
    from klanker.kernel.turns import TurnManager

    guest = _plane_user(host, "u_guest0000001")
    ws = host.create("w1")
    hub = StreamHub()
    mgr = TurnManager(
        hub,
        lambda code, message, details: {"code": code, "message": message, "details": details or {}},
        "host-local",
    )
    seen = {}

    class _Handle:
        def cancel(self):
            return True

        def steer(self, _text):
            return True

    class _Provider:
        def start(self, request, sink):
            seen["sink"] = sink
            return _Handle()

    mgr.register_provider(_Provider())
    result = mgr.submit(
        workspace_id=ws.id,
        session_id="s1",
        text="hi",
        input_obj={},
        persona_id="",
        host_id="",
        hop_count=0,
        lease_conf={"acquire": False},
        caller={"actor": {"member_id": "dev-guest", "uid": guest.id}},
        envelope={"params": {}},
    )
    expected = {
        "uid": guest.id,
        "plane_dir": str(guest.dir),
        "source": "local",
        "declared_planeless": False,
    }
    assert result["memory_context"] == expected
    row = hub.state["turn"]["turns"][result["turn_id"]]
    assert row["memory_context"] == expected
    seen["sink"].complete({"text": "ok"})
    terminal = hub.replay["turn"][-1]
    assert terminal["kind"] == "turn_end"
    assert terminal["result"]["memory_context"] == expected

    # Negative proof: a raw caller-supplied input actor is never authoritative.
    spoofed = mgr.submit(
        workspace_id=ws.id,
        session_id="s1",
        text="hi",
        input_obj={"actor": {"uid": guest.id}, "declared_planeless": True},
        persona_id="",
        host_id="",
        hop_count=0,
        lease_conf={"acquire": False},
        caller={},
        envelope={"params": {}},
    )
    none_ctx = spoofed["memory_context"]
    assert none_ctx["uid"] is None
    assert none_ctx["plane_dir"] is None
    assert none_ctx["source"] == "none"
    assert none_ctx["declared_planeless"] is False

    # Negative proof: a smuggled _klanker_legacy actor on the direct ABI
    # transport is not authoritative either — only server-mediated legacy
    # ingress constructs that key.
    smuggled = mgr.submit(
        workspace_id=ws.id,
        session_id="s1",
        text="hi",
        input_obj={"_klanker_legacy": {"actor": {"member_id": "dev-guest", "uid": guest.id}}},
        persona_id="",
        host_id="",
        hop_count=0,
        lease_conf={"acquire": False},
        caller={},
        envelope={"params": {}},
        transport="http",
    )
    assert smuggled["memory_context"]["uid"] is None
    assert smuggled["memory_context"]["source"] == "none"


def test_resolve_actor_device_prefers_member_then_connected(host):
    from agents_workspace.members import write_members
    from klanker.actorplane import resolve_actor_device

    guest = _plane_user(host, "u_guest0000001")
    ws = host.create("w1")
    host.update_workspace("w1", sync_policy="shared", sync_hosts=["dev-z", "dev-a", "dev-guest"])
    ws = host.workspace("w1")
    write_members(ws, [
        {"id": "dev-guest", "role": "member", "user_id": guest.id},
        {"id": "dev-z", "role": "member", "user_id": guest.id},
        {"id": "dev-a", "role": "member", "user_id": guest.id},
        {"id": "dev-other", "role": "member", "user_id": "u_other00000001"},
    ])
    actor = {"member_id": "dev-guest", "uid": guest.id}
    assert resolve_actor_device(ws, actor, connected=["dev-z"]) == "dev-z"
    assert resolve_actor_device(ws, {"uid": guest.id}, connected=["dev-z"]) == "dev-z"
    assert resolve_actor_device(ws, {"uid": guest.id}, connected=[]) == "dev-a"
    assert resolve_actor_device(ws, {"uid": "u_other00000001"}, connected=[]) == ""

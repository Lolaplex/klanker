"""Unit coverage for wave A5 workshop/event semantics (klanker-workshop).

The workshop-verbs / workshop-plugin-grants / stream-workshop transcripts pin
the wire contract on all three backends; these tests pin the durable semantics
behind it: the bounded aggregate's provenance, stale-as-first-class presence,
``map:*`` placement through the store.db op-log (sync acceptance on a second
store), the presence/workshop topic baseline+delta wiring, the
offline-with-leases trigger, and the secret-mediation ticket lifecycle.
"""
from __future__ import annotations

import json

import pytest
from agents_store.db import connect as store_connect
from agents_workspace import Host

from klanker.kernel import Kernel
from klanker.kernel.errors import VerbError

OPERATOR = {"id": "operator", "class": "operator-ui", "grants": ["*"]}
PLUGIN = {"id": "plugin:x", "class": "plugin-t1", "grants": []}
PLUGIN_GRANTED = {"id": "plugin:x", "class": "plugin-t1", "grants": ["cap:secret.use"]}
REMOTE = {"id": "dev-remote", "class": "remote-device", "grants": ["ws:*"]}
WS = "ws-a5"

WORKSHOP_VERBS = {
    "workshop.snapshot",
    "workshop.hosts",
    "workshop.map.get",
    "workshop.map.set",
    "workshop.map.remove",
}
MEDIATE_VERBS = {"secret.mediate", "secret.mediate.revoke"}


@pytest.fixture()
def host(tmp_path, monkeypatch):
    host_dir = tmp_path / "host"
    host_dir.mkdir()
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host_dir))
    for var in ("AGENTS_WORKSPACE", "AGENTS_WORKSPACE_ROOT", "AGENTS_MEMORY_DIR", "AGENTS_MEMORY_PATH"):
        monkeypatch.delenv(var, raising=False)
    h = Host.from_env()
    h.create(WS, label="a5 test")
    return h


@pytest.fixture()
def kernel(host):
    k = Kernel(
        host=host,
        relay_config=None,
        include_harness_catalog=False,
        register_core_capabilities=False,
    )
    yield k
    k.close()


@pytest.fixture(autouse=True)
def _clean_relay_singletons():
    """The channel hub, lease book, and in-memory event bus are process
    singletons — reset around each test so presence/lease rows and a
    shutdown bus never leak across cases."""
    from agents_relay import channel, events as relay_events, leases

    channel.reset_hub()
    leases.reset_leases()
    relay_events.reset_bus()
    yield
    channel.reset_hub()
    leases.reset_leases()
    relay_events.reset_bus()


def _invoke(kernel, verb, params, caller=OPERATOR, workspace_id=WS):
    envelope = {
        "schema": "abi/v1",
        "verb": verb,
        "scope": {"workspace_id": workspace_id},
        "params": params,
        "caller": caller,
    }
    return kernel.invoke(envelope, transport="inproc")


def _resolve(kernel, capability_id, caller=OPERATOR, workspace_id=WS):
    return _invoke(kernel, "capability.resolve", {"capability_id": capability_id}, caller, workspace_id)


def _cap_invoke(kernel, capability_id, params=None, caller=OPERATOR, workspace_id=WS):
    return _invoke(kernel, "capability.invoke", {"capability_id": capability_id, "params": params or {}}, caller, workspace_id)


def _ok(resp):
    assert resp["ok"] is True, resp
    return resp["result"]


def _err(resp):
    assert resp["ok"] is False, resp
    return resp["error"]


# ---------------------------------------------------------------------------
# catalog + resolution


def test_workshop_pack_catalogued(kernel):
    packs = {pack["name"]: pack for pack in kernel.verb_packs}
    assert "workshop" in packs
    verbs = {row["verb"]: row for row in packs["workshop"]["verbs"]}
    assert set(verbs) == WORKSHOP_VERBS
    for verb, row in verbs.items():
        assert row["availability"] == "ok", verb


def test_describe_packs_now_mediate_workshop(kernel):
    result = _ok(_invoke(kernel, "system.describe", {}))
    packs = {pack["name"]: pack for pack in result["verb_packs"]}
    assert {row["verb"] for row in packs["workshop"]["verbs"]} == WORKSHOP_VERBS
    declared = {name for name, pack in packs.items() if "mediation" in pack}
    # workshop graduated out of declared-only; host + workspace remain.
    assert declared == {"host", "workspace"}


def test_a5_verbs_resolve_ok(kernel):
    for verb in sorted(WORKSHOP_VERBS):
        result = _ok(_resolve(kernel, verb))
        assert result["status"] == "ok", verb
        assert result["provider"]["provider_id"] == f"core.{verb}", verb
    for verb in sorted(MEDIATE_VERBS):
        assert _ok(_resolve(kernel, verb))["status"] == "ok", verb


def test_workshop_verbs_forbidden_for_plugins(kernel):
    for verb in ("workshop.snapshot", "workshop.map.set"):
        assert _ok(_resolve(kernel, verb, caller=PLUGIN))["status"] == "forbidden"
    err = _err(_cap_invoke(kernel, "workshop.map.set", {"object_id": "n"}, caller=PLUGIN))
    assert err["code"] == "forbidden"


# ---------------------------------------------------------------------------
# aggregate + presence derivation


def test_workshop_snapshot_bounded_aggregate(kernel):
    out = _ok(_cap_invoke(kernel, "workshop.snapshot", {}))["output"]
    assert WS in out["workspaces"]
    assert out["truncated"] is False
    devices = out["devices"]
    self_row = devices[out["self_device_id"]]
    assert self_row["self"] is True
    assert self_row["online"] is True
    assert self_row["provenance"] == "self"
    assert self_row["stale"] is False
    ws_row = out["workspaces"][WS]
    assert ws_row["workspace_id"] == WS
    assert ws_row["map"] == {}
    assert ws_row["map_truncated"] is False


def test_workshop_snapshot_workspace_limit_is_honest(host, kernel):
    host.create("ws-a5-extra", label="second")
    out = _ok(_cap_invoke(kernel, "workshop.snapshot", {"workspace_limit": 1}))["output"]
    assert out["truncated"] is True
    assert len(out["workspaces"]) == 1
    assert out["workspace_limit"] == 1
    err = _err(_cap_invoke(kernel, "workshop.snapshot", {"workspace_limit": 0}))
    assert err["code"] == "invalid_request"


def test_workshop_hosts_host_picker_rows(kernel):
    out = _ok(_cap_invoke(kernel, "workshop.hosts", {}))["output"]
    assert out["ok"] is True
    assert out["workspace"] == WS
    assert out["hub_offline"] is False
    assert any(h["self"] and h["online"] for h in out["hosts"])


def test_stale_presence_row_is_first_class(kernel):
    from agents_relay import channel

    ch = channel.hub()
    link = ch.link_for("dev-gone")
    ch.note_presence("dev-gone", {"status": "busy"})
    ch.disconnect("dev-gone", generation=link.generation)
    out = _ok(_cap_invoke(kernel, "workshop.snapshot", {}))["output"]
    row = out["devices"]["dev-gone"]
    assert row["online"] is False
    assert row["status"] == "offline"
    assert row["stale"] is True
    assert row["last_seen"] > 0
    assert row["presence_age_sec"] is not None


def test_lease_holder_appears_in_presence(kernel):
    from agents_relay import leases

    granted = leases.hub_leases().acquire(WS, "s-1", "dev-runner", run_id="r1")
    assert granted["granted"] is True
    out = _ok(_cap_invoke(kernel, "workshop.snapshot", {}))["output"]
    row = out["devices"]["dev-runner"]
    assert row["provenance"] == "lease"
    assert row["leases"][0]["session"] == "s-1"
    assert row["leases"][0]["run_id"] == "r1"


# ---------------------------------------------------------------------------
# presence/workshop stream topics


def test_presence_topic_baseline_then_delta(kernel):
    sub = kernel.subscribe(["presence"])
    baseline = sub.next_event(timeout_ms=3000)
    assert baseline["event"] == "baseline"
    assert baseline["topic"] == "presence"
    assert "devices" in baseline["data"]

    kernel.note_presence_event("device.connected", {"device_id": "dev-new"})
    delta = sub.next_event(timeout_ms=3000)
    assert delta["event"] == "delta"
    assert delta["topic"] == "presence"
    assert delta["payload"]["kind"] == "device.connected"
    assert delta["payload"]["row"]["device_id"] == "dev-new"
    assert delta["payload"]["row"]["online"] is True
    sub.close()


def _next_topic_event(sub, topic: str, payload_kind: str, timeout_ms: int = 3000):
    """Subscriptions receive deltas for every topic (the shared stream
    contract in both oracles) — read until the wanted (topic, kind) pair."""
    deadline_ms = timeout_ms
    while True:
        event = sub.next_event(timeout_ms=deadline_ms)
        if event.get("topic") == topic and (event.get("payload") or {}).get("kind") == payload_kind:
            return event


def test_presence_disconnect_marks_row_stale(kernel):
    sub = kernel.subscribe(["presence"])
    sub.next_event(timeout_ms=3000)
    kernel.note_presence_event("device.connected", {"device_id": "dev-x"})
    _next_topic_event(sub, "presence", "device.connected")
    kernel.note_presence_event("device.disconnected", {"device_id": "dev-x"})
    delta = _next_topic_event(sub, "presence", "device.disconnected")
    row = delta["payload"]["row"]
    assert row["online"] is False
    assert row["stale"] is True
    sub.close()


def test_workshop_delta_on_map_set(kernel):
    sub = kernel.subscribe(["workshop"])
    baseline = sub.next_event(timeout_ms=3000)
    assert baseline["topic"] == "workshop"
    kernel.invoke(
        {
            "schema": "abi/v1",
            "verb": "capability.invoke",
            "scope": {"workspace_id": WS},
            "params": {"capability_id": "workshop.map.set", "params": {"object_id": "n1", "x": 5, "y": 6}},
            "caller": OPERATOR,
        },
        transport="inproc",
    )
    delta = sub.next_event(timeout_ms=3000)
    assert delta["event"] == "delta"
    assert delta["payload"]["kind"] == "map.object"
    assert delta["payload"]["workspace_id"] == WS
    assert delta["payload"]["object"]["id"] == "n1"
    assert delta["payload"]["object"]["x"] == 5
    sub.close()


def test_relay_bus_bridge(kernel):
    """Production wiring path: relay-bus events fold into topic deltas."""
    kernel.attach_presence_bus()
    sub = kernel.subscribe(["presence"])
    sub.next_event(timeout_ms=3000)
    from agents_relay import events as relay_events

    relay_events.emit_event("device.connected", {"device_id": "dev-bus"})
    delta = sub.next_event(timeout_ms=3000)
    assert delta["payload"]["kind"] == "device.connected"
    assert delta["payload"]["row"]["device_id"] == "dev-bus"
    sub.close()


def test_offline_with_live_lease_emits_trigger(kernel):
    """A dropped device holding run-lock leases is a durable trigger event,
    not a silent row."""
    from agents_relay import leases

    leases.hub_leases().acquire(WS, "s-1", "dev-doomed", run_id="r9")
    kernel.note_presence_event("device.connected", {"device_id": "dev-doomed"})
    kernel.note_presence_event("device.disconnected", {"device_id": "dev-doomed"})
    assert kernel.presence.trigger_error_count == 0
    notif_path = kernel.host.dir / "notifications.json"
    rows = json.loads(notif_path.read_text(encoding="utf-8"))
    hits = [r for r in rows if r.get("source") == "abi-trigger:presence.device.offline"]
    assert hits, rows
    assert "dev-doomed" in hits[0]["body"]


def test_offline_without_lease_is_quiet(kernel):
    kernel.note_presence_event("device.connected", {"device_id": "dev-quiet"})
    kernel.note_presence_event("device.disconnected", {"device_id": "dev-quiet"})
    assert kernel.presence.trigger_error_count == 0
    notif_path = kernel.host.dir / "notifications.json"
    assert not notif_path.exists() or "presence.device.offline" not in notif_path.read_text(encoding="utf-8")


# ---------------------------------------------------------------------------
# map:* datoms through store.db


def test_map_set_get_remove_roundtrip(kernel):
    set_out = _ok(
        _cap_invoke(
            kernel,
            "workshop.map.set",
            {"object_id": "n1", "kind": "session", "ref": "session:s-1", "x": 2, "y": 3, "dock": "left"},
        )
    )["output"]
    assert set_out["object"]["id"] == "n1"
    assert set_out["object"]["x"] == 2
    assert set_out["object"]["dock"] == "left"
    got = _ok(_cap_invoke(kernel, "workshop.map.get", {}))["output"]
    assert got["objects"]["n1"]["kind"] == "session"
    # Unplace is a restorable tombstone, not a delete.
    removed = _ok(_cap_invoke(kernel, "workshop.map.remove", {"object_id": "n1"}))["output"]
    assert removed["object"]["archived"] is True
    got = _ok(_cap_invoke(kernel, "workshop.map.get", {}))["output"]
    assert got["objects"]["n1"]["archived"] is True
    err = _err(_cap_invoke(kernel, "workshop.map.remove", {"object_id": "nope"}))
    assert err["code"] == "not_found"


def test_map_datoms_are_syncable_oplog(host, kernel):
    """Acceptance: the placement op travels the datom log — a second store
    ingests it with zero refusals (hub+spoke both accept map:* attrs)."""
    from agents_store import ingest as store_ingest

    from klanker import store_domains
    from klanker.msgsync import local_origin_prefixes, local_node_id

    _ok(_cap_invoke(kernel, "workshop.map.set", {"object_id": "n-sync", "kind": "session", "x": 1, "y": 1}))
    ws = host.workspace(WS)
    conn = store_connect(ws.dir / "store.db")
    try:
        node = local_node_id()
        ops = store_ingest.ops_since(conn, 0, origin_only=True, local_origins=local_origin_prefixes(node))
        map_ops = [op for op in ops if any(d["e"] == "map:n-sync" for d in op["datoms"])]
        assert map_ops, "no local-origin map op in the drain"
        assert map_ops[-1]["origin_actor"].startswith("map@")
    finally:
        conn.close()

    peer = store_connect(host.dir / "peer.db")
    try:
        store_domains.ensure_domains(peer)
        res = store_ingest.ingest(
            peer,
            map_ops[-1]["origin_actor"],
            map_ops[-1]["origin_seq"],
            map_ops[-1]["hlc"],
            [(d["e"], d["a"], d["v"], d["added"]) for d in map_ops[-1]["datoms"]],
        )
        assert res.refused == 0
        assert res.applied == len(map_ops[-1]["datoms"])
        row = peer.execute("SELECT v FROM v_current WHERE e='map:n-sync' AND a='map:kind'").fetchone()
        assert row is not None
    finally:
        peer.close()


# ---------------------------------------------------------------------------
# secret mediation


def test_secret_mediate_roundtrip(host, kernel):
    from agents_workspace import write_secret

    write_secret("LPB_TOKEN", "lpb_test_value", host=host, ws=None, scope="host")
    out = _ok(
        _cap_invoke(kernel, "secret.mediate", {"key": "LPB_TOKEN", "purpose": "board.mcp", "scope": "host"})
    )["output"]
    assert out["mediation_id"].startswith("med-")
    assert out["key"] == "LPB_TOKEN"
    assert out["purpose"] == "board.mcp"
    assert "lpb_test_value" not in json.dumps(out)
    # In-process release to the connector — never a wire payload.
    assert kernel.mediated_secret(out["mediation_id"], purpose="board.mcp") == "lpb_test_value"


def test_secret_mediate_missing_key_is_not_found(kernel):
    err = _err(_cap_invoke(kernel, "secret.mediate", {"key": "NOPE_KEY", "purpose": "board.mcp"}))
    assert err["code"] == "not_found"


def test_secret_mediate_purpose_binding(host, kernel):
    from agents_workspace import write_secret

    write_secret("LPB_TOKEN", "lpb_test_value", host=host, ws=None, scope="host")
    out = _ok(
        _cap_invoke(kernel, "secret.mediate", {"key": "LPB_TOKEN", "purpose": "board.mcp", "scope": "host"})
    )["output"]
    with pytest.raises(VerbError) as ei:
        kernel.mediated_secret(out["mediation_id"], purpose="other.purpose")
    assert ei.value.code == "forbidden"


def test_secret_mediate_revoke(host, kernel):
    from agents_workspace import write_secret

    write_secret("LPB_TOKEN", "lpb_test_value", host=host, ws=None, scope="host")
    out = _ok(
        _cap_invoke(kernel, "secret.mediate", {"key": "LPB_TOKEN", "purpose": "board.mcp", "scope": "host"})
    )["output"]
    revoked = _ok(
        _cap_invoke(kernel, "secret.mediate.revoke", {"mediation_id": out["mediation_id"]})
    )["output"]
    assert revoked["revoked"] is True
    with pytest.raises(VerbError) as ei:
        kernel.mediated_secret(out["mediation_id"], purpose="board.mcp")
    assert ei.value.code == "not_found"


def test_secret_mediate_grants(kernel):
    # plugin without cap:secret.use never resolves
    assert _ok(_resolve(kernel, "secret.mediate", caller=PLUGIN))["status"] == "forbidden"
    err = _err(_cap_invoke(kernel, "secret.mediate", {"key": "K", "purpose": "p"}, caller=PLUGIN))
    assert err["code"] == "forbidden"
    # plugin WITH cap:secret.use resolves (the §12.5 `secret.use` need)
    assert _ok(_resolve(kernel, "secret.mediate", caller=PLUGIN_GRANTED))["status"] == "ok"
    # a remote device without the control-plane grant is refused at invoke
    err = _err(_cap_invoke(kernel, "secret.mediate", {"key": "K", "purpose": "p"}, caller=REMOTE))
    assert err["code"] == "forbidden"

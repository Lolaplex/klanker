"""Unit coverage for wave A2a kernel semantics not reachable by conformance.

The abi transcripts pin the wire contract; these tests pin the durable
machinery behind it: the capability-decision audit trail, workspace pin
persistence, declaration signatures/collision, provider enable gating,
domain-namespace storage-class binding, and ui-state/plugin baseline
hydration from persisted truth.
"""
from __future__ import annotations

import json
import os

import pytest
from agents_workspace import Host, domain_storage_class

from klanker.kernel import Kernel
from klanker.kernel.plugin_home import person
from klanker.kernel.capabilities import CapabilityRegistry
from klanker.kernel.errors import VerbError
from klanker.kernel.state import (
    _DOMAIN_NAMESPACES,
    check_namespace_class,
    namespace_bound_class,
    state_key_namespace,
)

OPERATOR = {"id": "operator", "class": "operator-ui", "grants": ["*"]}
WS = "ws-a2"


def _host(tmp_path, monkeypatch):
    host_dir = tmp_path / "host"
    host_dir.mkdir()
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host_dir))
    host = Host.from_env()
    host.create(WS, label="a2 test")
    return host


def _kernel(host):
    return Kernel(
        host=host,
        relay_config=None,
        include_harness_catalog=False,
        register_core_capabilities=False,
    )


def _invoke(kernel, verb, params, caller=OPERATOR, workspace_id=WS):
    envelope = {
        "schema": "abi/v1",
        "verb": verb,
        "scope": {"workspace_id": workspace_id},
        "params": params,
        "caller": caller,
    }
    return kernel.invoke(envelope, transport="inproc")


def _ok(resp):
    assert resp["ok"] is True, resp
    return resp["result"]


def _err(resp):
    assert resp["ok"] is False, resp
    return resp["error"]


def _manifest(plugin_id, provides=None, **extra):
    return {
        "schema": "plugin/v1",
        "id": plugin_id,
        "version": "1.0.0",
        "trust_tier": "L0",
        "provides": provides or [],
        **extra,
    }


def _provides(cap_id, **fields):
    row = {"id": cap_id, "kind": "capability"}
    row.update(fields)
    return row


# ---------------------------------------------------------------------------
# resolver semantics


def test_ambiguous_providers_resolve_deterministically(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)

    def echo(params, _caller, _scope):
        return {"echo": params}

    kernel.capabilities.register("t.pick", provider_id="p.zeta", rank=20, origin="plugin", affordances=["sync"], invoker=echo)
    kernel.capabilities.register("t.pick", provider_id="p.alpha", rank=20, origin="plugin", affordances=["sync"], invoker=echo)
    kernel.capabilities.register("t.pick", provider_id="p.low", rank=50, origin="plugin", affordances=["sync"], invoker=echo)

    resolution = _ok(_invoke(kernel, "capability.resolve", {"capability_id": "t.pick"}))
    assert resolution["status"] == "ambiguous"
    # Deterministic order: rank, then provider_id — never dict order.
    assert [c["provider_id"] for c in resolution["candidates"]] == ["p.alpha", "p.zeta", "p.low"]

    # Pin override beats ranking.
    pinned = _ok(_invoke(kernel, "capability.pin", {"capability_id": "t.pick", "provider_id": "p.low"}))
    assert pinned["pinned"] is True
    resolution = _ok(_invoke(kernel, "capability.resolve", {"capability_id": "t.pick"}))
    assert resolution["status"] == "ok"
    assert resolution["provider"]["provider_id"] == "p.low"


def test_pin_persists_across_kernel_restart(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    echo = lambda params, _caller, _scope: {"echo": params}  # noqa: E731
    kernel.capabilities.register("t.pick", provider_id="p.alpha", rank=10, origin="core", affordances=["sync"], invoker=echo)
    kernel.capabilities.register("t.pick", provider_id="p.beta", rank=20, origin="core", affordances=["sync"], invoker=echo)
    _ok(_invoke(kernel, "capability.pin", {"capability_id": "t.pick", "provider_id": "p.beta"}))
    kernel.close()

    ws = host.workspace(WS)
    state_path = ws.dir / ".local" / "workspace-state.json"
    rows = json.loads(state_path.read_text(encoding="utf-8"))
    assert rows["keys"]["capability.pins"]["value"] == {"t.pick": "p.beta"}

    kernel2 = _kernel(host)
    kernel2.capabilities.register("t.pick", provider_id="p.alpha", rank=10, origin="core", affordances=["sync"], invoker=echo)
    kernel2.capabilities.register("t.pick", provider_id="p.beta", rank=20, origin="core", affordances=["sync"], invoker=echo)
    resolution = _ok(_invoke(kernel2, "capability.resolve", {"capability_id": "t.pick"}))
    assert resolution["status"] == "ok"
    assert resolution["provider"]["provider_id"] == "p.beta"


def test_declared_signature_collision_fails_closed():
    registry = CapabilityRegistry()
    echo = lambda params, _caller, _scope: params  # noqa: E731
    decl = _provides("t.cap", schema={"type": "object"})
    registry.register(
        "t.cap", provider_id="plugin.a", rank=50, origin="plugin", affordances=["sync"],
        invoker=echo, signature=decl, workspace_id="w1",
    )
    # Identical declaration dedupes.
    registry.register(
        "t.cap", provider_id="plugin.b", rank=50, origin="plugin", affordances=["sync"],
        invoker=echo, signature=decl, workspace_id="w1",
    )
    assert registry.provider_ids("t.cap", "w1") == {"plugin.a", "plugin.b"}
    # Same id, different shape -> refused closed.
    with pytest.raises(VerbError) as excinfo:
        registry.register(
            "t.cap", provider_id="plugin.evil", rank=50, origin="plugin", affordances=["sync"],
            invoker=echo, signature=_provides("t.cap", shape="different"), workspace_id="w1",
        )
    assert excinfo.value.code == "conflict"
    assert "plugin.evil" not in registry.provider_ids("t.cap", "w1")


def test_disabled_provider_is_invisible(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    _ok(_invoke(kernel, "plugin.install", {
        "manifest": _manifest("plug.off", provides=[_provides("t.offcap")]),
    }))
    # Installed plugins start disabled -> their providers are invisible.
    resolution = _ok(_invoke(kernel, "capability.resolve", {"capability_id": "t.offcap"}))
    assert resolution["status"] == "missing"
    assert "t.offcap" not in {row["id"] for row in _ok(_invoke(kernel, "capability.list", {}))["capabilities"]}

    _ok(_invoke(kernel, "plugin.enable", {"plugin_id": "plug.off"}))
    resolution = _ok(_invoke(kernel, "capability.resolve", {"capability_id": "t.offcap"}))
    assert resolution["status"] == "ok"
    assert resolution["provider"]["provider_id"] == "plugin.plug.off"
    assert resolution["provider"]["rank"] == 50
    assert resolution["provider"]["origin"] == "plugin"

    _ok(_invoke(kernel, "plugin.disable", {"plugin_id": "plug.off"}))
    resolution = _ok(_invoke(kernel, "capability.resolve", {"capability_id": "t.offcap"}))
    assert resolution["status"] == "missing"


def test_workspace_scoped_provider_isolation(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    host.create("ws-other", label="other", sync_policy="shared")
    kernel = _kernel(host)
    _ok(_invoke(kernel, "plugin.install", {"manifest": _manifest("plug.a", provides=[_provides("t.ws")])}))
    _ok(_invoke(kernel, "plugin.enable", {"plugin_id": "plug.a"}))

    here = _ok(_invoke(kernel, "capability.resolve", {"capability_id": "t.ws"}))
    assert here["status"] == "ok"
    elsewhere = _ok(_invoke(kernel, "capability.resolve", {"capability_id": "t.ws"}, workspace_id="ws-other"))
    assert elsewhere["status"] == "missing"


# ---------------------------------------------------------------------------
# audit trail


def _audit_rows(host, workspace_id=WS):
    ws = host.workspace(workspace_id) if workspace_id else None
    path = (ws.dir if ws else host.dir) / "capability-audit.jsonl"
    if not path.is_file():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def test_audit_records_register_override_and_denial(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    _ok(_invoke(kernel, "plugin.install", {"manifest": _manifest("plug.audit", provides=[_provides("t.audit")])}))
    _ok(_invoke(kernel, "plugin.enable", {"plugin_id": "plug.audit"}))

    # A pin override is a workspace-scoped audit row.
    _ok(_invoke(kernel, "capability.pin", {"capability_id": "t.audit", "provider_id": "plugin.plug.audit"}))

    # A denied invoke leaves a denial row with the caller.
    error = _err(_invoke(kernel, "capability.invoke", {"capability_id": "t.absent", "params": {}}))
    assert error["code"] == "missing_capability"

    kinds = [row["kind"] for row in _audit_rows(host)]
    assert "register" in kinds
    assert "override" in kinds
    assert "invoke-denied" in kinds
    override = [row for row in _audit_rows(host) if row["kind"] == "override"]
    assert override[0]["capability_id"] == "t.audit"
    assert override[0]["provider_id"] == "plugin.plug.audit"
    denial = [row for row in _audit_rows(host) if row["kind"] == "invoke-denied"]
    assert denial[0]["capability_id"] == "t.absent"
    assert denial[0]["status"] == "missing"
    assert denial[0]["caller_id"] == "operator"


def test_audit_records_collision_without_side_effects(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    _ok(_invoke(kernel, "plugin.install", {"manifest": _manifest("plug.one", provides=[_provides("t.coll", shape="a")])}))
    error = _err(_invoke(kernel, "plugin.install", {"manifest": _manifest("plug.two", provides=[_provides("t.coll", shape="b")])}))
    assert error["code"] == "invalid_request"
    assert error["details"]["capability_id"] == "t.coll"
    # Fail-closed: no plugin dir, no registration, but a durable audit row.
    _ok(_invoke(kernel, "plugin.enable", {"plugin_id": "plug.one"}))
    err = _err(_invoke(kernel, "plugin.get", {"plugin_id": "plug.two"}))
    assert err["code"] == "not_found"
    resolution = _ok(_invoke(kernel, "capability.resolve", {"capability_id": "t.coll"}))
    assert resolution["status"] == "ok"
    assert resolution["provider"]["provider_id"] == "plugin.plug.one"
    collisions = [row for row in _audit_rows(host) if row["kind"] == "collision"]
    assert collisions and collisions[0]["capability_id"] == "t.coll"


# ---------------------------------------------------------------------------
# state namespace binding


def test_namespace_binding_table():
    assert state_key_namespace("ui:prefs") == "ui"
    assert state_key_namespace("plain") is None
    for namespace in ("ui", "plugins"):
        assert namespace_bound_class(namespace) == "synced-store"
        assert domain_storage_class(namespace) == "synced-store"
    assert namespace_bound_class("blobs") == "local-ui"
    # Unlisted domain namespaces fail closed to host-only.
    for namespace in ("keys", "secrets", "memory", "config", "traces"):
        assert namespace_bound_class(namespace) == "host-only"
    # State-level prefixes are not domain namespaces.
    for prefix in ("map", "board", "prefs", "capability"):
        assert namespace_bound_class(prefix) is None


def test_namespace_binding_rejects_mislabeled_class(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    for storage_class, key in (
        ("local-ui", "ui:prefs"),
        ("host-only", "ui:prefs"),
        ("local-ui", "plugins:manifest"),
        ("local-ui", "keys:token"),
        ("synced-store", "keys:token"),
        ("synced-store", "blobs:cache"),
    ):
        error = _err(_invoke(kernel, "state.set", {
            "storage_class": storage_class, "key": key, "value": {"x": 1},
        }))
        assert error["code"] == "invalid_request", (storage_class, key, error)
        assert error["details"]["namespace"] == key.split(":", 1)[0]
    # Correct bindings are admitted (host-only stays inproc-only; blobs binds local-ui).
    _ok(_invoke(kernel, "state.set", {"storage_class": "host-only", "key": "keys:token", "value": {"ok": True}}))
    _ok(_invoke(kernel, "state.set", {"storage_class": "local-ui", "key": "blobs:cache", "value": {"hot": True}}))
    # And the declared-class violation is caught before storage dispatch:
    # synced-store rows for a bound-local-ui namespace never reach store.db.
    with pytest.raises(VerbError) as excinfo:
        check_namespace_class("synced-store", "blobs:x")
    assert excinfo.value.code == "invalid_request"


# ---------------------------------------------------------------------------
# ui-state / plugin topic hydration


def test_ui_state_baseline_hydrates_from_durable_state(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    _ok(_invoke(kernel, "state.set", {"storage_class": "local-ui", "key": "prefs", "value": {"open": True}}))
    _ok(_invoke(kernel, "state.set", {
        "storage_class": "local-ui", "key": "panel", "plugin_id": "plug.ui", "value": {"w": 10},
    }, caller={"id": "plug.ui", "class": "plugin-t1", "grants": []}))
    # host-only rows never enter the ui-state topic.
    _ok(_invoke(kernel, "state.set", {"storage_class": "host-only", "key": "secret", "value": 1}))
    kernel.close()

    kernel2 = _kernel(host)
    baseline = kernel2.hub.baseline_event("ui-state")
    data = baseline["data"]
    assert data[WS]["workspace"]["prefs"] == {"rev": 1, "value": {"open": True}}
    assert data[WS]["plug.ui"]["panel"] == {"rev": 1, "value": {"w": 10}}
    assert "secret" not in json.dumps(data)


def test_plugin_baseline_hydrates_from_durable_state(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    _ok(_invoke(kernel, "plugin.install", {"manifest": _manifest("plug.durable", provides=[_provides("t.d")])}))
    _ok(_invoke(kernel, "plugin.enable", {"plugin_id": "plug.durable"}))
    kernel.close()

    kernel2 = _kernel(host)
    baseline = kernel2.hub.baseline_event("plugin")
    rows = baseline["data"]["plugins"][WS]
    assert rows["plug.durable"]["enabled"] is True
    assert rows["plug.durable"]["origin"] == "user"
    # And the enabled provider is resolvable after restart.
    resolution = _ok(_invoke(kernel2, "capability.resolve", {"capability_id": "t.d"}))
    assert resolution["status"] == "ok"


def test_ui_state_delta_and_plugin_delta_streams(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    sub = kernel.subscribe(["ui-state", "plugin"], cursor=None)
    try:
        for _ in range(2):
            assert sub.next_event(timeout_ms=2000)["event"] == "baseline"
        _ok(_invoke(kernel, "state.set", {"storage_class": "local-ui", "key": "prefs", "value": {"open": True}}))
        delta = sub.next_event(timeout_ms=2000)
        assert delta["event"] == "delta"
        assert delta["topic"] == "ui-state"
        assert delta["op"] == "patch"
        assert delta["payload"]["scope"] == "workspace"
        assert delta["payload"]["key"] == "prefs"
        assert delta["payload"]["rev"] == 1

        _ok(_invoke(kernel, "plugin.install", {"manifest": _manifest("plug.stream", provides=[])}))
        delta = sub.next_event(timeout_ms=2000)
        assert delta["topic"] == "plugin"
        assert delta["op"] == "insert"
        assert delta["payload"]["plugin_id"] == "plug.stream"
        assert delta["payload"]["plugin"]["enabled"] is False
    finally:
        sub.close()


def test_a_subscriber_hears_only_the_topics_it_asked_for(tmp_path, monkeypatch):
    kernel = _kernel(_host(tmp_path, monkeypatch))
    sub = kernel.subscribe(["plugin"], cursor=None)
    try:
        assert sub.next_event()["topic"] == "plugin"
        _ok(_invoke(kernel, "state.set", {"storage_class": "local-ui", "key": "dev:x", "plugin_id": "p", "value": 1}))
        _ok(_invoke(kernel, "plugin.install", {"manifest": _manifest("plug.heard")}))
        event = sub.next_event()
        assert (event["topic"], event["payload"]["plugin_id"]) == ("plugin", "plug.heard")
    finally:
        sub.close()


# ---------------------------------------------------------------------------
# plugin lifecycle details


def test_plugin_install_writes_durable_rows_and_uninstall_reverses(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    _ok(_invoke(kernel, "plugin.install", {"manifest": _manifest("plug.files", provides=[_provides("t.f")])}))
    plugin_dir = person(host).root / "plug.files"
    assert (plugin_dir / "plugin.json").is_file()
    assert json.loads((plugin_dir / "install.json").read_text())["enabled"] is False

    _ok(_invoke(kernel, "plugin.enable", {"plugin_id": "plug.files"}))
    assert json.loads((plugin_dir / "install.json").read_text())["enabled"] is True

    _ok(_invoke(kernel, "plugin.uninstall", {"plugin_id": "plug.files"}))
    assert not (plugin_dir / "plugin.json").exists()
    assert "t.f" not in {row["id"] for row in _ok(_invoke(kernel, "capability.list", {}))["capabilities"]}


def test_plugin_reload_replaces_manifest_and_keeps_enabled(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    _ok(_invoke(kernel, "plugin.install", {"manifest": _manifest("plug.reload", provides=[_provides("t.r", shape="a")])}))
    _ok(_invoke(kernel, "plugin.enable", {"plugin_id": "plug.reload"}))
    # Rewrite the on-disk manifest with a version bump + identical provides.
    manifest = _manifest("plug.reload", provides=[_provides("t.r", shape="a")], version="1.0.1")
    (person(host).root / "plug.reload" / "plugin.json").write_text(json.dumps(manifest), encoding="utf-8")
    result = _ok(_invoke(kernel, "plugin.reload", {"plugin_id": "plug.reload"}))
    assert result["reloaded"] is True
    row = _ok(_invoke(kernel, "plugin.get", {"plugin_id": "plug.reload"}))["plugin"]
    assert row["version"] == "1.0.1"
    assert row["enabled"] is True


def test_plugin_lifecycle_requires_control_plane(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    plugin_caller = {"id": "plug.x", "class": "plugin-t1", "grants": []}
    error = _err(_invoke(kernel, "plugin.install", {"manifest": _manifest("plug.denied")}, caller=plugin_caller))
    assert error["code"] == "forbidden"
    # Read verbs stay open to any caller class.
    _ok(_invoke(kernel, "plugin.list", {}, caller=plugin_caller))

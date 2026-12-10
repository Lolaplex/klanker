"""Unit coverage for wave P2c — Tier 0/1/2 plugin proofs + reversible teardown.

These tests pin the kernel semantics a plugin-hosting surface relies on:

- ``incremental == recompute`` on the ``plugin`` and ``ui-state`` topics:
  after every mutation, the hub's incrementally-mutated projection must
  equal a fresh hydrator recompute (the differential state law).
- L0 lifecycle: install → enable → disable → uninstall round-trip with the
  plugin-topic delta sequence, and the reversible-teardown residue
  contract (manifest/install.json gone; ``state.json`` + ``dist/`` stay).
- ``plugin-t2`` state scoping: ``_check_state_access`` fail-closed rules —
  own-plugin local-ui pile only, host-only never, synced-store refuses
  without an explicit grant (which the empty plugin class ceilings can
  never carry anyway).
- ``capability.invoke`` on a plugin-provided capability answers the honest
  ``missing_capability`` seam (the A2b/P2 plugin bridge is not a caller
  path yet) — for operator callers AND for ``cap:<id>``-granted plugin
  callers, which are the only grants a plugin caller may carry.
"""
from __future__ import annotations

import json
import sys

import pytest
from agents_workspace import Host

from klanker.kernel import Kernel
from klanker.kernel.events import deepcopy_json

OPERATOR = {"id": "operator", "class": "operator-ui", "grants": ["*"]}
WS = "ws-p2c"

agents_design = pytest.importorskip(
    "agents_design", reason="L1 compiled-ir tests require the optional agents-design capability"
)


def _host(tmp_path, monkeypatch):
    host_dir = tmp_path / "host"
    host_dir.mkdir()
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host_dir))
    host = Host.from_env()
    host.create(WS, label="p2c test")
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
    manifest = {
        "schema": "plugin/v1",
        "id": plugin_id,
        "version": "1.0.0",
        "trust_tier": "L0",
        "provides": provides or [],
    }
    manifest.update(extra)
    return manifest


def _plugin_caller(plugin_id, cls="plugin-t2", grants=None):
    return {"id": plugin_id, "class": cls, "grants": grants or []}


def _next_topic_event(sub, topic, timeout_ms=2000):
    """Next stream event on `topic`, draining others.

    StreamSubscription.accepts does not filter by topic — a multi-topic hub
    delivers every published event to every subscriber — so tests that only
    care about one topic must consume the others explicitly (and this helper
    asserts nothing else arrived by returning them for inspection).
    """
    skipped = []
    while True:
        event = sub.next_event(timeout_ms=timeout_ms)
        if event.get("topic") == topic:
            return event, skipped
        skipped.append(event)


# ---------------------------------------------------------------------------
# incremental == recompute — the differential state law on plugin + ui-state
#
# `publish_delta`'s `mutate` updates hub.state[topic]; `baseline_event`
# recomputes via the hydrator. The law: after every mutation the two agree.
# Capture the incremental projection BEFORE baseline_event because the
# baseline call re-hydrates (and thereby rewrites) the projection slot.
# ---------------------------------------------------------------------------


def _assert_incremental_equals_recompute(kernel, topic):
    incremental = deepcopy_json(kernel.hub.state[topic])
    recompute = kernel.hub.baseline_event(topic)["data"]
    assert incremental == recompute, (
        f"{topic}: incremental projection drifted from recompute\n"
        f"incremental: {json.dumps(incremental, sort_keys=True)}\n"
        f"recompute:   {json.dumps(recompute, sort_keys=True)}"
    )


def test_plugin_topic_incremental_equals_recompute(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    _assert_incremental_equals_recompute(kernel, "plugin")

    _ok(_invoke(kernel, "plugin.install", {"manifest": _manifest("plug.law.a")}))
    _assert_incremental_equals_recompute(kernel, "plugin")

    _ok(_invoke(kernel, "plugin.install", {"manifest": _manifest("plug.law.b")}))
    _assert_incremental_equals_recompute(kernel, "plugin")

    _ok(_invoke(kernel, "plugin.enable", {"plugin_id": "plug.law.a"}))
    _assert_incremental_equals_recompute(kernel, "plugin")

    _ok(_invoke(kernel, "plugin.disable", {"plugin_id": "plug.law.a"}))
    _assert_incremental_equals_recompute(kernel, "plugin")

    _ok(_invoke(kernel, "plugin.uninstall", {"plugin_id": "plug.law.a"}))
    _assert_incremental_equals_recompute(kernel, "plugin")

    _ok(_invoke(kernel, "plugin.uninstall", {"plugin_id": "plug.law.b"}))
    # The last removal also drops the now-empty workspace bucket.
    _assert_incremental_equals_recompute(kernel, "plugin")


def test_ui_state_topic_incremental_equals_recompute(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    _assert_incremental_equals_recompute(kernel, "ui-state")

    _ok(_invoke(kernel, "state.set", {
        "storage_class": "local-ui", "key": "shell:chrome", "value": {"tabs": 1},
    }))
    _assert_incremental_equals_recompute(kernel, "ui-state")

    _ok(_invoke(kernel, "state.set", {
        "storage_class": "local-ui", "key": "shell:chrome", "value": {"tabs": 2},
    }))
    _assert_incremental_equals_recompute(kernel, "ui-state")

    # Plugin-scoped pile writes land under the plugin scope bucket.
    _ok(_invoke(kernel, "state.set", {
        "storage_class": "local-ui", "key": "note", "plugin_id": "plug.law",
        "value": "v1",
    }, caller=_plugin_caller("plug.law", cls="plugin-t1")))
    _assert_incremental_equals_recompute(kernel, "ui-state")

    # host-only writes never project onto the topic — still equal.
    _ok(_invoke(kernel, "state.set", {
        "storage_class": "host-only", "key": "keys:secret", "value": 1,
    }))
    _assert_incremental_equals_recompute(kernel, "ui-state")


# ---------------------------------------------------------------------------
# L0 lifecycle: delta sequence + reversible-teardown residue contract
# ---------------------------------------------------------------------------


def test_l0_lifecycle_delta_sequence_and_residue(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    ws = host.workspace(WS)
    plugin_dir = ws.dir / "plugins" / "plug.l0.life"

    sub = kernel.subscribe(["plugin"], cursor=None)
    try:
        assert sub.next_event(timeout_ms=2000)["event"] == "baseline"

        _ok(_invoke(kernel, "plugin.install", {"manifest": _manifest("plug.l0.life")}))
        delta = sub.next_event(timeout_ms=2000)
        assert delta["op"] == "insert"
        assert delta["payload"]["plugin"]["enabled"] is False

        # A durable plugin-scoped state row + a staged dist asset — the
        # residue reversible teardown must KEEP.
        _ok(_invoke(kernel, "state.set", {
            "storage_class": "local-ui", "key": "note", "plugin_id": "plug.l0.life",
            "value": "kept",
        }, caller=_plugin_caller("plug.l0.life")))
        (plugin_dir / "dist").mkdir(parents=True, exist_ok=True)
        (plugin_dir / "dist" / "theme.css").write_text("/* staged */", encoding="utf-8")

        _ok(_invoke(kernel, "plugin.enable", {"plugin_id": "plug.l0.life"}))
        delta, skipped = _next_topic_event(sub, "plugin")
        # The ui-state patch from the state.set above is the only other topic.
        assert [e.get("topic") for e in skipped] == ["ui-state"]
        assert delta["op"] == "patch"
        assert delta["payload"]["plugin"]["enabled"] is True

        _ok(_invoke(kernel, "plugin.disable", {"plugin_id": "plug.l0.life"}))
        delta, _ = _next_topic_event(sub, "plugin")
        assert delta["op"] == "patch"
        assert delta["payload"]["plugin"]["enabled"] is False

        _ok(_invoke(kernel, "plugin.uninstall", {"plugin_id": "plug.l0.life"}))
        delta, _ = _next_topic_event(sub, "plugin")
        assert delta["op"] == "remove"
        assert delta["payload"]["plugin_id"] == "plug.l0.life"
        assert "plugin" not in delta["payload"]
    finally:
        sub.close()

    # Reversible teardown: identity + lifecycle rows are gone, data stays.
    # The local-ui plugin pile lives under .local/plugins/<id>/ (relocated
    # off <ws>/plugins/ because that domain binds synced-store).
    assert not (plugin_dir / "plugin.json").exists()
    assert not (plugin_dir / "install.json").exists()
    assert (ws.dir / ".local" / "plugins" / "plug.l0.life" / "state.json").is_file()
    assert (plugin_dir / "dist" / "theme.css").is_file()
    _err(_invoke(kernel, "plugin.get", {"plugin_id": "plug.l0.life"}))


def test_uninstalled_plugin_state_pile_remains_readable(tmp_path, monkeypatch):
    """The teardown keeps the pile AND it stays reachable — reinstalling the
    same id re-binds the same data scope (reversible, not destructive)."""
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    caller = _plugin_caller("plug.l0.keep")
    _ok(_invoke(kernel, "plugin.install", {"manifest": _manifest("plug.l0.keep")}))
    _ok(_invoke(kernel, "state.set", {
        "storage_class": "local-ui", "key": "note", "plugin_id": "plug.l0.keep",
        "value": "persisted",
    }, caller=caller))
    _ok(_invoke(kernel, "plugin.uninstall", {"plugin_id": "plug.l0.keep"}))
    row = _ok(_invoke(kernel, "state.get", {
        "storage_class": "local-ui", "key": "note", "plugin_id": "plug.l0.keep",
    }, caller=caller))
    assert row["value"] == "persisted"
    assert row["rev"] == 1


# ---------------------------------------------------------------------------
# plugin-t2 state scoping — fail-closed rules behind the AppBridge pin
# ---------------------------------------------------------------------------


def test_plugin_t2_state_scope_fail_closed(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    caller = _plugin_caller("plug.t2")

    # Own pile: allowed.
    _ok(_invoke(kernel, "state.set", {
        "storage_class": "local-ui", "key": "note", "plugin_id": "plug.t2",
        "value": {"x": 1},
    }, caller=caller))

    # Missing plugin_id — a plugin caller can never address the ws pile.
    error = _err(_invoke(kernel, "state.set", {
        "storage_class": "local-ui", "key": "note", "value": 1,
    }, caller=caller))
    assert error["code"] == "forbidden"

    # Foreign plugin pile — forbidden, never reachable.
    error = _err(_invoke(kernel, "state.get", {
        "storage_class": "local-ui", "key": "note", "plugin_id": "other.plug",
    }, caller=caller))
    assert error["code"] == "forbidden"
    assert error["details"]["plugin_id"] == "other.plug"

    # host-only is never a plugin lane.
    error = _err(_invoke(kernel, "state.set", {
        "storage_class": "host-only", "key": "keys:x", "value": 1,
        "plugin_id": "plug.t2",
    }, caller=caller))
    assert error["code"] == "forbidden"


def test_plugin_t2_synced_store_requires_a_grant_it_cannot_hold(tmp_path, monkeypatch):
    """``state:synced-store`` is not a ``cap:`` grant, so the empty plugin
    class ceilings strip it at attenuation — the plugin path to synced-store
    stays closed at BOTH layers (attestation + _check_state_access)."""
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    caller = _plugin_caller("plug.t2", grants=["state:synced-store"])
    error = _err(_invoke(kernel, "state.set", {
        "storage_class": "synced-store", "key": "synced:x", "plugin_id": "plug.t2",
        "value": 1,
    }, caller=caller))
    assert error["code"] == "forbidden"


def test_plugin_t1_same_state_scope_rules(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    caller = _plugin_caller("plug.t1", cls="plugin-t1")
    _ok(_invoke(kernel, "state.set", {
        "storage_class": "local-ui", "key": "k", "plugin_id": "plug.t1", "value": 1,
    }, caller=caller))
    error = _err(_invoke(kernel, "state.get", {
        "storage_class": "local-ui", "key": "k", "plugin_id": "plug.t2",
    }, caller=caller))
    assert error["code"] == "forbidden"


# ---------------------------------------------------------------------------
# capability.invoke — the honest missing bridge seam
# ---------------------------------------------------------------------------


def test_capability_invoke_plugin_provider_is_honest_missing(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    _ok(_invoke(kernel, "plugin.install", {
        "manifest": _manifest("plug.cap", provides=[{"id": "t.echo", "kind": "capability"}]),
    }))
    _ok(_invoke(kernel, "plugin.enable", {"plugin_id": "plug.cap"}))

    resolution = _ok(_invoke(kernel, "capability.resolve", {"capability_id": "t.echo"}))
    assert resolution["status"] == "ok"
    assert resolution["provider"]["provider_id"] == "plugin.plug.cap"

    # Operator caller: resolution succeeds, invocation answers the marked seam.
    error = _err(_invoke(kernel, "capability.invoke", {
        "capability_id": "t.echo", "params": {"x": 1},
    }))
    assert error["code"] == "missing_capability"
    assert error["details"]["surface"] == "capability.invoke"
    assert error["details"]["provider_id"] == "plugin.plug.cap"


def test_capability_invoke_plugin_caller_cap_grant_same_seam(tmp_path, monkeypatch):
    """``cap:<id>`` grants are the only grants a plugin caller may carry
    (empty class ceiling + cap: carve-out). The grant survives attenuation
    but the plugin bridge is still missing_capability — pinned here so the
    bridge seam can't silently regress to a fake success path."""
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    _ok(_invoke(kernel, "plugin.install", {
        "manifest": _manifest("plug.cap2", provides=[{"id": "t.echo2", "kind": "capability"}]),
    }))
    _ok(_invoke(kernel, "plugin.enable", {"plugin_id": "plug.cap2"}))
    error = _err(_invoke(kernel, "capability.invoke", {
        "capability_id": "t.echo2", "params": {},
    }, caller=_plugin_caller("plug.t2", grants=["cap:t.echo2"])))
    assert error["code"] == "missing_capability"


# ---------------------------------------------------------------------------
# L1 compiled-ir install — the real gate feeding kl-compiled-ir
# ---------------------------------------------------------------------------


def _l1_params(plugin_id):
    design = {
        "name": "p2c-ir",
        "tokens": {"color": {"$type": "color", "bg": {"$value": "#0b1220", "$css": "--ir-bg"}}},
        "mechanisms": {
            "w-clock": {
                "runtime": "/plugins/_runtime/web-engine.runtime.js",
                "tag": "w-clock",
                "attrs": ["label"],
                "slot": False,
            }
        },
        "boxes": {
            "root": {
                "controls": {"tokens": ["color.bg"]},
                "outputs": {
                    "view": {
                        "tag": "section",
                        "children": [
                            {"mechanism": "w-clock", "attrs": {"label": "p2c"}},
                            {"tag": "p", "text": "kl.p2c.ir"},
                        ],
                    }
                },
                "styles": [{"selector": "section", "declarations": {"background": "$color.bg"}}],
            }
        },
        "page": {
            "title": "kl.p2c.ir",
            "root_box": "root",
            "runtime_scripts": ["/plugins/_runtime/web-engine.runtime.js"],
        },
        "fragments": {},
    }
    sha = agents_design.ir_sha256(agents_design.parse_design(design))
    return {
        "manifest": _manifest(
            plugin_id,
            trust_tier="L1",
            render="shadow-wc",
            ir_sha256=sha,
        ),
        "source": "compiled-ir",
        "design": design,
    }


def test_l1_install_roundtrip_manifest_render_and_dist(tmp_path, monkeypatch):
    """The kl-compiled-ir mount reads exactly what the L1 gate staged:
    manifest ``render`` + ``entry`` fields via plugin.get, and the derived
    index.html/tokens.css/components.css under dist/."""
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    ws = host.workspace(WS)
    _ok(_invoke(kernel, "plugin.install", _l1_params("plug.l1.mount")))

    row = _ok(_invoke(kernel, "plugin.get", {"plugin_id": "plug.l1.mount"}))
    assert row["manifest"]["render"] == "shadow-wc"
    assert row["plugin"]["trust_tier"] == "L1"
    dist = ws.dir / "plugins" / "plug.l1.mount" / "dist"
    index = (dist / "index.html").read_text(encoding="utf-8")
    # The mount element parses these links + runtime declarations.
    assert "./tokens.css" in index and "./components.css" in index
    assert "/plugins/_runtime/web-engine.runtime.js" in index

    _ok(_invoke(kernel, "plugin.enable", {"plugin_id": "plug.l1.mount"}))
    _ok(_invoke(kernel, "plugin.uninstall", {"plugin_id": "plug.l1.mount"}))
    # Reversible teardown for L1: derived artifacts stay on disk.
    assert (dist / "index.html").is_file()
    assert not (ws.dir / "plugins" / "plug.l1.mount" / "plugin.json").exists()

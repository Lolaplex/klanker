"""Synced-store backend coverage for the kernel ``state.*`` verbs.

The ``synced-store`` lane persists state as ``state:<scope>/<key>`` datoms
in ``<ws>/store.db`` (the ``map:*``/A5 precedent) instead of a JSON file:
per-user chrome travels to share peers under the workspace sync policy and
merges last-writer-wins on the datom ord.  These tests pin the seam:

- set/get/patch round-trip + expected_rev optimistic concurrency
- the ``dev:`` key-prefix binding (per-device stays ``local-ui``)
- remote-origin ingest acceptance (second store folds in, LWW on ord)
- tombstone propagation (``state:deleted`` rows read absent, fold out of
  the ``ui-state`` projection)
- ``ui-state`` deltas for local commits AND ``note_synced_state`` folds
- drain/echo discipline: state ops are minted under a ``state@<node>:``
  local origin so ``ops_since(local_origins=...)`` ships them and the peer
  never echoes them back
"""
from __future__ import annotations

import json

import pytest
from agents_store.db import connect as store_connect
from agents_store.ingest import ingest
from agents_workspace import Host

from klanker.kernel import Kernel
from klanker.kernel.errors import VerbError
from klanker.kernel.state import (
    StateStore,
    synced_entity,
    synced_entity_row,
    synced_scope_rows,
)
from klanker.msgsync import _fresh_ord, actor, local_node_id, next_seq

OPERATOR = {"id": "operator", "class": "operator-ui", "grants": ["*"]}
WS = "ws-synced"


def _host(tmp_path, monkeypatch):
    host_dir = tmp_path / "host"
    host_dir.mkdir()
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host_dir))
    host = Host.from_env()
    host.create(WS, label="synced state test")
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


def _remote_ingest(conn, node, entity, datoms, hlc):
    """Append one remote-origin op — the shape a share peer's op frame
    carries into ``WsSync._ingest``."""
    origin = actor("state", node, entity.split("/", 1)[1])
    return ingest(conn, origin, next_seq(conn, origin), hlc, datoms)


# ---------------------------------------------------------------------------
# round-trip


def test_synced_store_round_trip_and_rev(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)

    err = _err(_invoke(kernel, "state.get", {
        "storage_class": "synced-store", "key": "shell:chrome"}))
    assert err["code"] == "not_found"

    _ok(_invoke(kernel, "state.set", {
        "storage_class": "synced-store", "key": "shell:chrome",
        "value": {"tabs": ["workshop"]}, "expected_rev": 0}))
    row = _ok(_invoke(kernel, "state.get", {
        "storage_class": "synced-store", "key": "shell:chrome"}))
    assert row == {"key": "shell:chrome", "rev": 1, "value": {"tabs": ["workshop"]}}

    _ok(_invoke(kernel, "state.patch", {
        "storage_class": "synced-store", "key": "shell:chrome",
        "patch": [{"op": "replace", "path": "/tabs", "value": ["chat"]}],
        "expected_rev": 1}))
    row = _ok(_invoke(kernel, "state.get", {
        "storage_class": "synced-store", "key": "shell:chrome"}))
    assert row["rev"] == 2 and row["value"] == {"tabs": ["chat"]}

    # Optimistic concurrency: a stale expected_rev conflicts loudly.
    err = _err(_invoke(kernel, "state.set", {
        "storage_class": "synced-store", "key": "shell:chrome",
        "value": {"tabs": []}, "expected_rev": 1}))
    assert err["code"] == "conflict"
    assert err["details"]["actual_rev"] == 2


def test_synced_store_persists_datoms_and_survives_restart(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    _ok(_invoke(kernel, "state.set", {
        "storage_class": "synced-store", "key": "chat:ws", "plugin_id": "plug.x",
        "value": {"draft": "hi"}}))
    kernel.close()

    ws = host.workspace(WS)
    conn = store_connect(ws.dir / "store.db")
    try:
        entity = synced_entity("plug.x", "chat:ws")
        rows = dict(conn.execute(
            "SELECT a, v FROM v_current WHERE e = ? AND a LIKE 'state:%'",
            (entity,)))
        assert rows["state:scope"] == "plug.x"
        assert rows["state:key"] == "chat:ws"
        assert json.loads(rows["state:value"]) == {"draft": "hi"}
        assert rows["state:rev"] == "1"
    finally:
        conn.close()

    kernel2 = _kernel(host)
    row = _ok(_invoke(kernel2, "state.get", {
        "storage_class": "synced-store", "key": "chat:ws",
        "plugin_id": "plug.x"}))
    assert row["rev"] == 1 and row["value"] == {"draft": "hi"}


def test_synced_store_no_file_pile(tmp_path, monkeypatch):
    """Synced rows are datoms only — no ``.local/`` file is written."""
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    _ok(_invoke(kernel, "state.set", {
        "storage_class": "synced-store", "key": "shell:chrome", "value": {"a": 1}}))
    ws = host.workspace(WS)
    assert not (ws.dir / ".local" / "workspace-state.json").exists()
    assert not (ws.dir / "ui" / "workspace-state.json").exists()


# ---------------------------------------------------------------------------
# namespace binding


def test_dev_prefix_binds_local_ui(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    err = _err(_invoke(kernel, "state.set", {
        "storage_class": "synced-store", "key": "dev:shell.layout", "value": {"w": 1}}))
    assert err["code"] == "invalid_request"
    assert err["details"]["bound_storage_class"] == "local-ui"
    err = _err(_invoke(kernel, "state.get", {
        "storage_class": "synced-store", "key": "dev:shell.layout"}))
    assert err["code"] == "invalid_request"

    _ok(_invoke(kernel, "state.set", {
        "storage_class": "local-ui", "key": "dev:shell.layout", "value": {"w": 1}}))
    ws = host.workspace(WS)
    pile = json.loads(
        (ws.dir / ".local" / "workspace-state.json").read_text(encoding="utf-8"))
    assert pile["keys"]["dev:shell.layout"]["value"] == {"w": 1}
    # …and the dev row never reached the synced pile.
    conn = store_connect(ws.dir / "store.db")
    try:
        assert not list(conn.execute(
            "SELECT 1 FROM v_current WHERE e LIKE 'state:%'"))
    finally:
        conn.close()


def test_strip_refused_on_synced_store(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    err = _err(_invoke(kernel, "state.set", {
        "storage_class": "synced-store", "key": "shell:chrome",
        "value": {"a": 1}, "strip": {"ephemeral": True}}))
    assert err["code"] == "invalid_request"


# ---------------------------------------------------------------------------
# remote ingest — the share-peer fold


def test_remote_ingest_accepted_and_lww(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    ws = host.workspace(WS)
    _ok(_invoke(kernel, "state.set", {
        "storage_class": "synced-store", "key": "shell:chrome",
        "value": {"activeTabId": "chat"}}))

    conn = store_connect(ws.dir / "store.db")
    try:
        entity = synced_entity("workspace", "shell:chrome")
        # A remote op at a HIGHER ord wins the row (LWW).  _fresh_ord
        # mints above the store's HLC head — the same shape a peer's own
        # clock produces when its write lands on us.
        res = _remote_ingest(conn, "nodeB", entity, [
            (entity, "state:value", json.dumps({"activeTabId": "inbox"}), True),
            (entity, "state:rev", "9", True),
        ], _fresh_ord(conn, "nodeB"))
        assert res.applied, res.refused
        # A remote op at a LOWER ord loses — the local row stands.
        res = _remote_ingest(conn, "nodeB", entity, [
            (entity, "state:value", json.dumps({"activeTabId": "stale"}), True),
            (entity, "state:rev", "1", True),
        ], "0000000000001.00000.nodeB")
        # The op itself applies (dedupe only rejects replays); the view
        # keeps the higher-ord value.
        assert res.applied
    finally:
        conn.close()

    row = _ok(_invoke(kernel, "state.get", {
        "storage_class": "synced-store", "key": "shell:chrome"}))
    assert row["rev"] == 9 and row["value"] == {"activeTabId": "inbox"}


def test_remote_tombstone_reads_absent_and_restores(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    ws = host.workspace(WS)
    _ok(_invoke(kernel, "state.set", {
        "storage_class": "synced-store", "key": "workshop:chrome",
        "value": {"coachmark_dismissed": True}}))

    conn = store_connect(ws.dir / "store.db")
    try:
        entity = synced_entity("workspace", "workshop:chrome")
        _remote_ingest(conn, "nodeB", entity, [
            (entity, "state:deleted", "true", True),
        ], _fresh_ord(conn, "nodeB"))
        row = synced_entity_row(conn, entity)
        assert row["deleted"] is True
        assert synced_scope_rows(conn) == {}
    finally:
        conn.close()

    err = _err(_invoke(kernel, "state.get", {
        "storage_class": "synced-store", "key": "workshop:chrome"}))
    assert err["code"] == "not_found"

    # A rewrite clears the tombstone — deleted keys are restorable.
    _ok(_invoke(kernel, "state.set", {
        "storage_class": "synced-store", "key": "workshop:chrome",
        "value": {"coachmark_dismissed": False}}))
    row = _ok(_invoke(kernel, "state.get", {
        "storage_class": "synced-store", "key": "workshop:chrome"}))
    assert row["value"] == {"coachmark_dismissed": False}


# ---------------------------------------------------------------------------
# ui-state topic: local deltas, remote folds, baseline


def test_ui_state_delta_on_synced_write(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    sub = kernel.subscribe(["ui-state"], cursor=None)
    try:
        assert sub.next_event(timeout_ms=2000)["event"] == "baseline"
        _ok(_invoke(kernel, "state.set", {
            "storage_class": "synced-store", "key": "shell:chrome",
            "value": {"activeTabId": "workshop"}}))
        delta = sub.next_event(timeout_ms=2000)
        assert delta["event"] == "delta" and delta["topic"] == "ui-state"
        assert delta["payload"]["storage_class"] == "synced-store"
        assert delta["payload"]["key"] == "shell:chrome"
        assert delta["payload"]["rev"] == 1
        assert delta["payload"]["value"] == {"activeTabId": "workshop"}
    finally:
        sub.close()


def test_ui_state_baseline_includes_synced_rows(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    _ok(_invoke(kernel, "state.set", {
        "storage_class": "synced-store", "key": "shell:chrome",
        "value": {"activeTabId": "chat"}}))
    _ok(_invoke(kernel, "state.set", {
        "storage_class": "local-ui", "key": "dev:shell.chrome",
        "value": {"overlays": []}}))
    kernel.close()

    kernel2 = _kernel(host)
    data = kernel2.hub.baseline_event("ui-state")["data"]
    assert data[WS]["workspace"]["shell:chrome"] == {
        "rev": 1, "value": {"activeTabId": "chat"}}
    assert data[WS]["workspace"]["dev:shell.chrome"] == {
        "rev": 1, "value": {"overlays": []}}


def test_note_synced_state_folds_remote_rows(tmp_path, monkeypatch):
    """The wssync ``uistate.changed`` fold: committed remote rows land on
    the same ui-state topic under ``source: sync`` — and ``deleted`` rows
    drop out of the projection."""
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    _ok(_invoke(kernel, "state.set", {
        "storage_class": "synced-store", "key": "chat:ws",
        "value": {"drafts": {"s1": "a"}}}))
    sub = kernel.subscribe(["ui-state"], cursor=None)
    try:
        assert sub.next_event(timeout_ms=2000)["event"] == "baseline"
        kernel.note_synced_state(WS, [
            {"scope": "workspace", "key": "chat:ws", "rev": 4,
             "value": {"drafts": {"s1": "b"}}, "deleted": False},
            {"scope": "workspace", "key": "shell:chrome", "rev": 2,
             "value": {"activeTabId": "inbox"}, "deleted": False},
        ])
        delta = sub.next_event(timeout_ms=2000)
        assert delta["payload"]["source"] == "sync"
        assert delta["payload"]["storage_class"] == "synced-store"
        keys = {e["key"]: e for e in delta["payload"]["entries"]}
        assert keys["chat:ws"]["rev"] == 4
        assert keys["shell:chrome"]["value"] == {"activeTabId": "inbox"}

        kernel.note_synced_state(WS, [
            {"scope": "workspace", "key": "shell:chrome", "rev": 3,
             "value": None, "deleted": True},
        ])
        delta = sub.next_event(timeout_ms=2000)
        entry = delta["payload"]["entries"][0]
        assert entry["deleted"] is True and entry["key"] == "shell:chrome"
        # The projection actually dropped the key (mutate pops it).
        baseline = kernel.hub.baseline_event("ui-state")["data"]
        assert "shell:chrome" not in baseline.get(WS, {}).get("workspace", {})
    finally:
        sub.close()


# ---------------------------------------------------------------------------
# drain discipline


def test_state_ops_mint_under_local_origin(tmp_path, monkeypatch):
    """Synced writes mint a ``state@<node>`` origin — inside
    ``local_origin_prefixes`` — so the spoke drain ships them and a peer's
    copy never echoes back through ``ops_since(local_origins=...)``."""
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    _ok(_invoke(kernel, "state.set", {
        "storage_class": "synced-store", "key": "shell:chrome", "value": {"x": 1}}))

    from agents_store.ingest import ops_since

    from klanker.msgsync import local_origin_prefixes

    ws = host.workspace(WS)
    conn = store_connect(ws.dir / "store.db")
    try:
        node = local_node_id()
        local_ops = ops_since(
            conn, 0, origin_only=True,
            local_origins=local_origin_prefixes(node))
        origins = [op["origin_actor"] or "" for op in local_ops]
        assert any(o.startswith(f"state@{node}:") for o in origins), origins
        # A foreign node's state ops are NOT local for this host — a peer
        # relayed through us is never re-drained as our own write.
        _remote_ingest(conn, "nodeB", synced_entity("workspace", "shell:chrome"), [
            (synced_entity("workspace", "shell:chrome"), "state:rev", "2", True),
        ], _fresh_ord(conn, "nodeB"))
        local_ops = ops_since(
            conn, 0, origin_only=True,
            local_origins=local_origin_prefixes(node))
        assert not any((op["origin_actor"] or "").startswith("state@nodeB:")
                       for op in local_ops)
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# local-ui relocation (the ``ui/`` collision resolution)


def test_local_ui_lives_under_dot_local_and_migrates(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    ws = host.workspace(WS)
    legacy = ws.dir / "ui" / "workspace-state.json"
    legacy.parent.mkdir(parents=True, exist_ok=True)
    legacy.write_text(json.dumps(
        {"keys": {"old": {"rev": 3, "value": {"x": 1}}}}), encoding="utf-8")

    kernel = _kernel(host)
    row = _ok(_invoke(kernel, "state.get", {
        "storage_class": "local-ui", "key": "old"}))
    assert row["rev"] == 3 and row["value"] == {"x": 1}
    # Lazy migration: the read renamed the pile forward.
    assert not legacy.exists()
    assert (ws.dir / ".local" / "workspace-state.json").is_file()


def test_state_store_direct_round_trip(tmp_path, monkeypatch):
    """StateStore without a kernel — the seams tests and tools call."""
    host = _host(tmp_path, monkeypatch)
    emitted = []
    store = StateStore(host, on_write=lambda *a: emitted.append(a))
    ws = host.workspace(WS)
    store.write(ws, "synced-store", "shell:chrome", None, {"v": 1}, 0)
    assert store.get(ws, "synced-store", "shell:chrome", None)["rev"] == 1
    assert emitted == [
        (WS, "synced-store", "shell:chrome", None, 1, {"v": 1}, None)]
    with pytest.raises(VerbError) as excinfo:
        store.write(ws, "synced-store", "shell:chrome", None, {"v": 2}, 0)
    assert excinfo.value.code == "conflict"
    store.close()

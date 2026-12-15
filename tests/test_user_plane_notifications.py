"""User-plane notification projection, replication, and plane isolation."""

from __future__ import annotations

import json
import time
from pathlib import Path

from agents_store import connect
from agents_store.ingest import ops_since
from agents_workspace import Host


def _record(notif_id="ntf_user", **extra):
    row = {
        "id": notif_id,
        "ts": time.time(),
        "created_at": "2026-01-01T00:00:00Z",
        "type": "routine",
        "severity": "normal",
        "title": "morning briefing",
        "body": "personal owner alert",
        "url": "/",
        "workspace": "",
        "scope": "user",
        "persona": "default",
        "session": "routine:morning",
        "source": "routine:morning",
        "ref_id": "morning",
        "dedupe_key": f"routine:{notif_id}",
        "read": False,
        "read_at": None,
        "dismissed": False,
        "dismissed_at": None,
        "resolved_at": None,
        "origin_host": "host-a",
    }
    row.update(extra)
    return row


def _notif_attrs(path: Path, notif_id="ntf_user"):
    if not path.is_file():
        return {}
    conn = connect(path, check_same_thread=False)
    try:
        return dict(conn.execute(
            "SELECT a, v FROM v_current WHERE e = ?",
            (f"notif:{notif_id}",),
        ))
    finally:
        conn.close()


def test_user_scope_projects_to_owner_plane_never_workspace(tmp_path):
    from klanker.notifsync import write_notif_datoms
    host = Host.from_env()
    ws = host.create("alpha")
    user = host.ensure_owner_user()
    record = _record(workspace=ws.id)  # association is metadata, not transport plane

    assert write_notif_datoms(record) is True
    user_attrs = _notif_attrs(Path(user.store_db))
    ws_attrs = _notif_attrs(Path(ws.store_db))
    assert user_attrs["notif:scope"] == "user"
    assert user_attrs["notif:title"] == "morning briefing"
    assert ws_attrs == {}


def test_missing_scope_defaults_solo_owner_alerts_to_user_and_shared_to_workspace(tmp_path):
    from klanker.notifsync import write_notif_datoms

    host = Host.from_env()
    solo = host.create("solo-alerts")
    user = host.ensure_owner_user()
    assert write_notif_datoms(_record("ntf_infer_user", workspace=solo.id, scope="")) is True
    assert _notif_attrs(Path(user.store_db), "ntf_infer_user")["notif:scope"] == "user"
    assert _notif_attrs(Path(solo.store_db), "ntf_infer_user") == {}

    shared = host.create("shared-alerts", sync_policy="shared")
    assert write_notif_datoms(_record("ntf_infer_ws", workspace=shared.id, scope="")) is True
    assert _notif_attrs(Path(shared.store_db), "ntf_infer_ws")["notif:scope"] == "workspace"
    assert _notif_attrs(Path(user.store_db), "ntf_infer_ws") == {}


def test_workspace_scope_stays_in_workspace_plane(tmp_path):
    from klanker.notifsync import write_notif_datoms
    host = Host.from_env()
    ws = host.create("alpha")
    user = host.ensure_owner_user()
    record = _record("ntf_ws", workspace=ws.id, scope="workspace")

    assert write_notif_datoms(record) is True
    assert _notif_attrs(Path(ws.store_db), "ntf_ws")["notif:scope"] == "workspace"
    assert _notif_attrs(Path(user.store_db), "ntf_ws") == {}


def test_materialize_user_notification_pushes_once_and_read_state_roundtrips(tmp_path, monkeypatch):
    import agents_relay.notifications as relay_notifs
    from klanker.notifsync import materialize_user_from_envelopes, write_notif_datoms
    host = Host.from_env()
    user = host.ensure_owner_user()
    user_db = Path(user.store_db)
    assert write_notif_datoms(_record()) is True
    conn = connect(user_db, check_same_thread=False)
    try:
        envelopes = ops_since(conn, 0)
    finally:
        conn.close()

    # Simulate the receiving host's empty canonical notification center.
    notif_path = Host.from_env().dir / "notifications.json"
    if notif_path.exists():
        notif_path.unlink()
    pushes = []
    monkeypatch.setattr(relay_notifs, "_deliver_web_push", lambda row, cfg, prefs, *, quiet=False: pushes.append((row.get("id"), quiet)) or {"status": "sent", "target": "web"})

    conn = connect(user_db, check_same_thread=False)
    try:
        assert materialize_user_from_envelopes(conn, envelopes) == 1
        assert pushes == [("ntf_user", False)]
        # Re-ingest/re-materialize is idempotent: no duplicate push and no row reset.
        assert materialize_user_from_envelopes(conn, envelopes) == 1
        assert pushes == [("ntf_user", False)]
    finally:
        conn.close()

    stored = relay_notifs.get_notification("ntf_user")
    assert stored is not None
    assert stored["read"] is False

    # A peer-side read mutation projects back into the same user-plane entity.
    updated = dict(stored, read=True, read_at="2026-01-01T00:02:00Z", scope="user")
    assert write_notif_datoms(updated) is True
    attrs = _notif_attrs(user_db)
    assert attrs["notif:scope"] == "user"
    assert attrs["notif:read"] == "true"
    assert attrs["notif:read_at"] == "2026-01-01T00:02:00Z"


def test_usersync_materialize_hook_materializes_incoming_notification(tmp_path, monkeypatch):
    import agents_relay.notifications as relay_notifs
    from klanker.notifsync import write_notif_datoms
    from klanker.usersync import UserSync

    user = Host.from_env().ensure_owner_user()
    assert write_notif_datoms(_record("ntf_hook")) is True
    source = connect(user.store_db, check_same_thread=False)
    try:
        envelopes = ops_since(source, 0)
    finally:
        source.close()

    sent = []
    sync = UserSync(user.id, Path(user.dir), "nodeA", "peerB", lambda kind, payload: sent.append((kind, payload)), origin_only=True)
    pushes = []
    monkeypatch.setattr(relay_notifs, "_deliver_web_push", lambda row, cfg, prefs, *, quiet=False: pushes.append(row.get("id")) or {"status": "sent", "target": "web"})
    try:
        sync._materialize_hooks([{"datoms": [d for env in envelopes for d in env.get("datoms", [])]}])
    finally:
        sync.close()
    assert "ntf_hook" in pushes
    assert relay_notifs.get_notification("ntf_hook") is not None


def test_user_sync_replicates_notification_to_peer_store_with_single_push(tmp_path, monkeypatch):
    import agents_relay.notifications as relay_notifs
    from klanker.notifsync import write_notif_datoms
    from klanker.usersync import UserSync

    owner = Host.from_env().ensure_owner_user()
    ws = Host.from_env().create("shared-alpha")
    assert write_notif_datoms(_record("ntf_repl", workspace=ws.id)) is True

    class Link:
        def __init__(self):
            from klanker.msgsync import local_node_id

            node = local_node_id()
            self.a2b, self.b2a = [], []
            self.a = UserSync(owner.id, Path(owner.dir), node, "nodeB", lambda k, p: self.a2b.append((k, p)), origin_only=True)
            self.b = UserSync(owner.id, tmp_path / "user-b", "nodeB", node, lambda k, p: self.b2a.append((k, p)), origin_only=True)

        def pump(self):
            rounds = 0
            while self.a2b or self.b2a:
                rounds += 1
                assert rounds < 10
                a2b, self.a2b = self.a2b, []
                b2a, self.b2a = self.b2a, []
                for kind, payload in a2b:
                    if kind == "user:op": self.b.on_op(payload)
                    elif kind == "user:ack": self.b.on_ack(payload)
                for kind, payload in b2a:
                    if kind == "user:op": self.a.on_op(payload)
                    elif kind == "user:ack": self.a.on_ack(payload)

        def close(self):
            self.a.close(); self.b.close()

    pushes = []
    monkeypatch.setattr(
        relay_notifs,
        "_deliver_web_push",
        lambda row, cfg, prefs, *, quiet=False: pushes.append(row.get("id")) or {"status": "sent", "target": "web"},
    )
    link = Link()
    try:
        link.a.drain()
        link.pump()
        link.pump()

        attrs = _notif_attrs(tmp_path / "user-b" / "store.db", "ntf_repl")
        assert attrs["notif:scope"] == "user"
        assert attrs["notif:title"] == "morning briefing"
        assert pushes.count("ntf_repl") == 1
        # Plane isolation remains hard even when the notification names the workspace.
        assert _notif_attrs(Path(ws.store_db), "ntf_repl") == {}

        # A read mutation on the peer is a new user-plane op and converges back
        # onto the producing host's replica through the same user:op lane.
        from agents_store.ingest import ingest
        from klanker.msgsync import _fresh_ord, actor, next_seq
        from klanker.store_domains import ensure_domains

        peer_db = tmp_path / "user-b" / "store.db"
        conn = connect(peer_db, check_same_thread=False)
        try:
            ensure_domains(conn)
            origin = actor("notif", "nodeB", "ntf_repl")
            res = ingest(
                conn,
                origin,
                next_seq(conn, origin),
                _fresh_ord(conn, "nodeB"),
                [
                    ("notif:ntf_repl", "notif:read", "true", True),
                    ("notif:ntf_repl", "notif:read_at", "2026-01-01T00:03:00Z", True),
                ],
            )
            assert not res.refused
        finally:
            conn.close()

        link.b.drain()
        link.pump()
        link.pump()
        roundtrip = _notif_attrs(Path(owner.store_db), "ntf_repl")
        assert roundtrip["notif:read"] == "true"
        assert roundtrip["notif:read_at"] == "2026-01-01T00:03:00Z"
    finally:
        link.close()


def test_relay_scope_bridge_reclassifies_omitted_solo_workspace_alerts(tmp_path, monkeypatch):
    import agents_relay.notifications as relay_notifs
    from agents_relay.config import RelayConfig
    from klanker.notifsync import install_relay_scope_bridge, write_notif_datoms

    host = Host.from_env()
    ws = host.create("solo-bridge")
    user = host.ensure_owner_user()
    monkeypatch.setattr("klanker.notifsync._discover_relay_url", lambda: "")
    old_hook = relay_notifs.on_notification_change_fn
    old_emit = relay_notifs.emit_notification
    relay_notifs.on_notification_change_fn = write_notif_datoms
    try:
        assert install_relay_scope_bridge() is True
        rec = relay_notifs.emit_notification(
            RelayConfig.from_env(),
            type="approval",
            title="approval needed",
            body="owner decision",
            workspace=ws.id,
            emit_external=False,
        )
        assert rec["scope"] == "user"
        assert _notif_attrs(Path(user.store_db), rec["id"])["notif:scope"] == "user"
        assert _notif_attrs(Path(ws.store_db), rec["id"]) == {}

    finally:
        relay_notifs.on_notification_change_fn = old_hook
        relay_notifs.emit_notification = old_emit


def test_emit_wrapper_preserves_explicit_workspace_scope_after_bridge(tmp_path, monkeypatch):
    from klanker.notifsync import emit_klanker_notification, install_relay_scope_bridge, write_notif_datoms
    import agents_relay.notifications as relay_notifs

    host = Host.from_env()
    ws = host.create("explicit-workspace-scope")
    user = host.ensure_owner_user()
    monkeypatch.setattr("klanker.notifsync._discover_relay_url", lambda: "")
    old_hook = relay_notifs.on_notification_change_fn
    old_emit = relay_notifs.emit_notification
    relay_notifs.on_notification_change_fn = write_notif_datoms
    try:
        assert install_relay_scope_bridge() is True
        rec = emit_klanker_notification(
            type="system",
            title="explicit workspace row",
            workspace=ws.id,
            scope="workspace",
            emit_external=False,
        )
        assert rec["scope"] == "workspace"
        assert _notif_attrs(Path(ws.store_db), rec["id"])["notif:scope"] == "workspace"
        assert _notif_attrs(Path(user.store_db), rec["id"]) == {}

    finally:
        relay_notifs.on_notification_change_fn = old_hook
        relay_notifs.emit_notification = old_emit


def test_user_scope_notification_is_not_guest_visible_even_when_workspace_targeted(tmp_path, monkeypatch):
    import agents_relay.notifications as relay_notifs
    from klanker.notifsync import emit_klanker_notification

    ws = Host.from_env().create("guest-visible-check")
    monkeypatch.setattr("klanker.notifsync._discover_relay_url", lambda: "")
    record = emit_klanker_notification(
        type="routine",
        title="private personal alert",
        body="owner only",
        workspace=ws.id,
        scope="user",
        emit_external=False,
    )
    assert record["scope"] == "user"
    assert record["workspace"] == ws.id
    guest_view = relay_notifs.list_notifications(allowed_workspaces={ws.id}, include_dismissed=True)
    assert record["id"] not in {row.get("id") for row in guest_view.get("items", [])}


def test_notification_create_route_refuses_ws_member_user_plane_writes(tmp_path):
    from klanker import mgmt

    class Handler:
        relay_secret = "secret"
        config = None

        class _Headers:
            def get(self, name, default=""):
                return "secret" if name == "X-Relay-Secret" else default

        headers = _Headers()

        def __init__(self):
            self.errors = []
            self.rows = []

        def _auth_ctx(self):
            return {"kind": "device", "role": "ws_member", "allowlist": {"alpha"}}

        def _read_json(self):
            return {"title": "injected", "type": "system", "scope": "user"}

        def send_error(self, status, message=""):
            self.errors.append((status, message))

        def _write_json(self, row, status=200):
            self.rows.append((status, row))

    h = Handler()
    mgmt._notification_create_route(h, "/v1/notifications", {})
    assert h.errors and h.errors[0][0] == 403
    assert h.rows == []


def test_user_schedule_manifest_file_roundtrips_through_user_plane(monkeypatch, tmp_path):
    """Personal routine manifests use the user ufile lane, never workspace files."""
    from klanker.ufilesync import project_user_ufiles, render_user_ufiles
    from agents_store.db import connect

    host = Host.from_env()
    user = host.ensure_owner_user()
    src = Path(user.dir) / "schedules"
    src.mkdir(parents=True, exist_ok=True)
    (src / "morning.json").write_text(json.dumps({"name": "morning", "scope": "user"}), encoding="utf-8")
    (src / "tick-state.json").write_text("{}", encoding="utf-8")
    (src / "nested.json").mkdir()
    (src / "nested.json" / "ignored.json").write_text("{}", encoding="utf-8")
    conn = connect(user.store_db)
    try:
        stats = project_user_ufiles(conn, Path(user.dir))
        assert stats.get("files", 0) > 0
        entities = [r[0] for r in conn.execute("select e from v_current where e like 'ufile:%'").fetchall()]
        assert any("schedules" in e and "morning.json" in e for e in entities)
        assert not any("tick-state" in e or "nested.json" in e for e in entities)
    finally:
        conn.close()

def test_unproven_workspace_sharing_state_defaults_user(tmp_path, monkeypatch):
    from klanker import notifsync

    host = Host.from_env()
    ws = host.create("unproven-sharing")
    user = host.ensure_owner_user()

    class BrokenWorkspace:
        def is_shared(self):
            raise RuntimeError("share state unavailable")

    monkeypatch.setattr(notifsync, "_workspace", lambda _ref: BrokenWorkspace())
    assert notifsync.write_notif_datoms(_record("ntf_unproven", workspace=ws.id, scope="")) is True
    assert _notif_attrs(Path(user.store_db), "ntf_unproven")["notif:scope"] == "user"
    assert _notif_attrs(Path(ws.store_db), "ntf_unproven") == {}


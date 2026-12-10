"""Cross-host notification preference sync and secret-boundary coverage."""

from __future__ import annotations

import json
import time
from pathlib import Path

import pytest
from agents_workspace import Host, write_secret


def _shared_workspace(host: Host, ws_id: str = "alpha"):
    return host.create(
        ws_id,
        sync_policy="synced",
        sync_hosts=["dev-a", "dev-b"],
    )


def _owner_user(host: Host):
    return host.ensure_owner_user()


def _user_db(host: Host) -> Path:
    return Path(_owner_user(host).store_db)


def _connect(path: Path):
    from agents_store.db import connect

    try:
        return connect(path, check_same_thread=False)
    except TypeError:
        return connect(path)


def _pref_attrs(store_db: Path) -> dict[str, str]:
    conn = _connect(store_db)
    try:
        return dict(
            conn.execute(
                "SELECT a, v FROM v_current WHERE e = 'notif_pref:user_prefs'"
            )
        )
    finally:
        conn.close()


def _tx_count(store_db: Path) -> int:
    conn = _connect(store_db)
    try:
        return int(conn.execute("SELECT COUNT(*) FROM tx").fetchone()[0])
    finally:
        conn.close()


def _replicate_store(src_db: Path, dst_db: Path) -> int:
    from agents_store.ingest import ingest, ops_since
    from klanker.store_domains import ensure_domains

    src = _connect(src_db)
    dst = _connect(dst_db)
    count = 0
    try:
        ensure_domains(dst)
        for env in ops_since(src, 0):
            datoms = [
                (d["e"], d["a"], d["v"], bool(d["added"]))
                for d in env.get("datoms") or []
            ]
            ingest(
                dst,
                env["origin_actor"],
                int(env["origin_seq"]),
                str(env["hlc"]),
                datoms,
            )
            count += len(datoms)
    finally:
        src.close()
        dst.close()
    return count


def _default_prefs(**overrides):
    from agents_relay.notifications import default_prefs

    prefs = default_prefs()
    for key, value in overrides.items():
        prefs[key] = value
    return prefs


def _write_prefs(host: Host, prefs: dict) -> None:
    from agents_relay.notifications import prefs_path

    path = prefs_path(host.dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(prefs, sort_keys=True), encoding="utf-8")


def _read_prefs(host: Host) -> dict:
    from agents_relay.notifications import prefs_path

    return json.loads(prefs_path(host.dir).read_text(encoding="utf-8"))


def _portable(updated_at: float, *, start: str, end: str = "06:30") -> dict:
    from agents_relay.notifications import default_prefs, extract_portable_prefs

    prefs = default_prefs()
    prefs["updated_at"] = updated_at
    prefs["quiet_hours"].update(
        {"enabled": True, "start": start, "end": end, "timezone": "Europe/Berlin"}
    )
    prefs["types"]["routine"]["telegram"] = False
    return extract_portable_prefs(prefs)


def _ingest_pref_json(
    store_db: Path,
    *,
    categories_json: str,
    quiet_hours_json: str,
    updated_at: float,
    seq: int,
    hlc: str = "",
) -> None:
    from agents_store.ingest import ingest
    from klanker.store_domains import ensure_domains

    conn = _connect(store_db)
    try:
        ensure_domains(conn)
        ingest(
            conn,
            "notif@nodeEvil:prefs:user_prefs",
            seq,
            hlc or f"000000000000{seq}.00000.nodeEvil",
            [
                ("notif_pref:user_prefs", "notif_pref:key", "user_prefs", True),
                ("notif_pref:user_prefs", "notif_pref:categories_json", categories_json, True),
                ("notif_pref:user_prefs", "notif_pref:quiet_hours_json", quiet_hours_json, True),
                ("notif_pref:user_prefs", "notif_pref:updated_at", str(updated_at), True),
                ("notif_pref:user_prefs", "notif_pref:origin_host", "evil-host", True),
            ],
        )
    finally:
        conn.close()


def _ingest_portable(store_db: Path, portable: dict, *, seq: int, hlc: str = "") -> None:
    _ingest_pref_json(
        store_db,
        categories_json=json.dumps(portable["categories"], sort_keys=True),
        quiet_hours_json=json.dumps(portable["quiet_hours"], sort_keys=True),
        updated_at=float(portable["updated_at"]),
        seq=seq,
        hlc=hlc,
    )


def _future_hlc() -> str:
    return f"{int(time.time() * 1000) + 30000:013d}.00000.nodeEvil"


def test_notif_pref_domains_registered(tmp_path):
    from klanker.store_domains import NOTIF_PREF_ATTRS, ensure_domains

    expected = {
        "notif_pref:key",
        "notif_pref:categories_json",
        "notif_pref:quiet_hours_json",
        "notif_pref:updated_at",
        "notif_pref:origin_host",
    }
    assert set(NOTIF_PREF_ATTRS) == expected
    assert all(card == "one" for _vt, card in NOTIF_PREF_ATTRS.values())

    conn = _connect(tmp_path / "store.db")
    try:
        ensure_domains(conn)
        attrs = {row[0] for row in conn.execute("SELECT name FROM attr")}
    finally:
        conn.close()
    assert expected <= attrs


def test_save_hook_projects_only_portable_prefs_to_shared_workspaces(tmp_path, monkeypatch):
    from agents_relay.notifications import save_prefs, set_prefs_saved_hook
    from klanker.notifsync import project_current_host_notif_prefs

    host_dir = tmp_path / "host-a"
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host_dir))
    host = Host.from_env()
    alpha = _shared_workspace(host, "alpha")
    local = host.create("local-only")

    write_secret("TELEGRAM_BOT_TOKEN", "TG-SECRET-99887766", host=host)
    write_secret("DISCORD_BOT_TOKEN", "DC-SECRET-99887766", host=host)
    write_secret("VAPID_PRIVATE_KEY", "VAPID-SECRET-99887766", host=host)

    set_prefs_saved_hook(project_current_host_notif_prefs)
    try:
        save_prefs(
            {
                "channels": {"telegram": False, "desktop": False},
                "targets": {
                    "telegram": "telegram:dm:99887766",
                    "discord": "discord:guild:channel:99887766",
                },
            }
        )
        assert _pref_attrs(alpha.store_db) == {}

        save_prefs(
            {
                "quiet_hours": {
                    "enabled": True,
                    "start": "22:30",
                    "end": "06:45",
                    "timezone": "Europe/Berlin",
                    "allow_urgent": False,
                },
                "categories": {
                    "routine": {"telegram": False, "web_push": False},
                },
                "channels": {"telegram": False},
                "telegram_bot_token": "TG-SECRET-99887766",
                "webhook_url": "https://hooks.example.invalid/99887766",
                "vapid_private_key": "VAPID-SECRET-99887766",
            }
        )
    finally:
        set_prefs_saved_hook(None)

    rows = _pref_attrs(_user_db(host))
    assert set(rows) == {
        "notif_pref:key",
        "notif_pref:categories_json",
        "notif_pref:quiet_hours_json",
        "notif_pref:updated_at",
        "notif_pref:origin_host",
    }
    assert rows["notif_pref:key"] == "user_prefs"
    categories = json.loads(rows["notif_pref:categories_json"])
    quiet = json.loads(rows["notif_pref:quiet_hours_json"])
    assert categories["routine"]["telegram"] is False
    assert categories["routine"]["web_push"] is False
    assert quiet == {
        "enabled": True,
        "start": "22:30",
        "end": "06:45",
        "timezone": "Europe/Berlin",
        "allow_urgent": False,
    }

    wire_text = "\n".join(rows.values())
    for forbidden in (
        "TG-SECRET-99887766",
        "DC-SECRET-99887766",
        "VAPID-SECRET-99887766",
        "telegram:dm:99887766",
        "discord:guild:channel:99887766",
        "https://hooks.example.invalid/99887766",
    ):
        assert forbidden not in wire_text
    assert _pref_attrs(local.store_db) == {}


def test_replicated_prefs_apply_cross_host_without_channel_targets_or_vault(tmp_path, monkeypatch):
    from agents_relay.notifications import save_prefs, set_prefs_saved_hook
    from klanker.notifsync import apply_replicated_notif_prefs, project_current_host_notif_prefs

    host_a = Host(dir=tmp_path / "host-a")
    host_b = Host(dir=tmp_path / "host-b")
    ws_a = _shared_workspace(host_a, "alpha")
    ws_b = _shared_workspace(host_b, "alpha")

    monkeypatch.setenv("AGENTS_HOST_DIR", str(host_a.dir))
    set_prefs_saved_hook(project_current_host_notif_prefs)
    try:
        saved = save_prefs(
            {
                "quiet_hours": {
                    "enabled": True,
                    "start": "21:15",
                    "end": "05:45",
                    "timezone": "Europe/Berlin",
                    "allow_urgent": False,
                },
                "categories": {
                    "routine": {"telegram": False, "web_push": False},
                    "failure": {"desktop": True},
                },
            }
        )
    finally:
        set_prefs_saved_hook(None)

    assert _pref_attrs(_user_db(host_a))
    assert not _pref_attrs(ws_a.store_db)
    assert _replicate_store(_user_db(host_a), _user_db(host_b)) > 0

    local_channels = {
        "in_app": True,
        "web_push": False,
        "desktop": False,
        "telegram": False,
        "discord": True,
    }
    local_targets = {"telegram": "telegram:dm:111111", "discord": "discord:dm:222222"}
    local_prefs = _default_prefs()
    local_prefs["channels"] = dict(local_channels)
    local_prefs["targets"] = dict(local_targets)
    local_prefs["updated_at"] = 0.0
    _write_prefs(host_b, local_prefs)
    write_secret("TELEGRAM_BOT_TOKEN", "B-TG-SECRET", host=host_b)
    write_secret("DISCORD_BOT_TOKEN", "B-DC-SECRET", host=host_b)
    vault_path = host_b.dir / "secrets" / "host.json"
    vault_before = vault_path.read_text(encoding="utf-8")

    hook_calls: list[dict] = []
    set_prefs_saved_hook(lambda portable: hook_calls.append(portable))
    try:
        assert apply_replicated_notif_prefs(ws_b, host=host_b) is True
    finally:
        set_prefs_saved_hook(None)

    merged = _read_prefs(host_b)
    assert merged["updated_at"] == pytest.approx(float(saved["updated_at"]))
    assert merged["quiet_hours"]["enabled"] is True
    assert merged["quiet_hours"]["start"] == "21:15"
    assert merged["quiet_hours"]["end"] == "05:45"
    assert merged["quiet_hours"]["allow_urgent"] is False
    assert merged["types"]["routine"]["telegram"] is False
    assert merged["types"]["routine"]["web_push"] is False
    assert merged["channels"] == local_channels
    assert merged["targets"] == local_targets
    assert hook_calls == []
    assert vault_path.read_text(encoding="utf-8") == vault_before

    store_text = "\n".join(_pref_attrs(_user_db(host_b)).values())
    assert "B-TG-SECRET" not in store_text
    assert "B-DC-SECRET" not in store_text
    assert "telegram:dm:111111" not in store_text
    assert "discord:dm:222222" not in store_text


def test_lww_stale_newer_and_no_echo_loop(tmp_path):
    from agents_relay.notifications import default_prefs, set_prefs_saved_hook
    from klanker.notifsync import apply_replicated_notif_prefs, project_notif_prefs

    host = Host(dir=tmp_path / "host")
    ws = _shared_workspace(host, "alpha")

    local = default_prefs()
    local["updated_at"] = 200.0
    local["quiet_hours"].update({"enabled": True, "start": "20:00", "end": "05:00"})
    local["types"]["alert"]["web_push"] = False
    _write_prefs(host, local)

    assert project_notif_prefs(ws, _portable(100.0, start="23:00"), origin_host="host-a")
    hook_calls: list[dict] = []
    set_prefs_saved_hook(lambda portable: hook_calls.append(portable))
    try:
        assert apply_replicated_notif_prefs(ws, host=host) is False
        after_stale = _read_prefs(host)
        assert after_stale["updated_at"] == 200.0
        assert after_stale["quiet_hours"]["start"] == "20:00"
        assert after_stale["types"]["alert"]["web_push"] is False
        assert hook_calls == []
        assert float(_pref_attrs(_user_db(host))["notif_pref:updated_at"]) == 200.0

        assert project_notif_prefs(ws, _portable(300.0, start="22:00"), origin_host="host-a")
        assert apply_replicated_notif_prefs(ws, host=host) is True
        newer = _read_prefs(host)
        assert newer["updated_at"] == 300.0
        assert newer["quiet_hours"]["start"] == "22:00"
        assert hook_calls == []

        tx_count = _tx_count(_user_db(host))
        assert apply_replicated_notif_prefs(ws, host=host) is False
        assert _tx_count(_user_db(host)) == tx_count
        assert hook_calls == []
    finally:
        set_prefs_saved_hook(None)


def test_semantic_lww_survives_hlc_conflict_order(tmp_path):
    from agents_relay.notifications import default_prefs, set_prefs_saved_hook
    from klanker.notifsync import apply_replicated_notif_prefs, project_notif_prefs

    host_newer = Host(dir=tmp_path / "host-newer")
    ws_newer = _shared_workspace(host_newer, "alpha")
    local = default_prefs()
    local["updated_at"] = 200.0
    local["quiet_hours"].update({"enabled": True, "start": "20:00", "end": "05:00"})
    _write_prefs(host_newer, local)
    assert project_notif_prefs(ws_newer, _portable(200.0, start="20:00"), origin_host="host-b")
    _ingest_portable(_user_db(host_newer), _portable(300.0, start="22:00"), seq=1)
    assert float(_pref_attrs(_user_db(host_newer))["notif_pref:updated_at"]) == 200.0

    hook_calls: list[dict] = []
    set_prefs_saved_hook(lambda portable: hook_calls.append(portable))
    try:
        assert apply_replicated_notif_prefs(ws_newer, host=host_newer) is True
        assert _read_prefs(host_newer)["updated_at"] == 300.0
        assert _read_prefs(host_newer)["quiet_hours"]["start"] == "22:00"
        assert float(_pref_attrs(_user_db(host_newer))["notif_pref:updated_at"]) == 300.0
        assert hook_calls == []
    finally:
        set_prefs_saved_hook(None)

    host_stale = Host(dir=tmp_path / "host-stale")
    ws_stale = _shared_workspace(host_stale, "alpha")
    local = default_prefs()
    local["updated_at"] = 200.0
    local["quiet_hours"].update({"enabled": True, "start": "20:00", "end": "05:00"})
    _write_prefs(host_stale, local)
    assert project_notif_prefs(ws_stale, _portable(200.0, start="20:00"), origin_host="host-b")
    _ingest_portable(
        _user_db(host_stale),
        _portable(100.0, start="23:00"),
        seq=1,
        hlc=_future_hlc(),
    )
    assert float(_pref_attrs(_user_db(host_stale))["notif_pref:updated_at"]) == 100.0

    set_prefs_saved_hook(lambda portable: hook_calls.append(portable))
    try:
        assert apply_replicated_notif_prefs(ws_stale, host=host_stale) is False
        assert _read_prefs(host_stale)["updated_at"] == 200.0
        assert _read_prefs(host_stale)["quiet_hours"]["start"] == "20:00"
        assert float(_pref_attrs(_user_db(host_stale))["notif_pref:updated_at"]) == 200.0
        assert hook_calls == []
    finally:
        set_prefs_saved_hook(None)


def test_malicious_or_corrupted_pref_datoms_never_cross_secret_boundary(tmp_path):
    from agents_relay.notifications import default_prefs, prefs_path
    from klanker.notifsync import apply_replicated_notif_prefs

    host = Host(dir=tmp_path / "host")
    ws = _shared_workspace(host, "alpha")
    local = default_prefs()
    local["channels"].update({"telegram": False, "desktop": False})
    local["targets"]["telegram"] = "telegram:dm:local-only"
    _write_prefs(host, local)
    write_secret("TELEGRAM_BOT_TOKEN", "LOCAL-TG-SECRET", host=host)
    vault_path = host.dir / "secrets" / "host.json"
    vault_before = vault_path.read_text(encoding="utf-8")

    malicious_categories = json.dumps(
        {
            "routine": {"telegram": False},
            "channels": {"telegram": True, "desktop": True},
            "telegram_bot_token": "EVIL-TG-SECRET",
        }
    )
    malicious_quiet = json.dumps(
        {
            "enabled": True,
            "start": "19:00",
            "end": "04:00",
            "channels": {"telegram": True},
            "telegram_bot_token": "EVIL-TG-SECRET",
        }
    )
    _ingest_pref_json(
        _user_db(host),
        categories_json=malicious_categories,
        quiet_hours_json=malicious_quiet,
        updated_at=400.0,
        seq=1,
    )
    assert apply_replicated_notif_prefs(ws, host=host) is True

    merged_path = prefs_path(host.dir)
    merged_text = merged_path.read_text(encoding="utf-8")
    merged = json.loads(merged_text)
    assert "EVIL-TG-SECRET" not in merged_text
    assert merged["channels"]["telegram"] is False
    assert merged["channels"]["desktop"] is False
    assert merged["targets"]["telegram"] == "telegram:dm:local-only"
    assert "channels" not in merged["quiet_hours"]
    assert "telegram_bot_token" not in merged["quiet_hours"]
    assert merged["quiet_hours"]["start"] == "19:00"
    assert vault_path.read_text(encoding="utf-8") == vault_before

    before_corrupt = merged_path.read_bytes()
    _ingest_pref_json(
        _user_db(host),
        categories_json='{"routine":{"telegram":false},"telegram_bot_token":"EVIL-TG-SECRET"',
        quiet_hours_json='{"enabled":true,"telegram_bot_token":"EVIL-TG-SECRET"',
        updated_at=500.0,
        seq=2,
    )
    assert apply_replicated_notif_prefs(ws, host=host) is False
    assert merged_path.read_bytes() == before_corrupt
    assert vault_path.read_text(encoding="utf-8") == vault_before


def test_wssync_notif_pref_batch_never_applies_user_plane_state(tmp_path, monkeypatch):
    import klanker.wssync as wssync
    from klanker.wssync import WsSync

    sync = WsSync(
        "alpha",
        tmp_path / "ws",
        "nodeA",
        "hub",
        lambda _kind, _payload: None,
        origin_only=True,
    )
    applied: list[Path] = []
    events: list[tuple[str, dict]] = []

    def fake_apply(ws):
        applied.append(Path(ws))
        return True

    def fake_receive(_envelopes, _ingest, _seen):
        return {"applied": 1, "refused": 0, "errors": 0}

    monkeypatch.setattr("klanker.notifsync.apply_replicated_notif_prefs", fake_apply)
    monkeypatch.setattr(wssync, "receive", fake_receive)
    monkeypatch.setattr(
        wssync,
        "_emit_local_event",
        lambda kind, payload=None, *, workspace="": events.append((kind, payload or {})),
    )
    payload = {
        "envelopes": [{
            "datoms": [{
                "e": "notif_pref:user_prefs",
                "a": "notif_pref:updated_at",
                "v": "300.0",
                "added": True,
            }]
        }]
    }
    try:
        sync.on_op(payload)
    finally:
        sync.close()
    assert applied == []
    assert not any(kind == "notif.changed" and payload.get("prefs") for kind, payload in events)
    assert any(kind == "store.changed" for kind, _payload in events)


def test_millisecond_future_updated_at_is_ignored_and_local_projection_recovers(tmp_path):
    from agents_relay.notifications import default_prefs
    from klanker.notifsync import apply_replicated_notif_prefs, project_notif_prefs

    host = Host(dir=tmp_path / "host")
    ws = _shared_workspace(host, "alpha")
    local = default_prefs()
    local["updated_at"] = 0.0
    local["quiet_hours"].update({"enabled": False, "start": "23:00", "end": "07:00"})
    _write_prefs(host, local)
    before = _read_prefs(host)

    _ingest_portable(_user_db(host), _portable(1796855000000.0, start="18:00"), seq=1)
    assert apply_replicated_notif_prefs(ws, host=host) is False
    assert _read_prefs(host)["updated_at"] == before["updated_at"]
    assert _read_prefs(host)["quiet_hours"]["start"] == before["quiet_hours"]["start"]

    now = time.time()
    assert project_notif_prefs(ws, _portable(now, start="22:10"), origin_host="host-a") is True
    rows = _pref_attrs(_user_db(host))
    assert float(rows["notif_pref:updated_at"]) == pytest.approx(now)
    assert json.loads(rows["notif_pref:quiet_hours_json"])["start"] == "22:10"


def test_applied_replicated_prefs_stay_in_user_store_without_workspace_fanout(tmp_path):
    from agents_relay.notifications import default_prefs
    from klanker.notifsync import apply_replicated_notif_prefs

    host = Host(dir=tmp_path / "host")
    ws1 = _shared_workspace(host, "alpha")
    ws2 = _shared_workspace(host, "beta")
    local = default_prefs()
    local["updated_at"] = 0.0
    _write_prefs(host, local)

    remote_ts = time.time()
    _ingest_portable(_user_db(host), _portable(remote_ts, start="21:40"), seq=1)
    assert apply_replicated_notif_prefs(ws1, host=host) is True

    rows = _pref_attrs(_user_db(host))
    assert float(rows["notif_pref:updated_at"]) == pytest.approx(remote_ts)
    assert json.loads(rows["notif_pref:quiet_hours_json"])["start"] == "21:40"
    assert rows["notif_pref:origin_host"] == "evil-host"
    assert _pref_attrs(ws1.store_db) == {}
    assert _pref_attrs(ws2.store_db) == {}

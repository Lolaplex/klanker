"""Unified notification projection and emitter coverage (klanker#203/#221)."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from agents_workspace import Workspace


def test_notif_domains_registered_and_actor_kind(tmp_path):
    from agents_store.db import connect
    from klanker.msgsync import LOCAL_ACTOR_KINDS, local_origin_prefixes
    from klanker.store_domains import NOTIF_ATTRS, ensure_domains

    expected = {
        "notif:id", "notif:type", "notif:severity", "notif:title",
        "notif:body", "notif:url", "notif:workspace", "notif:scope", "notif:persona",
        "notif:session", "notif:source", "notif:ref_id", "notif:dedupe_key",
        "notif:ts", "notif:created_at", "notif:read", "notif:read_at",
        "notif:dismissed", "notif:dismissed_at", "notif:resolved_at",
        "notif:origin_host",
    }
    assert set(NOTIF_ATTRS) == expected
    assert all(card == "one" for _vt, card in NOTIF_ATTRS.values())
    assert NOTIF_ATTRS["notif:read"] == ("bool", "one")
    assert NOTIF_ATTRS["notif:dismissed"] == ("bool", "one")
    assert "notif" in LOCAL_ACTOR_KINDS
    assert "notif@nodeA:" in local_origin_prefixes("nodeA")

    conn = connect(tmp_path / "store.db")
    try:
        ensure_domains(conn)
        attrs = {row[0] for row in conn.execute("SELECT name FROM attr")}
    finally:
        conn.close()
    assert expected <= attrs


def test_write_and_materialize_roundtrip_redacts_and_converges(tmp_path):
    from agents_store.db import connect
    from agents_store.ingest import ops_since
    from agents_workspace import Host
    from agents_relay.notifications import get_notification
    from klanker.notifsync import materialize_from_envelopes, write_notif_datoms

    ws = Host.from_env().create("alpha")
    record = {
        "id": "ntf_roundtrip",
        "ts": 100.0,
        "created_at": "2026-01-01T00:00:00Z",
        "type": "routine",
        "severity": "normal",
        "title": f"title in {ws.dir}",
        "body": f"body in {Path.home()}",
        "url": "/?workspace=alpha",
        "workspace": "alpha",
        "scope": "workspace",
        "persona": "default",
        "session": "ses_alpha",
        "source": "routine:alpha",
        "ref_id": "alpha",
        "dedupe_key": "routine:alpha",
        "read": False,
        "read_at": None,
        "dismissed": False,
        "dismissed_at": None,
        "resolved_at": None,
        "origin_host": "host-a",
    }
    assert write_notif_datoms(record) is True
    assert write_notif_datoms(dict(record, workspace="")) is False

    conn = connect(ws.store_db, check_same_thread=False)
    try:
        rows = dict(conn.execute(
            "SELECT a, v FROM v_current WHERE e = 'notif:ntf_roundtrip'"
        ))
        assert rows["notif:title"] == "title in ~"
        assert rows["notif:body"] == "body in ~"
        assert str(ws.dir) not in rows["notif:title"]
        assert rows["notif:read"] == "false"
        tx_count = conn.execute("SELECT COUNT(*) FROM tx").fetchone()[0]

        # A byte-identical projection is a no-op: sync must not amplify hooks.
        assert write_notif_datoms(record) is True
        assert conn.execute("SELECT COUNT(*) FROM tx").fetchone()[0] == tx_count

        updated = dict(
            record,
            read=True,
            read_at="2026-01-01T00:02:00Z",
            dismissed=True,
            dismissed_at="2026-01-01T00:03:00Z",
        )
        assert write_notif_datoms(updated) is True
        assert conn.execute("SELECT COUNT(*) FROM tx").fetchone()[0] == tx_count + 1
        before_materialize = conn.execute("SELECT COUNT(*) FROM tx").fetchone()[0]

        envelopes = ops_since(conn, 0)
        assert any(str(env.get("origin_actor") or "").startswith("notif@") for env in envelopes)
        assert materialize_from_envelopes("alpha", conn, envelopes) == 1
        # upsert_from_sync must not call the projection hook or mint fresh datoms.
        assert conn.execute("SELECT COUNT(*) FROM tx").fetchone()[0] == before_materialize
    finally:
        conn.close()

    stored = get_notification("ntf_roundtrip")
    assert stored is not None
    assert stored["type"] == "routine"
    assert stored["workspace"] == "alpha"
    assert stored["title"] == "title in ~"
    assert stored["read"] is True
    assert stored["read_at"] == "2026-01-01T00:02:00Z"
    assert stored["dismissed"] is True
    assert stored["dismissed_at"] == "2026-01-01T00:03:00Z"


def test_materialize_malformed_entity_does_not_stall_batch(tmp_path, monkeypatch):
    from agents_store.db import connect
    import agents_relay.notifications as notifs
    from klanker.notifsync import materialize_from_envelopes
    from klanker.store_domains import ensure_domains

    conn = connect(tmp_path / "store.db")
    ensure_domains(conn)
    calls: list[str] = []

    def flaky(_cfg, record):
        ident = str(record.get("id") or "")
        if ident == "bad":
            raise RuntimeError("malformed")
        calls.append(ident)

    monkeypatch.setattr(notifs, "upsert_from_sync", flaky)
    envelopes = [{
        "datoms": [
            {"e": "notif:bad", "a": "notif:title", "v": "bad", "added": True},
            {"e": "notif:good", "a": "notif:title", "v": "good", "added": True},
        ]
    }]
    try:
        assert materialize_from_envelopes("alpha", conn, envelopes) == 1
    finally:
        conn.close()
    assert calls == ["good"]


def test_wssync_notif_batch_materializes_and_emits(tmp_path, monkeypatch):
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
    materialized: list[tuple[str, int]] = []
    events: list[str] = []

    def fake_materialize(ws_id, conn, envelopes):
        materialized.append((ws_id, len(envelopes)))
        return 1

    def fake_receive(_envelopes, _ingest, _seen):
        return {"applied": 1, "refused": 0, "errors": 0}

    monkeypatch.setattr("klanker.notifsync.materialize_from_envelopes", fake_materialize)
    monkeypatch.setattr(wssync, "receive", fake_receive)
    monkeypatch.setattr(wssync, "_emit_local_event", lambda kind, payload=None, *, workspace="": events.append(kind))
    payload = {
        "envelopes": [{
            "datoms": [{
                "e": "notif:ntf_1",
                "a": "notif:title",
                "v": "hello",
                "added": True,
            }]
        }]
    }
    try:
        sync.on_op(payload)
    finally:
        sync.close()
    assert materialized == [("alpha", 1)]
    assert "notif.changed" in events
    assert "store.changed" in events


def test_build_send_verb_canonical_notify_targets():
    from klanker.remind import build_send_verb

    local = build_send_verb("anonymous", "hello local", channel="local", workspace="alpha")
    assert local.startswith("python -m agents_relay notify")
    assert "--type reminder" in local
    assert "--title Reminder" in local
    assert "--body" in local
    assert "--workspace alpha" in local
    assert "--target" not in local
    assert "telegram:dm" not in local

    http = build_send_verb("42", "hello http", channel="http", workspace="alpha")
    assert "--target" not in http
    assert "telegram:dm:42" not in http

    explicit = build_send_verb(
        "42",
        "hello discord",
        channel="discord",
        chat_target="discord:777:123:456",
        workspace="alpha",
    )
    assert "--target discord:777:123:456" in explicit

    legacy = build_send_verb("12345", "hello telegram", channel="telegram", workspace="alpha")
    assert "--target telegram:dm:12345" in legacy


def _routine_job(tmp_path, name: str, channel: str = "local") -> dict:
    path = tmp_path / f"{name}.json"
    job = {
        "name": name,
        "kind": "routine",
        "prompt": "check",
        "user": "anonymous",
        "channel": channel,
        "session": f"routine:{name}",
        "cron": "* * * * *",
        "_file": str(path),
    }
    path.write_text(json.dumps({k: v for k, v in job.items() if k != "_file"}), encoding="utf-8")
    return job


def test_perform_routine_emits_routine_notification_for_local(tmp_path, monkeypatch):
    import klanker.routine as routine

    calls: list[dict] = []

    def fake_emit(**kwargs):
        calls.append(kwargs)
        return {"deliveries": {}}

    monkeypatch.setattr("klanker.notifsync.emit_klanker_notification", fake_emit)
    monkeypatch.setattr(routine, "minute_key", lambda _job: "2026-01-01T00:00")
    job = _routine_job(tmp_path, "local_pulse", channel="local")
    result = routine.perform_routine(job, force=True, turn=lambda _job: (0, "hello"))
    assert result["status"] == "local"
    assert len(calls) == 1
    row = calls[0]
    assert row["type"] == "routine"
    assert row["title"] == "Routine: local_pulse"
    assert row["body"] == "hello"
    assert row["workspace"] == Workspace.from_env().id
    assert row["session"] == "routine:local_pulse"
    assert row["source"] == "routine:local_pulse"
    assert row["ref_id"] == "local_pulse"
    assert row["target"] == ""


def test_perform_routine_emits_failure_notification(tmp_path, monkeypatch):
    import klanker.routine as routine

    calls: list[dict] = []
    monkeypatch.setattr(
        "klanker.notifsync.emit_klanker_notification",
        lambda **kwargs: calls.append(kwargs) or {"deliveries": {}},
    )
    monkeypatch.setattr(routine, "minute_key", lambda _job: "2026-01-01T00:01")
    job = _routine_job(tmp_path, "broken_pulse", channel="local")
    result = routine.perform_routine(job, force=True, turn=lambda _job: (2, "boom"))
    assert result["status"] == "failed"
    assert len(calls) == 1
    row = calls[0]
    assert row["type"] == "failure"
    assert row["title"] == "Routine failed: broken_pulse"
    assert row["body"] == "boom"
    assert row["workspace"] == Workspace.from_env().id
    assert row["source"] == "routine:broken_pulse"
    assert row["ref_id"] == "broken_pulse"
    assert row["dedupe_key"] == "routine-fail:broken_pulse:2026-01-01T00:01"


def test_start_ticker_registers_schedule_failure_handler(monkeypatch):
    import klanker.routine as routine
    from runner import schedule as sched

    registered: list[object] = []
    monkeypatch.setattr(routine, "_FAILURE_HANDLER_READY", False)
    monkeypatch.setattr(sched, "register_failure_handler", lambda handler: registered.append(handler))
    monkeypatch.setenv("KLANKER_TICK", "0")
    assert routine.start_ticker() is None
    assert registered == [routine._schedule_failure_notification]


def test_schedule_failure_handler_emits_and_skips_routine_duplicates(monkeypatch):
    import klanker.routine as routine

    calls: list[dict] = []
    monkeypatch.setattr(
        "klanker.notifsync.emit_klanker_notification",
        lambda **kwargs: calls.append(kwargs) or {},
    )
    schedule = {"name": "cronjob", "kind": "shell", "timezone": "UTC"}
    result = {"stderr_tail": "boom", "stdout_tail": "", "exit_code": 2}
    routine._schedule_failure_notification(schedule, result, SimpleNamespace(id="alpha"))
    assert len(calls) == 1
    row = calls[0]
    assert row["type"] == "failure"
    assert row["title"] == "Scheduled job failed: cronjob"
    assert row["body"] == "boom"
    assert row["workspace"] == "alpha"
    assert row["source"] == "schedule:cronjob"
    assert row["ref_id"] == "cronjob"
    assert row["dedupe_key"].startswith("schedule-fail:cronjob:")

    routine._schedule_failure_notification(
        {"name": "routinejob", "kind": "routine", "timezone": "UTC"},
        result,
        SimpleNamespace(id="alpha"),
    )
    assert len(calls) == 1


def test_bg_run_child_emits_bg_job_and_failure(tmp_path, monkeypatch):
    import klanker.bg as bg
    from agents_workspace import Host

    Host.from_env().create("alpha")
    calls: list[dict] = []
    monkeypatch.setattr(
        "klanker.notifsync.emit_klanker_notification",
        lambda **kwargs: calls.append(kwargs) or {},
    )

    for bid, rc in (("bg_ok", 0), ("bg_bad", 3)):
        meta = {
            "id": bid,
            "pid": 1,
            "status": "spawned",
            "task": "check the thing",
            "session": f"ses_{bid}",
            "workspace": "alpha",
        }
        bg._write_meta(meta)
        bg._log_path(bid).write_text("line1\nline2\n", encoding="utf-8")
        monkeypatch.setattr("klanker.nucleus.Nucleus.run_turn", lambda *args, **kwargs: rc)
        assert bg.run_child(bid, user="u", provider="") == rc

    assert [row["type"] for row in calls] == ["bg_job", "failure"]
    ok, bad = calls
    assert ok["title"] == "Background task finished: check the thing"
    assert ok["workspace"] == "alpha"
    assert ok["session"] == "ses_bg_ok"
    assert ok["source"] == "bg:bg_ok"
    assert ok["ref_id"] == "bg_ok"
    assert ok["persona"] == "default"
    assert ok["url"] == "/?workspace=alpha&persona=default&session=ses_bg_ok"
    assert "line2" in ok["body"]
    assert bad["title"] == "Background task failed: check the thing"
    assert bad["source"] == "bg:bg_bad"


def test_notify_module_manifest_shape():
    path = Path(__file__).resolve().parents[1] / "src" / "klanker" / "modules" / "mcp.notify.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    assert data["name"] == "mcp.notify"
    assert data["verb"] == "python -m agents_relay notify"
    assert data["as_tool"] is True
    assert data["mutates"] is True
    assert data["parameters"]["required"] == ["title"]
    props = data["parameters"]["properties"]
    assert props["dedupe_key"]["x-cli"] == "--dedupe-key"
    assert props["target"]["x-cli"] == "--target"

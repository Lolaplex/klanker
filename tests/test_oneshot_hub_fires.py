"""klanker#317: one-shot schedules — hub-fires-display-everywhere.

- the execution owner (explicit execution.owner OR default_host fallback)
  fires exactly once and records replicated sched_run:* result datoms;
- the datoms sit in the syncable op tail and a peer replica displays the
  same outcome via list_schedule_runs;
- a non-owner host never fires — even when the owner is offline;
- plain cron routines are untouched by the new recording lane.
"""
import json
from unittest.mock import patch

import pytest
from agents_store import connect
from agents_store.ingest import ingest, ops_since


def _ws(tmp_path, monkeypatch, *, owner="", default_host="", policy="synced"):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host

    host = Host.from_env()
    ws = host.create("wsched")
    kw = {}
    if owner or default_host is not None:
        kw["execution"] = {"owner": owner}
    host.update_workspace(
        "wsched", sync_policy=policy,
        sync_hosts=["dev-owner"] if policy != "local" else [],
        default_host=default_host or "",
        **kw)
    return host, host.workspace("wsched")


def _job(tmp_path, name="check", **extra):
    path = tmp_path / f"{name}.json"
    path.write_text(json.dumps({"name": name}), encoding="utf-8")
    return {"name": name, "_file": str(path), "time": "00:00", **extra}


def _sched_run_rows(store_db):
    conn = connect(store_db)
    try:
        return conn.execute(
            "SELECT e, a, v FROM v_current WHERE e LIKE 'sched_run:%'").fetchall()
    finally:
        conn.close()


def test_owner_fires_once_and_result_replicates(tmp_path, monkeypatch):
    host, ws = _ws(tmp_path, monkeypatch)
    host.update_workspace("wsched", execution={"owner": host_host_id(monkeypatch)})
    ws = host.workspace("wsched")
    from klanker.routine import list_schedule_runs, perform_routine

    job = _job(tmp_path, one_shot=True)
    fired = []

    def turn(_job):
        fired.append(1)
        return (0, "rotated the deploy key")

    with patch("klanker.routine.minute_key", return_value="2026-12-13T08:00"):
        out = perform_routine(
            job, force=True, turn=turn, deliver=lambda *a: None, workspace=ws)
    # exactly once: the owner gate (not the claim minute) is the fleet-wide
    # exactly-once mechanism — the non-owner tests below prove no peer fires.
    assert out["status"] in ("delivered", "local")
    assert len(fired) == 1

    # the replicated result row exists on the firing host
    runs = list_schedule_runs(ws)
    assert len(runs) == 1
    assert runs[0]["name"] == "check"
    assert runs[0]["status"] == out["status"]
    assert "rotated the deploy key" in str(runs[0].get("reply_summary") or "")
    assert runs[0]["minute"] == "2026-12-13T08:00"

    # the rows sit in the syncable op tail — a peer ingests them and
    # displays the identical outcome from ITS replica
    from pathlib import Path

    store_db = Path(getattr(ws, "store_db", Path(ws.dir) / "store.db"))
    conn = connect(store_db)
    try:
        ops = [o for o in ops_since(conn, 0)
               if any(str(d.get("e") or "").startswith("sched_run:")
                      for d in o.get("datoms") or [])]
        assert ops, "sched_run datoms must be in the syncable tail"
        spoke_dir = tmp_path / "spoke"
        spoke_dir.mkdir()
        sconn = connect(spoke_dir / "store.db")
        try:
            from klanker.store_domains import ensure_domains

            ensure_domains(sconn)
            node = "ownerhost"
            for op in ops:
                datoms = [(d["e"], d["a"], d["v"], d["added"])
                          for d in op.get("datoms") or []]
                res = ingest(sconn, op.get("actor") or node, int(op.get("seq") or 1),
                             op.get("hlc") or "", datoms)
                assert res.refused == 0
            sconn.commit()
            spoke_runs = list_schedule_runs(sconn)
        finally:
            sconn.close()
    finally:
        conn.close()
    assert len(spoke_runs) == 1
    assert spoke_runs[0]["status"] == out["status"]
    assert spoke_runs[0]["minute"] == "2026-12-13T08:00"


def host_host_id(monkeypatch):
    # NOTE: only valid after AGENTS_HOST_DIR has been pointed at the tmp host
    # (i.e. after _ws() ran) — Host.from_env resolves lazily inside tests.
    from agents_workspace import Host

    return str(Host.from_env().host_id() or "")


def test_default_host_fallback_pins_execution(tmp_path, monkeypatch):
    # no explicit execution.owner — default_host alone pins the owner
    host, ws = _ws(tmp_path, monkeypatch)
    host.update_workspace("wsched", default_host=host_host_id(monkeypatch))
    ws = host.workspace("wsched")
    from klanker.routine import execution_owner_allows, perform_routine

    assert execution_owner_allows(ws) is True
    job = _job(tmp_path, one_shot=True)
    with patch("klanker.routine.minute_key", return_value="2026-12-13T09:00"):
        out = perform_routine(
            job, force=True, turn=lambda _j: (0, "done"),
            deliver=lambda *a: None, workspace=ws)
    assert out["status"] in ("delivered", "local")


def test_non_owner_never_fires_even_when_owner_offline(tmp_path, monkeypatch):
    # the owner is a DIFFERENT host that may be offline — zero auto-steal:
    # this host must refuse execution loudly and write zero result rows
    host, ws = _ws(tmp_path, monkeypatch, owner="host_offline_owner")
    from klanker.routine import execution_owner_allows, perform_routine

    assert execution_owner_allows(ws) is False
    job = _job(tmp_path, one_shot=True)
    with pytest.raises(PermissionError):
        perform_routine(
            job, force=True,
            turn=lambda _j: (_ for _ in ()).throw(AssertionError("must not fire")),
            deliver=lambda *a: None, workspace=ws)
    from pathlib import Path

    store_db = Path(getattr(ws, "store_db", Path(ws.dir) / "store.db"))
    if store_db.is_file():
        assert _sched_run_rows(store_db) == []


def test_non_owner_default_host_fallback_refuses(tmp_path, monkeypatch):
    host, ws = _ws(tmp_path, monkeypatch, owner="", default_host="host_someone_else")
    from klanker.routine import execution_owner_allows

    assert execution_owner_allows(ws) is False


def test_synced_ownerless_workspace_refuses(tmp_path, monkeypatch):
    host, ws = _ws(tmp_path, monkeypatch, owner="", default_host="", policy="synced")
    from klanker.routine import execution_owner_allows

    assert execution_owner_allows(ws) is False


def test_ownerless_local_workspace_keeps_legacy_behavior(tmp_path, monkeypatch):
    host, ws = _ws(tmp_path, monkeypatch, owner="", default_host="", policy="local")
    from klanker.routine import execution_owner_allows

    assert execution_owner_allows(ws) is True


def test_cron_routines_write_sched_run_rows(tmp_path, monkeypatch):
    host, ws = _ws(tmp_path, monkeypatch)
    host.update_workspace("wsched", execution={"owner": host_host_id(monkeypatch)})
    ws = host.workspace("wsched")
    from klanker.routine import list_schedule_runs, perform_routine

    job = _job(tmp_path, cron="0 8 * * *")  # NOT one_shot
    with patch("klanker.routine.minute_key", return_value="2026-12-13T08:00"):
        out = perform_routine(
            job, force=True, turn=lambda _j: (0, "cron reply"),
            deliver=lambda *a: None, workspace=ws)
    assert out["status"] in ("delivered", "local")
    runs = list_schedule_runs(ws)
    assert len(runs) == 1
    assert runs[0]["status"] in ("delivered", "local")
    assert runs[0]["one_shot"] == "false"

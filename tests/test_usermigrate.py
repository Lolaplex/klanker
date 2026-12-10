"""Auto user-plane migration: files move + mem:* scrub, bombproofing."""
from __future__ import annotations

import json

import pytest
from agents_store import connect
from agents_workspace import Host

from klanker.migrate import migrate_to_store
from klanker.usermigrate import (
    run_auto_user_split,
    split_mem_entities,
    _matches_split_path,
)

USER_BODY = "# User\n\nName: Test\n"
PROJ_BODY = "# Projects\n\n| slug | role |\n"
CONCEPT_BODY = "# Concept\n\nA durable belief.\n"
CUSTOM_BODY = "# Team conventions\n\nWorkspace-specific, must survive.\n"


def _legacy_workspace(host, ws_id, *, shared=False, custom=True):
    """A workspace with legacy personal memory files + mem datoms in
    store.db (the pre-user-split state)."""
    ws = host.create(ws_id, sync_policy="shared" if shared else "local")
    ws.memory.mkdir(parents=True, exist_ok=True)
    (ws.memory / "USER.md").write_text(USER_BODY, encoding="utf-8")
    (ws.memory / "PROJECTS.md").write_text(PROJ_BODY, encoding="utf-8")
    (ws.memory / "concepts").mkdir(parents=True, exist_ok=True)
    (ws.memory / "concepts" / "test-concept.md").write_text(
        CONCEPT_BODY, encoding="utf-8")
    (ws.memory / "notes").mkdir(parents=True, exist_ok=True)
    (ws.memory / "notes" / "n1.md").write_text("# Note\n", encoding="utf-8")
    if custom:
        (ws.memory / "team-conventions.md").write_text(
            CUSTOM_BODY, encoding="utf-8")
    migrate_to_store(ws.dir, archive=False)
    return ws


def _mem_view(ws):
    conn = connect(ws.store_db)
    try:
        rows = {}
        for e, a, v in conn.execute(
                "SELECT e, a, v FROM v_current WHERE e LIKE 'mem:%'"):
            rows.setdefault(e, {})[a] = v
        return rows
    finally:
        conn.close()


def _scrub_txs(ws):
    conn = connect(ws.store_db)
    try:
        return conn.execute(
            "SELECT note, hlc FROM tx WHERE op = 'scrub'").fetchall()
    finally:
        conn.close()


def _user_mem(host):
    uid = host.owner_user_id(create=False)
    assert uid, "owner user should exist after migration"
    return host.users_dir / uid / "memory"


def test_path_matching_rules():
    assert _matches_split_path("USER.md")
    assert _matches_split_path("PROJECTS.md")
    assert _matches_split_path("LAYOUT.md")
    assert _matches_split_path("concepts/foo.md")
    assert _matches_split_path("notes/a/b.md")
    assert _matches_split_path("staging/x.yaml")
    assert not _matches_split_path("team-conventions.md")
    assert not _matches_split_path("projection/USER.md")
    assert not _matches_split_path("concepts")  # the dir itself, not a file
    assert not _matches_split_path("")
    assert not _matches_split_path("../USER.md")


def test_migration_moves_files_and_scrubs_mem_datoms(tmp_path):
    host = Host.from_env()
    ws = _legacy_workspace(host, "default")
    before = _mem_view(ws)
    assert "mem:USER" in before
    assert "mem:team-conventions" in before

    stats = run_auto_user_split(host)
    st = stats["default"]
    assert st["status"] == "migrated", st
    assert st["files_moved"] > 0
    assert st["entities_scrubbed"] >= 4  # USER, PROJECTS, concepts/*, notes/*

    # files landed in the user plane
    umem = _user_mem(host)
    assert (umem / "USER.md").read_text(encoding="utf-8") == USER_BODY
    assert (umem / "PROJECTS.md").is_file()
    assert (umem / "concepts" / "test-concept.md").is_file()
    assert not (ws.memory / "USER.md").exists()
    # custom workspace memory survives on disk
    assert (ws.memory / "team-conventions.md").is_file()

    # mem entities for migrated paths are gone from v_current
    after = _mem_view(ws)
    assert "mem:USER" not in after
    assert "mem:PROJECTS" not in after
    assert not any(e.startswith("mem:concepts/") for e in after)
    assert not any(e.startswith("mem:notes/") for e in after)
    # custom ws memory entity survives the scrub
    assert "mem:team-conventions" in after

    # scrub tombstones present, one per entity, PII-free notes
    txs = _scrub_txs(ws)
    notes = {n for n, _hlc in txs}
    assert "mem:USER" in notes
    assert all(USER_BODY not in (n or "") for n, _ in txs)

    # no-data-loss backup holds the full datom history
    backups = list(host.logs.glob("user-split-scrub-default-*.json"))
    assert backups, "pre-scrub backup must exist"
    payload = json.loads(backups[0].read_text(encoding="utf-8"))
    assert "mem:USER" in payload["entities"]
    assert any(d["a"] == "mem:text" and USER_BODY.strip() in (d["v"] or "")
               for d in payload["entities"]["mem:USER"]["datoms"])

    # state marker recorded
    state = json.loads((host.run / "user-split-state.json").read_text())
    assert state["default"]["scrub"] == "ok"
    assert state["default"]["files_moved"] == st["files_moved"]

    # stale projection files dropped
    assert not (ws.memory / "projection" / "USER.md").exists()


def test_second_run_is_idempotent(tmp_path):
    host = Host.from_env()
    ws = _legacy_workspace(host, "default")
    first = run_auto_user_split(host)
    assert first["default"]["status"] == "migrated"
    n_scrub_txs = len(_scrub_txs(ws))

    second = run_auto_user_split(host)
    st = second["default"]
    assert st["status"] == "skipped-clean"
    assert st["files_moved"] == 0
    assert st["entities_scrubbed"] == 0
    # no new tombstones, no duplicate work
    assert len(_scrub_txs(ws)) == n_scrub_txs
    # user plane copy untouched
    assert (_user_mem(host) / "USER.md").read_text(encoding="utf-8") == USER_BODY


def test_shared_workspace_never_touched(tmp_path):
    host = Host.from_env()
    ws = _legacy_workspace(host, "shared-ws", shared=True)
    stats = run_auto_user_split(host)
    assert stats["shared-ws"]["status"] == "skipped-shared"
    assert (ws.memory / "USER.md").is_file()
    assert "mem:USER" in _mem_view(ws)
    assert not _scrub_txs(ws)
    # no state marker for the shared ws
    state_path = host.run / "user-split-state.json"
    if state_path.is_file():
        state = json.loads(state_path.read_text())
        assert "shared-ws" not in state


def test_custom_workspace_memory_entities_survive(tmp_path):
    host = Host.from_env()
    ws = _legacy_workspace(host, "default", custom=True)
    run_auto_user_split(host)
    after = _mem_view(ws)
    assert "mem:team-conventions" in after
    assert after["mem:team-conventions"]["mem:text"].strip() == CUSTOM_BODY.strip()
    # its file never moved either
    assert (ws.memory / "team-conventions.md").is_file()


def test_conflicting_user_plane_copy_quarantines_not_overwrites(tmp_path):
    host = Host.from_env()
    ws = _legacy_workspace(host, "default")
    # pre-existing DIFFERENT user-plane USER.md
    owner = host.ensure_owner_user()
    umem = host.users_dir / owner.id / "memory"
    umem.mkdir(parents=True, exist_ok=True)
    existing = "# User\n\nName: Already Here — do not overwrite\n"
    (umem / "USER.md").write_text(existing, encoding="utf-8")

    stats = run_auto_user_split(host)
    assert stats["default"]["status"] in ("migrated", "partial")
    # user plane copy is byte-identical to what was there before
    assert (umem / "USER.md").read_text(encoding="utf-8") == existing
    # the ws version was quarantined, not lost
    conflicts = list((host.dir / "conflicts").rglob("USER.md"))
    assert conflicts, "conflicting ws USER.md must be quarantined"
    assert any(c.read_text(encoding="utf-8") == USER_BODY for c in conflicts)
    # ws no longer holds it
    assert not (ws.memory / "USER.md").exists()


def test_identical_user_plane_copy_dedupes(tmp_path):
    host = Host.from_env()
    ws = _legacy_workspace(host, "default")
    owner = host.ensure_owner_user()
    umem = host.users_dir / owner.id / "memory"
    umem.mkdir(parents=True, exist_ok=True)
    (umem / "USER.md").write_text(USER_BODY, encoding="utf-8")

    run_auto_user_split(host)
    assert (umem / "USER.md").read_text(encoding="utf-8") == USER_BODY
    assert not (ws.memory / "USER.md").exists()
    # identical dupe dropped, not quarantined
    conflicts = list((host.dir / "conflicts").rglob("USER.md")) \
        if (host.dir / "conflicts").is_dir() else []
    assert not conflicts


def test_scrub_failure_recorded_and_retried_next_boot(tmp_path, monkeypatch):
    host = Host.from_env()
    ws = _legacy_workspace(host, "default")

    import klanker.usermigrate as um

    real = um._scrub_ws_store

    def boom(ws_, entities, *, node):
        raise RuntimeError("simulated store failure")

    monkeypatch.setattr(um, "_scrub_ws_store", boom)
    first = run_auto_user_split(host)
    st = first["default"]
    assert st["status"] == "partial"
    assert st["scrub"] == "failed"
    # files DID move (scrub failure never rolls them back)
    assert not (ws.memory / "USER.md").exists()
    state = json.loads((host.run / "user-split-state.json").read_text())
    assert state["default"]["scrub"] == "failed"
    # datoms still live
    assert "mem:USER" in _mem_view(ws)

    monkeypatch.setattr(um, "_scrub_ws_store", real)
    second = run_auto_user_split(host)
    st2 = second["default"]
    assert st2["status"] == "migrated", st2
    assert st2["files_moved"] == 0  # files leg idempotently no-ops
    assert st2["entities_scrubbed"] >= 4
    assert "mem:USER" not in _mem_view(ws)
    state = json.loads((host.run / "user-split-state.json").read_text())
    assert state["default"]["scrub"] == "ok"


def test_multiple_workspaces_default_first_conflicts_quarantined(tmp_path):
    host = Host.from_env()
    ws_def = _legacy_workspace(host, "default")
    ws_two = host.create("zz-two", sync_policy="local")
    ws_two.memory.mkdir(parents=True, exist_ok=True)
    different = "# User\n\nName: Other Workspace User\n"
    (ws_two.memory / "USER.md").write_text(different, encoding="utf-8")
    migrate_to_store(ws_two.dir, archive=False)

    stats = run_auto_user_split(host)
    assert stats["default"]["status"] == "migrated"
    assert stats["zz-two"]["status"] in ("migrated", "partial")
    # default workspace's USER.md won the user plane (ordered first)
    umem = _user_mem(host)
    assert (umem / "USER.md").read_text(encoding="utf-8") == USER_BODY
    # zz-two's conflicting copy quarantined, not lost, not overwriting
    conflicts = list((host.dir / "conflicts").rglob("USER.md"))
    assert any(c.read_text(encoding="utf-8") == different for c in conflicts)
    # both workspaces scrubbed their own stores
    assert "mem:USER" not in _mem_view(ws_def)
    assert "mem:USER" not in _mem_view(ws_two)


def _replicate(src_db, dst_db):
    """Replay every op from src store into dst store (opdist receive leg)."""
    from agents_store.ingest import ingest, ops_since

    src = connect(src_db)
    dst = connect(dst_db)
    try:
        from klanker.store_domains import ensure_domains

        ensure_domains(src)
        ensure_domains(dst)
        cursor = 0
        while True:
            batch = ops_since(src, cursor)
            if not batch:
                break
            for op in batch:
                actor = op["origin_actor"] or "nodeA"
                seq = op["origin_seq"]
                ingest(
                    dst, actor, seq, op["hlc"],
                    [(d["e"], d["a"], d["v"], d["added"]) for d in op["datoms"]],
                    op=op["op"], note=op["note"],
                )
                cursor = max(cursor, op["tx"])
    finally:
        src.close()
        dst.close()


def test_scrub_tombstone_replays_on_peer_and_blocks_resurrection(tmp_path):
    host = Host.from_env()
    ws = _legacy_workspace(host, "default")

    peer_db = tmp_path / "peer-store.db"
    # replicate pre-scrub state: peer has the mem entities
    _replicate(ws.store_db, peer_db)

    def peer_view():
        conn = connect(peer_db)
        try:
            return {e for (e,) in conn.execute(
                "SELECT DISTINCT e FROM v_current WHERE e LIKE 'mem:%'")}
        finally:
            conn.close()

    assert "mem:USER" in peer_view()

    run_auto_user_split(host)
    # migration only touches the local store; the peer copy is unaffected
    # until the ops replicate
    assert "mem:USER" in peer_view()

    _replicate(ws.store_db, peer_db)
    after = peer_view()
    assert "mem:USER" not in after
    assert "mem:PROJECTS" not in after
    # custom ws memory is NOT scrubbed on the peer either
    assert "mem:team-conventions" in after

    # a late redelivery of the original datoms cannot resurrect content
    conn = connect(peer_db)
    try:
        n_before = conn.execute("SELECT COUNT(*) FROM datom").fetchone()[0]
        from agents_store.ingest import ingest

        res = ingest(
            conn, "nodeA", 999998, "0000000000001.00000.nodeA",
            [("mem:USER", "mem:file", "USER.md", True),
             ("mem:USER", "mem:text", USER_BODY, True)],
        )
        assert res.applied == 0  # tombstoned: dropped as dupes
        assert "mem:USER" not in peer_view()
    finally:
        conn.close()


def test_one_workspace_failure_never_affects_others(tmp_path, monkeypatch):
    host = Host.from_env()
    ws_ok = _legacy_workspace(host, "default")
    ws_bad = _legacy_workspace(host, "zz-bad", custom=False)

    import klanker.usermigrate as um

    real_exec = um.execute_user_split if hasattr(um, "execute_user_split") else None
    import agents_workspace.migrate as awm

    real = awm.execute_user_split

    def flaky(host_, *, ws_id="", user_id="", dry_run=False):
        if ws_id == "zz-bad":
            raise RuntimeError("simulated file-leg failure")
        return real(host_, ws_id=ws_id, user_id=user_id, dry_run=dry_run)

    monkeypatch.setattr(awm, "execute_user_split", flaky)
    stats = run_auto_user_split(host)
    assert stats["zz-bad"]["status"] == "failed"
    assert stats["default"]["status"] == "migrated"
    assert "mem:USER" not in _mem_view(ws_ok)


def test_lock_held_by_live_process_skips_run(tmp_path):
    host = Host.from_env()
    _legacy_workspace(host, "default")
    host.run.mkdir(parents=True, exist_ok=True)
    import os
    (host.run / "user-split.lock").write_text(f"{os.getpid()}\n", encoding="ascii")
    stats = run_auto_user_split(host)
    assert stats.get("_locked") == "process"


def test_serve_boot_runs_migration_before_sync_start():
    """Ordering guard: the boot wiring must finish the migration before
    sync_rt.start()/user_rt.start() — re-datoming moved files during the
    file leg is the race this sequencing eliminates."""
    import inspect

    import klanker.serve_boot as sb

    src = inspect.getsource(sb)
    mig = src.index("run_auto_user_split(host)")
    sync_start = src.index("sync_rt.start()")
    user_start = src.index("user_rt.start()")
    assert mig < sync_start
    assert mig < user_start
    # failure must never block serve: the call is wrapped in try/except
    boot = inspect.getsource(sb.serve_command)
    assert "user-split migration failed" in boot


def test_dry_run_reports_plan_and_executes_nothing(tmp_path, capsys):
    host = Host.from_env()
    ws = _legacy_workspace(host, "default")
    stats = run_auto_user_split(host, dry_run=True)
    st = stats["default"]
    assert st["status"] == "dry-run"
    assert st["files_pending"] > 0
    assert st["entities_pending"] >= 4
    assert "mem:USER" in st["entities"]
    # nothing moved, nothing scrubbed
    assert (ws.memory / "USER.md").is_file()
    assert "mem:USER" in _mem_view(ws)
    assert not _scrub_txs(ws)
    assert not (host.users_dir).exists() or not list(
        host.users_dir.glob("*/memory/USER.md"))

    # CLI surface
    from klanker.__main__ import main

    rc = main(["migrate", "--user-split", "--dry-run"])
    assert rc == 0
    out = capsys.readouterr().out
    assert "dry-run" in out
    assert "mem:USER" in out
    # still nothing executed
    assert (ws.memory / "USER.md").is_file()
    assert "mem:USER" in _mem_view(ws)


def test_cli_user_split_executes(tmp_path, capsys):
    host = Host.from_env()
    ws = _legacy_workspace(host, "default")
    from klanker.__main__ import main

    rc = main(["migrate", "--user-split"])
    assert rc == 0
    out = capsys.readouterr().out
    assert "migrated" in out
    assert not (ws.memory / "USER.md").exists()
    assert "mem:USER" not in _mem_view(ws)


def test_workspace_filter_limits_scope(tmp_path):
    host = Host.from_env()
    ws_a = _legacy_workspace(host, "default")
    ws_b = _legacy_workspace(host, "zz-two", custom=False)
    stats = run_auto_user_split(host, workspace="zz-two")
    assert "zz-two" in stats
    assert "default" not in stats
    # ws_a untouched
    assert (ws_a.memory / "USER.md").is_file()
    assert "mem:USER" in _mem_view(ws_a)

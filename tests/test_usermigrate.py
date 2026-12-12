"""Auto user-plane migration: files move + mem:* scrub, bombproofing."""
from __future__ import annotations

import json
import os
import time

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


def test_split_path_matching_uses_platform_case_semantics():
    """Windows case-insensitive files: user.md IS USER.md and Notes/ IS
    notes/. POSIX keeps distinct spellings distinct. The comparison happens
    after normalizing store-style posix separators, never by lowercasing
    unconditionally."""
    insensitive = os.path.normcase("USER.md") == "user.md"
    assert _matches_split_path("user.md") is insensitive
    assert _matches_split_path("projects.MD") is insensitive
    assert _matches_split_path("Notes/x.md") is insensitive
    assert _matches_split_path("CONCEPTS/foo.md") is insensitive
    # Backslash normalization is platform-independent by design: os.walk
    # relpaths arrive backslash-separated on Windows, so "\\" is always
    # treated as a separator before case folding — matches even on POSIX.
    assert _matches_split_path("notes\\x.md") is True
    # Non-split near-misses stay excluded on every platform.
    assert not _matches_split_path("user.md.bak")
    assert not _matches_split_path("notes")
    assert not _matches_split_path("projection/user.md")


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


def test_migration_scrubs_workspace_rules_skills_ufiles_but_not_postsplit_writes(tmp_path):
    """Legacy rules/skills become private during user split; their workspace
    ufile history must not keep replicating. A genuinely new post-split
    workspace rule is a different write and remains projectable."""
    from klanker.ufilesync import project_workspace_ufiles

    host = Host.from_env()
    ws = _legacy_workspace(host, "default")
    ws.rules.mkdir(parents=True, exist_ok=True)
    (ws.rules / "HARD.md").write_text("- legacy private rule\n", encoding="utf-8")
    ws.skills.mkdir(parents=True, exist_ok=True)
    (ws.skills / "private").mkdir()
    (ws.skills / "private" / "SKILL.md").write_text(
        "---\nname: private\n---\nbody\n", encoding="utf-8")
    conn = connect(ws.store_db)
    try:
        stats = project_workspace_ufiles(conn, ws.dir, node="nodeTest")
        assert stats["projected"] >= 2
    finally:
        conn.close()

    stats = run_auto_user_split(host)
    st = stats["default"]
    assert st["status"] == "migrated", st
    uid = host.owner_user_id(create=False)
    assert (host.users_dir / uid / "rules" / "HARD.md").is_file()
    assert (host.users_dir / uid / "skills" / "private" / "SKILL.md").is_file()

    rule_entity = "ufile:rules/HARD.md"
    skill_entity = "ufile:skills/private/SKILL.md"
    from klanker.msgsync import _load_cursors

    cursor_states = _load_cursors(ws.dir).get("ufile") or {}
    assert rule_entity not in cursor_states
    assert skill_entity not in cursor_states

    conn = connect(ws.store_db)
    try:
        for entity in (rule_entity, skill_entity):
            assert conn.execute(
                "SELECT 1 FROM scrubbed WHERE e = ?", (entity,)).fetchone()
            assert conn.execute(
                "SELECT COUNT(*) FROM datom WHERE e = ?", (entity,)).fetchone()[0] == 0
        assert not (ws.rules / "projection" / "HARD.md").exists()

        # Dropping cursor state must not be defeated by historical projection
        # tx actors: the scrub itself is already the stronger tombstone, so an
        # absent moved-away source does not mint a redundant post-scrub delete.
        stats = project_workspace_ufiles(conn, ws.dir, node="nodeTest")
        assert stats["deleted"] == 0
        assert conn.execute(
            "SELECT COUNT(*) FROM datom WHERE e = ?", (rule_entity,)).fetchone()[0] == 0

        # The scrub is cutoff-ordered, not a permanent path blacklist. A new
        # post-split workspace rule is workspace-scoped and syncs normally.
        ws.rules.mkdir(parents=True, exist_ok=True)
        post = ws.rules / "HARD.md"
        with open(post, "w", encoding="utf-8", newline="") as handle:
            handle.write("- post-split workspace rule\n")
        future = time.time() + 1
        os.utime(post, (future, future))
        stats = project_workspace_ufiles(conn, ws.dir, node="nodeTest")
        assert stats["projected"] == 1
        row = conn.execute(
            "SELECT v FROM v_current WHERE e = ? AND a = 'ufile:content'",
            (rule_entity,)).fetchone()
        assert row and row[0] == "- post-split workspace rule\n"
    finally:
        conn.close()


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


def test_terminal_files_stay_and_force_moves_once(tmp_path):
    """After the files leg is terminal, split-shaped files that reappear
    are workspace-local artifacts: automatic boots never eat them again.
    --force is the deliberate one-shot operator override."""
    host = Host.from_env()
    ws = _legacy_workspace(host, "default")
    first = run_auto_user_split(host)
    assert first["default"]["status"] == "migrated"
    state0 = json.loads((host.run / "user-split-state.json").read_text())
    base_files = state0["default"]["files_moved"]
    base_entities = state0["default"]["entities_scrubbed"]
    assert state0["default"]["files_terminal"] is True

    post = ws.memory / "notes" / "post-terminal.md"
    post.parent.mkdir(parents=True, exist_ok=True)
    post.write_text("# workspace-scoped note\n", encoding="utf-8")
    second = run_auto_user_split(host)
    st = second["default"]
    assert st["status"] == "skipped-clean"
    assert st["files_moved"] == 0
    assert st["files_deferred_terminal"] >= 1
    assert post.is_file(), "terminal migration re-ate later workspace content"
    uid = host.owner_user_id(create=False)
    assert not (host.users_dir / uid / "memory" / "notes" / post.name).exists()

    state1 = json.loads((host.run / "user-split-state.json").read_text())
    assert state1["default"]["files_moved"] == base_files
    assert state1["default"]["entities_scrubbed"] == base_entities

    third = run_auto_user_split(host, force=True)
    assert third["default"]["files_moved"] >= 1
    assert not post.exists()
    assert (host.users_dir / uid / "memory" / "notes" / post.name).is_file()
    state2 = json.loads((host.run / "user-split-state.json").read_text())
    assert state2["default"]["files_moved"] > base_files
    assert state2["default"]["entities_scrubbed"] >= base_entities
    # terminal remains terminal: force is one-shot, not a mode change
    assert state2["default"]["files_terminal"] is True


def test_terminal_resurrection_entities_are_still_scrubbed(tmp_path):
    """files_terminal freezes only the file-move leg. If an unmigrated peer
    gets a split-shaped mem entity into the store later, the next scan is a
    resurrection-defense scrub and removes it even though no files move."""
    from agents_store.ingest import ingest

    host = Host.from_env()
    ws = _legacy_workspace(host, "default")
    assert run_auto_user_split(host)["default"]["status"] == "migrated"
    conn = connect(ws.store_db)
    try:
        scrub_hlc = max(hlc for _note, hlc in _scrub_txs(ws))
        newer_hlc = f"{int(scrub_hlc.split('.', 1)[0]) + 1000:013d}.00000.peerA"
        res = ingest(
            conn, "peerA", 999001, newer_hlc,
            [("mem:USER", "mem:file", "USER.md", True),
             ("mem:USER", "mem:text", USER_BODY, True)])
        assert res.applied == 2  # newer than the scrub tombstone: this is the resurrection shape
    finally:
        conn.close()
    assert "mem:USER" in _mem_view(ws)
    stats = run_auto_user_split(host)
    st = stats["default"]
    assert st["entities_scrubbed"] >= 1
    assert st["files_moved"] == 0
    assert "mem:USER" not in _mem_view(ws)


def test_post_split_local_workspace_is_terminal_but_peer_origin_is_not(tmp_path):
    """Documented creation heuristic: only created-after-host-split AND
    originated-by-this-host means post-split by construction. A peer-origin
    workspace that arrives late remains eligible for its first migration."""
    host = Host.from_env()
    _legacy_workspace(host, "default")
    assert run_auto_user_split(host)["default"]["status"] == "migrated"

    local = host.create("local-after", sync_policy="local")
    local.memory.mkdir(parents=True, exist_ok=True)
    (local.memory / "USER.md").write_text(USER_BODY, encoding="utf-8")
    stats = run_auto_user_split(host)
    assert stats["local-after"]["files_moved"] == 0
    assert stats["local-after"]["files_terminal"] is True
    assert (local.memory / "USER.md").is_file()
    assert not local.store_db.exists(), "post-split ws must keep no migration epoch"
    state_local = json.loads((host.run / "user-split-state.json").read_text())
    assert state_local["local-after"]["post_split_terminal"] is True

    peer = host.create("peer-after", sync_policy="local")
    peer.memory.mkdir(parents=True, exist_ok=True)
    (peer.memory / "USER.md").write_text(USER_BODY, encoding="utf-8")
    meta_path = peer.dir / "workspace.json"
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    meta["origin_host_id"] = "host_peer_origin"
    meta_path.write_text(json.dumps(meta), encoding="utf-8")
    stats = run_auto_user_split(host)
    assert stats["peer-after"]["files_moved"] >= 1
    assert not (peer.memory / "USER.md").exists()


def test_corrupt_workspace_store_is_partial_never_clean(tmp_path):
    """An unreadable store means the scrub state is unknown. The files leg
    may complete, but status/state must fail closed to partial+failed scrub
    so the next boot retries instead of reporting a clean migration."""
    host = Host.from_env()
    ws = _legacy_workspace(host, "default")
    ws.store_db.write_bytes(b"not-a-sqlite-store")
    stats = run_auto_user_split(host)
    st = stats["default"]
    assert st["status"] == "partial"
    assert st["store_error"] is True
    assert st["scrub"] == "failed"
    assert "unreadable" in st["scrub_error"]
    state = json.loads((host.run / "user-split-state.json").read_text())
    assert state["default"]["scrub"] == "failed"
    assert state["default"]["files_terminal"] is True
    # The failed scrub is retried even though the files leg is terminal.
    again = run_auto_user_split(host)
    assert again["default"]["status"] == "partial"
    assert again["default"]["scrub"] == "failed"


def test_host_completion_watermark_is_stable_and_store_scan_seam_fails_closed(
        tmp_path, monkeypatch):
    """The host watermark is the FIRST completed scan, not the latest boot:
    advancing it would misclassify workspaces created after that scan but
    missed by a crash. The legacy _ws_store_entities seam also remains the
    failure path so patched/corrupt scans classify partial rather than clean."""
    host = Host.from_env()
    _legacy_workspace(host, "default")
    assert run_auto_user_split(host)["default"]["status"] == "migrated"
    state1 = json.loads((host.run / "user-split-state.json").read_text())
    first_watermark = state1["__host__"]["migration_completed_at"]
    assert first_watermark

    assert run_auto_user_split(host)["default"]["status"] == "skipped-clean"
    state2 = json.loads((host.run / "user-split-state.json").read_text())
    assert state2["__host__"]["migration_completed_at"] == first_watermark

    import klanker.usermigrate as usermigrate

    def boom(_ws):
        raise OSError("patched store scan failure")

    monkeypatch.setattr(usermigrate, "_ws_store_entities", boom)
    stats = run_auto_user_split(host)
    assert stats["default"]["status"] == "partial"
    assert stats["default"]["scrub"] == "failed"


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


def test_migration_epoch_datom_written_and_replicated(tmp_path):
    """The scrub commits a durable, syncable epoch marker in the workspace
    store; peers ingest it as part of the same op-log domain set."""
    from klanker.migrate import (
        MIGRATION_EPOCH_ATTR, MIGRATION_EPOCH_ENTITY, MIGRATION_EPOCH_VALUE,
        user_split_epoch_present,
    )

    host = Host.from_env()
    ws = _legacy_workspace(host, "default")
    assert run_auto_user_split(host)["default"]["status"] == "migrated"
    conn = connect(ws.store_db)
    try:
        assert user_split_epoch_present(conn)
        # ws:<id> is the board-pin entity namespace; the migration marker
        # must not masquerade as a literal workspace id there.
        assert not MIGRATION_EPOCH_ENTITY.startswith("ws:")
        row = conn.execute(
            "SELECT v FROM v_current WHERE e = ? AND a = ?",
            (MIGRATION_EPOCH_ENTITY, MIGRATION_EPOCH_ATTR)).fetchone()
        assert row and row[0] == MIGRATION_EPOCH_VALUE
        # registered as a syncable attr, not an unknown ingest refusal
        assert conn.execute(
            "SELECT 1 FROM attr WHERE name = ?", (MIGRATION_EPOCH_ATTR,)).fetchone()
    finally:
        conn.close()

    peer_db = tmp_path / "peer-store.db"
    _replicate(ws.store_db, peer_db)
    peer = connect(peer_db)
    try:
        assert user_split_epoch_present(peer)
    finally:
        peer.close()


def test_file_migration_creates_epoch_store_when_no_store_existed(tmp_path):
    """Most fresh workspaces have no store.db before migration. Scanning must
    not create one, but a real pre-split files leg must: otherwise the epoch
    resurrection boundary simply does not exist on the common path. A
    post-split-created workspace still keeps no epoch/store."""
    from klanker.migrate import project_memory, user_split_epoch_present

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws = host.create("default")
    ws.memory.mkdir(parents=True, exist_ok=True)
    (ws.memory / "USER.md").write_text(USER_BODY, encoding="utf-8")
    assert not ws.store_db.exists()

    assert run_auto_user_split(host)["default"]["status"] == "migrated"
    assert ws.store_db.is_file()
    conn = connect(ws.store_db)
    try:
        assert user_split_epoch_present(conn)
        (ws.memory / "USER.md").write_text(USER_BODY, encoding="utf-8")
        (ws.memory / "team.md").write_text("# team memory\n", encoding="utf-8")
        stats = project_memory(conn, ws.dir)
        assert stats["epoch_skipped"] == 1
        assert stats["projected"] == 1
        entities = {e for (e,) in conn.execute(
            "SELECT DISTINCT e FROM v_current WHERE e LIKE 'mem:%'")}
        assert "mem:USER" not in entities
        assert "mem:team" in entities
    finally:
        conn.close()
    state = json.loads((host.run / "user-split-state.json").read_text())
    assert state["default"]["epoch"] is True
    assert state["default"]["post_split_terminal"] is False


def test_prefix_migrated_state_backfills_missing_epoch_store(tmp_path):
    """Upgrade path: pre-epoch state already proves the files leg completed.
    The first new boot backfills the durable marker even when that legacy
    workspace never had store.db, instead of leaving resurrection unguarded."""
    from klanker.migrate import user_split_epoch_present

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws = host.create("default")
    assert not ws.store_db.exists()
    host.run.mkdir(parents=True, exist_ok=True)
    (host.run / "user-split-state.json").write_text(json.dumps({
        "default": {"migrated_at": time.time() - 10, "files_moved": 2,
                    "entities_scrubbed": 0, "scrub": "ok"}
    }), encoding="utf-8")
    stats = run_auto_user_split(host)
    assert stats["default"]["status"] == "skipped-clean"
    assert ws.store_db.is_file()
    conn = connect(ws.store_db)
    try:
        assert user_split_epoch_present(conn)
    finally:
        conn.close()
    state = json.loads((host.run / "user-split-state.json").read_text())
    assert state["default"]["epoch"] is True
    assert state["default"]["files_moved"] == 2


def test_epoch_guard_blocks_split_paths_but_projects_custom_memory(tmp_path):
    """With the epoch present, project_memory produces no mem datoms for
    user-split paths even when those legacy files still sit on disk. The
    guard is path+presence based, not mtime-based; non-split workspace
    memory projects exactly as before."""
    from klanker.migrate import project_memory

    host = Host.from_env()
    ws = _legacy_workspace(host, "default")
    assert run_auto_user_split(host)["default"]["status"] == "migrated"
    conn = connect(ws.store_db)
    try:
        (ws.memory / "USER.md").write_text(USER_BODY, encoding="utf-8")
        (ws.memory / "notes").mkdir(exist_ok=True)
        (ws.memory / "notes" / "x.md").write_text("# resurrected\n", encoding="utf-8")
        (ws.memory / "ws-only.md").write_text("# workspace note\n", encoding="utf-8")
        stats = project_memory(conn, ws.dir)
        assert stats["epoch_skipped"] == 2
        assert stats["projected"] == 1
        view = _mem_view(ws)
        assert "mem:USER" not in view
        assert "mem:notes/x" not in view
        assert "mem:ws-only" in view
    finally:
        conn.close()


def test_replicated_epoch_guards_peer_project_memory(tmp_path):
    """The epoch travels through the normal op receive path and then gates
    scans on the peer too — the unmigrated-peer resurrection path."""
    from klanker.migrate import project_memory

    host = Host.from_env()
    ws = _legacy_workspace(host, "default")
    assert run_auto_user_split(host)["default"]["status"] == "migrated"
    peer_db = tmp_path / "peer-store.db"
    _replicate(ws.store_db, peer_db)
    peer_dir = tmp_path / "peer-ws"
    (peer_dir / "memory").mkdir(parents=True)
    (peer_dir / "memory" / "USER.md").write_text(USER_BODY, encoding="utf-8")
    (peer_dir / "memory" / "team.md").write_text("# team\n", encoding="utf-8")
    peer = connect(peer_db)
    try:
        stats = project_memory(peer, peer_dir, node="hostB")
        assert stats["epoch_skipped"] == 1
        assert stats["projected"] == 1
        entities = {e for (e,) in peer.execute(
            "SELECT DISTINCT e FROM v_current WHERE e LIKE 'mem:%'")}
        assert "mem:USER" not in entities
        assert "mem:team" in entities
    finally:
        peer.close()


def test_epoch_guard_does_not_apply_to_user_plane_projection(tmp_path):
    """project_memory is shared by workspace and user-plane stores. A user
    store has no workspace migration epoch, so its legitimate USER.md is
    never filtered as a pre-split stray."""
    from klanker.migrate import project_memory

    host = Host.from_env()
    user = host.ensure_owner_user()
    user.memory.mkdir(parents=True, exist_ok=True)
    path = user.memory / "USER.md"
    path.write_text(USER_BODY, encoding="utf-8")
    old = 1_000_000_000
    os.utime(path, (old, old))
    conn = connect(user.store_db)
    try:
        stats = project_memory(conn, user.dir, node="hostA")
        assert stats["projected"] == 1
        assert stats["epoch_skipped"] == 0
        row = conn.execute(
            "SELECT v FROM v_current WHERE e = 'mem:USER' AND a = 'mem:text'"
        ).fetchone()
        assert row and "Name: Test" in row[0]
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


def test_cli_user_split_force_moves_terminal_files(tmp_path, capsys):
    host = Host.from_env()
    ws = _legacy_workspace(host, "default")
    from klanker.__main__ import main

    assert main(["migrate", "--user-split"]) == 0
    post = ws.memory / "notes" / "cli-force.md"
    post.parent.mkdir(parents=True, exist_ok=True)
    post.write_text("# cli force\n", encoding="utf-8")
    assert main(["migrate", "--user-split"]) == 0
    assert post.is_file(), "unforced terminal run must not move the file"
    assert main(["migrate", "--user-split", "--force"]) == 0
    assert not post.exists()
    uid = host.owner_user_id(create=False)
    assert (host.users_dir / uid / "memory" / "notes" / "cli-force.md").is_file()
    capsys.readouterr()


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

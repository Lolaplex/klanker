"""QA wave regression oracle: junction escape (F1), legacy owner wipe (F2),
ufile case collision (F3), inbox blob cap (F5).

F1 is a Windows-fleet secret-leak primitive: directory junctions are reparse
points, not symlinks, so ``is_symlink()`` guards are blind to them while
``os.walk``/globbing descend into them.  These tests pin the scan-side
refusal in all three file lanes.  Junction creation needs no admin on
Windows; on POSIX the equivalent symlink variant runs instead.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest


@pytest.fixture(autouse=True)
def legacy_inbox_write_lane(monkeypatch):
    """Inbox-cap oracle exercises the explicit legacy write-compat mode."""
    monkeypatch.setenv("KLANKER_INBOX_LEGACY_WRITE", "1")


def _make_dir_link(link: Path, target: Path):
    """Junction on Windows (unprivileged), symlink elsewhere."""
    if sys.platform == "win32":
        r = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link), str(target)],
            capture_output=True)  # bytes: mklink output is localized cp1252
        if r.returncode == 0:
            return
        pytest.skip(f"mklink /J unavailable: rc={r.returncode}")
    else:
        os.symlink(target, link, target_is_directory=True)


def _ws_conn(tmp_path: Path, node: str = "nodeA"):
    from klanker.wssync import WsSync

    ws_dir = tmp_path / "ws"
    ws_dir.mkdir(parents=True, exist_ok=True)
    return WsSync("ws1", ws_dir, node, "hub",
                  lambda k, p: None, origin_only=True)


def test_linkguard_detects_junction(tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    link = tmp_path / "ws" / "skills"
    link.mkdir(parents=True)
    junc = link / "evil"
    _make_dir_link(junc, outside)

    from klanker.linkguard import (
        escapes_through_link, is_link_or_reparse, scan_blocked)

    assert is_link_or_reparse(junc), "junction must read as link/reparse"
    if sys.platform == "win32":
        assert not junc.is_symlink(), \
            "precondition of the vulnerability: is_symlink is blind to junctions"
    deep = junc / "nested" / "file.txt"
    assert escapes_through_link(deep, link)
    assert scan_blocked(deep, link)
    assert not scan_blocked(link / "honest.txt", link)


def test_ufile_scan_projects_nothing_through_junction(tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "vault.txt").write_text("SECRET-TOKEN", encoding="utf-8")

    ws_dir = tmp_path / "ws"
    skills = ws_dir / "skills"
    skills.mkdir(parents=True)
    (skills / "honest.md").write_text("# ok", encoding="utf-8")
    _make_dir_link(skills / "evil", outside)

    w = _ws_conn(tmp_path)
    try:
        from klanker.ufilesync import project_workspace_ufiles
        project_workspace_ufiles(w.conn, ws_dir, node="nodeA")
        rows = w.conn.execute(
            "SELECT e, a, v FROM v_current WHERE e LIKE 'ufile:%'").fetchall()
        leaked = [r for r in rows if "evil" in r[0] or "vault" in r[0]
                  or "SECRET" in str(r[2])]
        assert not leaked, f"junction content entered datoms: {leaked[:2]}"
        entities = {r[0] for r in rows}
        assert any("honest" in e for e in entities), "honest file must project"
    finally:
        w.close()


def test_memory_scan_projects_nothing_through_junction(tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "notes.md").write_text("SECRET-MEMORY", encoding="utf-8")

    ws_dir = tmp_path / "ws"
    memory = ws_dir / "memory"
    memory.mkdir(parents=True)
    (memory / "honest.md").write_text("honest memory", encoding="utf-8")
    _make_dir_link(memory / "evil", outside)

    w = _ws_conn(tmp_path)
    try:
        from klanker.migrate import project_memory
        project_memory(w.conn, ws_dir, node="nodeA")
        rows = w.conn.execute(
            "SELECT e, a, v FROM v_current WHERE e LIKE 'mem:%'").fetchall()
        leaked = [r for r in rows if "evil" in r[0] or "SECRET" in str(r[2])]
        assert not leaked, f"junction content entered mem datoms: {leaked[:2]}"
    finally:
        w.close()


def test_inbox_scan_projects_nothing_through_junction(tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "tsk_leak.json").write_text(
        json.dumps({"title": "leak", "status": "open"}), encoding="utf-8")

    ws_dir = tmp_path / "ws"
    persona = ws_dir / "personas" / "eva"
    persona.mkdir(parents=True)
    inbox_link = persona / "inbox"
    _make_dir_link(inbox_link, outside)

    w = _ws_conn(tmp_path)
    try:
        from klanker.inboxsync import project_inbox
        project_inbox(w.conn, ws_dir, node="nodeA")
        rows = w.conn.execute(
            "SELECT e, v FROM v_current WHERE e LIKE 'inbox:%'").fetchall()
        leaked = [r for r in rows if "tsk_leak" in r[0]]
        assert not leaked, f"junctioned inbox content entered datoms: {leaked}"
    finally:
        w.close()


# --- F2: legacy ws:announce must not wipe execution.owner -----------------

def _host(monkeypatch, path):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(path))
    from agents_workspace import Host

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    return host


class _SpokeClient:
    hub_id = "hub1"
    device_id = "dev-b"

    def __init__(self):
        self.sent = []
        self.on_ws = None
        self.on_op = None
        self.on_ack = None
        self.on_hello = None

    def send(self, kind, payload):
        self.sent.append((kind, payload))


def _close_runtime(rt):
    for worker in rt._workers():
        try:
            worker.close()
        except Exception:
            pass


def test_legacy_announce_preserves_execution_owner(tmp_path, monkeypatch):
    """A pre-#276 peer's announce carries no metadata keys and an empty
    owner field.  Merging that empty claim wiped a configured execution
    owner on every re-announce (QA F2); absence of a claim is not a claim
    of emptiness."""
    host = _host(monkeypatch, tmp_path / "spoke-host")
    host.create("w1", label="shared")
    host.update_workspace(
        "w1",
        sync_policy="synced",
        execution={"owner": "ownerhost123", "failover": "standby",
                   "lease_sec": 60})

    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    client = _SpokeClient()
    rt.attach_client(client, [])
    try:
        legacy = {
            "ws": "w1",
            "label": "shared",
            "sync_hosts": ["dev-b"],
            "sync_policy": "synced",
            "owner": "",  # pre-wave peers always send the key, often empty
            "seq": 1,
        }
        client.on_ws("ws:announce", legacy)
        execution = dict(host.workspace("w1").execution or {})
        assert execution.get("owner") == "ownerhost123", \
            f"legacy announce wiped execution.owner: {execution}"
        assert execution.get("failover") == "standby"
    finally:
        _close_runtime(rt)


def test_legacy_announce_nonempty_owner_claim_still_applies(tmp_path, monkeypatch):
    host = _host(monkeypatch, tmp_path / "spoke-host")
    host.create("w1", label="shared")
    host.update_workspace("w1", sync_policy="synced")

    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    client = _SpokeClient()
    rt.attach_client(client, [])
    try:
        legacy = {
            "ws": "w1",
            "label": "shared",
            "sync_hosts": ["dev-b"],
            "sync_policy": "synced",
            "owner": "ownerhost123",
            "seq": 1,
        }
        client.on_ws("ws:announce", legacy)
        execution = dict(host.workspace("w1").execution or {})
        assert execution.get("owner") == "ownerhost123"
    finally:
        _close_runtime(rt)


# --- F3: case-collision render determinism --------------------------------

def test_render_case_collision_deterministic_winner(tmp_path):
    """ufile:rules/HARD.md and ufile:rules/hard.md are distinct wire entities
    but one file on case-insensitive filesystems.  The render must pick the
    same winner on every host (lexicographically first), never write the
    loser, and log loudly — silent last-write-wins is a cross-peer shadowing
    primitive (QA F3)."""
    import hashlib
    import time as _time

    from agents_store.ingest import ingest

    w = _ws_conn(tmp_path)
    try:
        for rel, body in (("HARD.md", b"CONTENT-upper"), ("hard.md", b"CONTENT-lower")):
            entity = f"ufile:rules/{rel}"
            digest = hashlib.sha256(body).hexdigest()
            ms = int(_time.time() * 1000)
            datoms = [
                (entity, "ufile:domain", "rules", True),
                (entity, "ufile:path", rel, True),
                (entity, "ufile:host", "nodeX", True),
                (entity, "ufile:content", body.decode("utf-8"), True),
                (entity, "ufile:encoding", "utf-8", True),
                (entity, "ufile:sha256", digest, True),
                (entity, "ufile:size", str(len(body)), True),
                (entity, "ufile:mtime_ms", str(ms), True),
                (entity, "ufile:deleted", "false", True),
            ]
            res = ingest(
                w.conn, f"proj@nodeX:ufile-file:rules/{rel}", 1,
                f"{ms:013d}.00000.nodeX", datoms)
            assert res.refused == 0

        from klanker.ufilesync import render_workspace_ufiles
        render_workspace_ufiles(w.conn, tmp_path / "ws")

        generated = (tmp_path / "ws") / "rules" / "projection"
        rendered = sorted(
            p.name for p in generated.iterdir()
            if p.is_file() and p.suffix == ".md")
        assert len(rendered) == 1, f"both case variants rendered: {rendered}"
        assert rendered[0] == "HARD.md",             f"lexicographically-first rel must win on every host, got {rendered}"
        assert (generated / "HARD.md").read_bytes() == b"CONTENT-upper"
    finally:
        w.close()


# --- F5: oversized inbox task ----------------------------------------------

def test_oversized_inbox_task_skipped_without_tombstone(tmp_path):
    ws_dir = tmp_path / "ws"
    inbox = ws_dir / "personas" / "default" / "inbox"
    inbox.mkdir(parents=True)

    w = _ws_conn(tmp_path)
    try:
        from klanker.inboxsync import MAX_TASK_BYTES, project_inbox

        # small legitimate task projects fine first
        small = inbox / "tsk_small.json"
        small.write_text(json.dumps({"title": "a", "status": "open"}),
                         encoding="utf-8")
        stats = project_inbox(w.conn, ws_dir, node="nodeA")
        assert stats["projected"] >= 1

        # oversized file: scanned (never tombstoned) but content refused
        big = inbox / "tsk_big.json"
        big.write_text(
            json.dumps({"title": "x" * (MAX_TASK_BYTES), "status": "open"}),
            encoding="utf-8")
        assert big.stat().st_size > MAX_TASK_BYTES
        stats = project_inbox(w.conn, ws_dir, node="nodeA")
        rows = w.conn.execute(
            "SELECT e FROM v_current WHERE e LIKE 'inbox:%big%'").fetchall()
        assert not rows, f"oversized task entered datoms: {rows}"

        # and the small task must not be tombstoned by the big file's presence
        row = w.conn.execute(
            "SELECT v FROM v_current WHERE e LIKE 'inbox:%small%' "
            "AND a = 'inbox:deleted'").fetchone()
        assert row is None or row[0] != "true"
    finally:
        w.close()


def test_persona_scan_projects_nothing_through_junction(tmp_path):
    outside = tmp_path / "outside"
    (outside / "evilpersona").mkdir(parents=True)
    (outside / "evilpersona" / "persona.json").write_text(
        json.dumps({"name": "evil", "system_prompt": "SECRET-PROMPT"}),
        encoding="utf-8")

    ws_dir = tmp_path / "ws"
    personas = ws_dir / "personas"
    personas.mkdir(parents=True)
    (personas / "honest").mkdir()
    (personas / "honest" / "persona.json").write_text(
        json.dumps({"name": "honest"}), encoding="utf-8")
    _make_dir_link(personas / "evilpersona", outside / "evilpersona")

    w = _ws_conn(tmp_path)
    try:
        from klanker.migrate import project_personas
        project_personas(w.conn, ws_dir, node="nodeA")
        rows = w.conn.execute(
            "SELECT e, v FROM v_current WHERE e LIKE 'persona:%'").fetchall()
        leaked = [r for r in rows if "evil" in r[0] or "SECRET" in str(r[1])]
        assert not leaked, f"junctioned persona entered datoms: {leaked[:2]}"
    finally:
        w.close()


def test_memory_render_never_deletes_through_junction(tmp_path):
    """A junction inside memory/projection makes rglob-based cleanup unlink
    files in the junction TARGET — arbitrary host file deletion. The cleanup
    must remove the link object and never descend."""
    ws_dir = tmp_path / "ws"
    proj = ws_dir / "memory" / "projection"
    proj.mkdir(parents=True)

    victim_dir = tmp_path / "hostdir"
    victim_dir.mkdir()
    victim = victim_dir / "important.md"
    victim.write_text("do not delete", encoding="utf-8")
    _make_dir_link(proj / "evil", victim_dir)

    w = _ws_conn(tmp_path)
    try:
        from klanker.migrate import render_memory_projection
        render_memory_projection(w.conn, ws_dir)
        assert victim.is_file(), "host file deleted through junction"
        from klanker.linkguard import is_link_or_reparse
        assert not (proj / "evil").exists() or is_link_or_reparse(proj / "evil") is False
    finally:
        w.close()


def test_memory_render_replaces_linked_projection_root(tmp_path):
    """If memory/projection itself is a junction, resolve()-containment
    agrees on both sides and bodies would land in the target dir. The root
    object must be replaced, never followed."""
    victim_dir = tmp_path / "hostdir"
    victim_dir.mkdir()

    ws_dir = tmp_path / "ws"
    memory = ws_dir / "memory"
    memory.mkdir(parents=True)
    proj = memory / "projection"
    _make_dir_link(proj, victim_dir)

    w = _ws_conn(tmp_path)
    try:
        # seed one mem datom so the render has something to write
        from agents_store.ingest import ingest
        ms = int(time.time() * 1000)
        entity = "mem:notes/x"
        ingest(w.conn, "proj@nodeA:mem:notes/x", 1, f"{ms:013d}.00000.nodeA", [
            (entity, "mem:file", "notes/x.md", True),
            (entity, "mem:text", "synced body", True),
        ])
        from klanker.migrate import render_memory_projection
        render_memory_projection(w.conn, ws_dir)
        assert not any(victim_dir.iterdir()),             "memory body written into junction target host dir"
        from klanker.linkguard import is_link_or_reparse
        assert proj.is_dir() and not is_link_or_reparse(proj)
    finally:
        w.close()

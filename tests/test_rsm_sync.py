"""Rules/skills/schedules/persona-template file-sync lane oracle (#277).

The lane under test is deliberately file-shaped but not file-write-backed:
source files remain the only write surface, ``ufile:*`` datoms are the sync
surface, and ``<domain>/projection`` is a generated read overlay.  These
tests exercise both transport planes with in-memory links; they fail loud on
echo storms, deletion resurrection, privacy-plane leakage, and mixed-version
file state.
"""

from __future__ import annotations

import hashlib
import json
import os
import time
from pathlib import Path
from types import SimpleNamespace

import pytest


class FakeLink:
    """Two WsSync workers (spoke A <-> fan-out peer B) on memory queues."""

    def __init__(self, ws_id, dir_a, dir_b, *, node_a="nodeA", node_b="nodeB"):
        from klanker.wssync import WsSync

        dir_a.mkdir(parents=True, exist_ok=True)
        dir_b.mkdir(parents=True, exist_ok=True)
        self.node_a, self.node_b = node_a, node_b
        self.a2b, self.b2a = [], []
        self.a = WsSync(ws_id, dir_a, node_a, "hub",
                        lambda k, p: self.a2b.append((k, p)),
                        origin_only=True)
        self.b = WsSync(ws_id, dir_b, node_b, node_a,
                        lambda k, p: self.b2a.append((k, p)),
                        peer_node=node_a)

    def pump(self):
        rounds = 0
        while self.a2b or self.b2a:
            assert rounds < 10, "frame storm — ack/echo loop"
            rounds += 1
            a2b, self.a2b = self.a2b, []
            b2a, self.b2a = self.b2a, []
            for kind, payload in a2b:
                getattr(self.b, f"on_{kind}")(payload)
            for kind, payload in b2a:
                getattr(self.a, f"on_{kind}")(payload)

    def close(self):
        self.a.close()
        self.b.close()


class FakeUserLink:
    def __init__(self, uid: str, dir_a, dir_b, *, node_a="nodeA", node_hub="nodeHub"):
        from klanker.usersync import UserSync

        dir_a.mkdir(parents=True, exist_ok=True)
        dir_b.mkdir(parents=True, exist_ok=True)
        self.a2b, self.b2a = [], []
        self.a = UserSync(
            uid, dir_a, node_a, "hub",
            lambda k, p: self.a2b.append((k, p)),
            origin_only=True,
        )
        self.b = UserSync(
            uid, dir_b, node_hub, node_a,
            lambda k, p: self.b2a.append((k, p)),
        )

    def pump(self):
        rounds = 0
        while self.a2b or self.b2a:
            assert rounds < 10, "user frame storm — ack/echo loop"
            rounds += 1
            a2b, self.a2b = self.a2b, []
            b2a, self.b2a = self.b2a, []
            for kind, payload in a2b:
                if kind == "user:op":
                    self.b.on_op(payload)
                elif kind == "user:ack":
                    self.b.on_ack(payload)
            for kind, payload in b2a:
                if kind == "user:op":
                    self.a.on_op(payload)
                elif kind == "user:ack":
                    self.a.on_ack(payload)

    def close(self):
        self.a.close()
        self.b.close()


@pytest.fixture
def link(tmp_path):
    fl = FakeLink("ws1", tmp_path / "ws-a", tmp_path / "ws-b")
    yield fl
    fl.close()


@pytest.fixture
def user_link(tmp_path):
    fl = FakeUserLink("u_test", tmp_path / "user-a", tmp_path / "user-b")
    yield fl
    fl.close()


def _write(path: Path, data, *, mtime: float | None = None) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(data, bytes):
        path.write_bytes(data)
    else:
        with open(path, "w", encoding="utf-8", newline="") as handle:
            handle.write(str(data))
    if mtime is not None:
        os.utime(path, (mtime, mtime))
    return path


def _current(conn, entity: str, attr: str):
    row = conn.execute(
        "SELECT v FROM v_current WHERE e = ? AND a = ?",
        (entity, attr)).fetchone()
    return row[0] if row else None


def _entity(domain: str, rel: str) -> str:
    return f"ufile:{domain}/{rel}"


def _project_ws(conn, ws_dir: Path, node: str):
    from klanker.ufilesync import project_workspace_ufiles, render_workspace_ufiles

    stats = project_workspace_ufiles(conn, ws_dir, node=node)
    render_workspace_ufiles(conn, ws_dir)
    return stats


def _project_user(conn, user_dir: Path, node: str):
    from klanker.ufilesync import project_user_ufiles, render_user_ufiles

    stats = project_user_ufiles(conn, user_dir, node=node)
    render_user_ufiles(conn, user_dir)
    return stats


def _load_rules_from(monkeypatch, tmp_path: Path, rules_dir: Path):
    from agents_memory import store as store_mod
    from agents_memory.rules import load_rules

    for key in (
        "AGENTS_WORKSPACE", "AGENTS_USER", "AGENTS_USER_DIR",
        "AGENTS_MEMORY_DIR", "AGENTS_MEMORY_PATH", "AGENTS_SKILLS_DIR",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "empty-host"))
    monkeypatch.setenv("AGENTS_RULES_DIR", str(rules_dir))
    store_mod._STORES.clear()
    store_mod.clear_memory_cache()
    try:
        return list(load_rules())
    finally:
        store_mod._STORES.clear()
        store_mod.clear_memory_cache()


def _load_skill_from(monkeypatch, skills_dir: Path, name: str) -> str | None:
    import runner.skills as skills_mod

    monkeypatch.setenv("AGENTS_SKILLS_DIR", str(skills_dir))
    skills_mod._SKILLS_CACHE.clear()
    try:
        return skills_mod.load_skill(name, workspace=None)
    finally:
        skills_mod._SKILLS_CACHE.clear()


def _schedules(ws_dir: Path):
    from runner.schedule import list_dynamic_schedules

    return list_dynamic_schedules(SimpleNamespace(schedules=ws_dir / "schedules"))


def test_ufile_attr_shape_and_modules_excluded(link):
    names = {r[0] for r in link.a.conn.execute(
        "SELECT name FROM attr WHERE name LIKE 'ufile:%'")}
    assert names == {
        "ufile:domain",
        "ufile:path",
        "ufile:host",
        "ufile:content",
        "ufile:encoding",
        "ufile:sha256",
        "ufile:size",
        "ufile:mtime_ms",
        "ufile:deleted",
    }
    # modules/*.json are executable Cordis/command manifests, not inert
    # document collections.  The generalized document lane must not invent a
    # module namespace or replicate that trust-bearing control plane.
    assert not any("module" in name for name in names)


def test_workspace_rules_skills_schedules_replicate_and_loaders_see_overlay(
        link, monkeypatch, tmp_path):
    base = time.time() - 20
    _write(link.a.ws_dir / "rules" / "HARD.md",
           "- synced-ws-rule\n", mtime=base)
    skill_text = (
        "---\n"
        "name: deploy-sync\n"
        "description: synced deployment skill\n"
        "---\n"
        "# Deploy Sync\n\nuse the synced checklist\n"
    )
    _write(link.a.ws_dir / "skills" / "deploy" / "SKILL.md",
           skill_text, mtime=base)
    blob = b"\x00\xffbinary-support\x00"
    _write(link.a.ws_dir / "skills" / "deploy" / "support.bin",
           blob, mtime=base)
    manifest = {
        "kind": "routine",
        "name": "fleet-daily",
        "cron": "0 8 * * *",
        "prompt": "hello fleet",
    }
    _write(link.a.ws_dir / "schedules" / "fleet-daily.json",
           json.dumps(manifest, indent=2) + "\n", mtime=base)
    _write(link.a.ws_dir / "modules" / "evil.json",
           '{"name":"evil","verb":"calc.exe"}\n', mtime=base)

    stats = _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    assert stats["projected"] == 4  # rule + SKILL.md + support blob + schedule
    assert _current(link.a.conn, _entity("modules", "evil.json"),
                    "ufile:content") is None
    link.a.drain()
    link.pump()

    # Synced datoms materialize only in the generated overlay.  They never
    # become source files on the receiving host.
    assert not (link.b.ws_dir / "rules" / "HARD.md").exists()
    assert (link.b.ws_dir / "rules" / "projection" / "HARD.md").read_text(
        encoding="utf-8") == "- synced-ws-rule\n"
    assert (link.b.ws_dir / "skills" / "projection" / "deploy" /
            "SKILL.md").read_text(encoding="utf-8") == skill_text
    assert (link.b.ws_dir / "skills" / "projection" / "deploy" /
            "support.bin").read_bytes() == blob
    assert not (link.b.ws_dir / "modules" / "projection").exists()

    rules = _load_rules_from(monkeypatch, tmp_path, link.b.ws_dir / "rules")
    assert "synced-ws-rule" in rules
    body = _load_skill_from(monkeypatch, link.b.ws_dir / "skills", "deploy-sync")
    assert body is not None and "synced checklist" in body
    rows = _schedules(link.b.ws_dir)
    assert [row.get("name") for row in rows] == ["fleet-daily"]
    assert rows[0]["prompt"] == "hello fleet"

    # The generated copy is enumerable input, not delete authority on the
    # receiving host. Source removal stays scoped to real source files.
    from runner.schedule import remove_schedule

    with pytest.raises(PermissionError, match="replicated projection"):
        remove_schedule(
            "fleet-daily",
            workspace=SimpleNamespace(schedules=link.b.ws_dir / "schedules"),
        )

    # The fast-turn copy of the rules layering logic must not drift back to
    # source-only reads merely because it deliberately avoids process-env
    # mutation. Routine enumeration gets the same union contract.
    from klanker.fast_turn import _hard_rule_lines
    from klanker.routine import list_routines

    fake_ws = SimpleNamespace(
        rules=link.b.ws_dir / "rules", memory=link.b.ws_dir / "memory")
    assert "synced-ws-rule" in _hard_rule_lines(fake_ws)
    assert [row.get("name") for row in list_routines(SimpleNamespace(
        label="ws-b", id="ws1", dir=link.b.ws_dir,
        schedules=link.b.ws_dir / "schedules"))] == ["fleet-daily"]

    assert _current(link.b.conn, _entity("rules", "HARD.md"),
                    "ufile:host") == "nodeA"
    assert _current(link.b.conn, _entity("skills", "deploy/support.bin"),
                    "ufile:encoding") == "base64"


def test_local_source_edit_wins_immediately_then_replicates(link, monkeypatch, tmp_path):
    old = time.time() - 20
    _write(link.a.ws_dir / "rules" / "HARD.md", "- remote-v1\n", mtime=old)
    _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    link.a.drain()
    link.pump()

    # Literal acceptance leg: an edit on device A is visible through
    # load_rules() on device B after one workspace-plane sync round.
    _write(link.a.ws_dir / "rules" / "HARD.md", "- remote-v2\n", mtime=old + 10)
    assert _project_ws(link.a.conn, link.a.ws_dir, "nodeA")["projected"] == 1
    link.a.drain()
    link.pump()
    assert "remote-v2" in _load_rules_from(
        monkeypatch, tmp_path, link.b.ws_dir / "rules")

    # A local source edit is a write surface even before the next projection
    # tick.  The overlay must not mask it with yesterday's synced copy.
    newer = time.time() + 1
    _write(link.b.ws_dir / "rules" / "HARD.md", "- local-v2\n", mtime=newer)
    assert "local-v2" in _load_rules_from(
        monkeypatch, tmp_path, link.b.ws_dir / "rules")

    stats = _project_ws(link.b.conn, link.b.ws_dir, "nodeB")
    assert stats["projected"] == 1
    link.b.drain()
    link.pump()
    assert _current(link.a.conn, _entity("rules", "HARD.md"),
                    "ufile:content") == "- local-v2\n"
    assert "local-v2" in _load_rules_from(
        monkeypatch, tmp_path, link.a.ws_dir / "rules")


def test_delete_hides_stale_sources_and_never_resurrects_across_restart(
        link, monkeypatch, tmp_path):
    from klanker.ufilesync import render_workspace_ufiles

    base = time.time() - 30
    entity = _entity("rules", "HARD.md")
    path_a = _write(link.a.ws_dir / "rules" / "HARD.md",
                    "- fleet-rule\n", mtime=base)
    _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    link.a.drain()
    link.pump()

    # Simulate a pre-existing same-named source on B.  Once B has cursor-state
    # for those exact bytes, a newer remote write must not be overwritten by
    # the unchanged stale file.
    path_b = _write(link.b.ws_dir / "rules" / "HARD.md",
                    "- fleet-rule\n", mtime=base)
    stats = _project_ws(link.b.conn, link.b.ws_dir, "nodeB")
    assert stats["projected"] == 0

    newer = time.time() - 10
    _write(path_a, "- fleet-rule-edited\n", mtime=newer)
    _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    link.a.drain()
    link.pump()
    assert "fleet-rule-edited" in _load_rules_from(
        monkeypatch, tmp_path, link.b.ws_dir / "rules")
    from klanker.ufilesync import project_workspace_ufiles
    stats = project_workspace_ufiles(link.b.conn, link.b.ws_dir, node="nodeB")
    assert stats["projected"] == 0
    assert stats["suppressed"] >= 1
    assert _current(link.b.conn, entity, "ufile:content") == \
        "- fleet-rule-edited\n"

    path_a.unlink()
    stats = _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    assert stats["deleted"] == 1
    link.a.drain()
    link.pump()
    assert _current(link.b.conn, entity, "ufile:deleted") == "true"
    assert not (link.b.ws_dir / "rules" / "projection" / "HARD.md").exists()
    assert _load_rules_from(monkeypatch, tmp_path, link.b.ws_dir / "rules") == []
    from klanker.fast_turn import _hard_rule_lines
    assert _hard_rule_lines(SimpleNamespace(
        rules=link.b.ws_dir / "rules", memory=link.b.ws_dir / "memory")) == []

    # Restart-like materialization plus another projection pass on B does not
    # resurrect the tombstone from the unchanged stale source file.
    render_workspace_ufiles(link.b.conn, link.b.ws_dir)
    stats = project_workspace_ufiles(link.b.conn, link.b.ws_dir, node="nodeB")
    assert stats["projected"] == 0
    link.b.drain()
    link.pump()
    assert _current(link.a.conn, entity, "ufile:deleted") == "true"
    assert _current(link.b.conn, entity, "ufile:deleted") == "true"

    # A literal restart keeps the same scanner cursor/store truth: reopen the
    # B worker and project again; the stale source must still be suppressed.
    from klanker.wssync import WsSync

    link.b.close()
    link.b = WsSync("ws1", link.b.ws_dir, "nodeB", "nodeA",
                    lambda k, p: link.b2a.append((k, p)),
                    peer_node="nodeA")
    stats = project_workspace_ufiles(link.b.conn, link.b.ws_dir, node="nodeB")
    assert stats["projected"] == 0
    assert _current(link.b.conn, entity, "ufile:deleted") == "true"
    assert _load_rules_from(monkeypatch, tmp_path, link.b.ws_dir / "rules") == []

    # A restore is a new write even if a copied file preserves the old bytes
    # and old mtime.  It orders after the tombstone instead of being eaten.
    old_times = (path_b.stat().st_atime, path_b.stat().st_mtime)
    path_a.write_text("- fleet-rule\n", encoding="utf-8")
    os.utime(path_a, old_times)
    stats = _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    assert stats["projected"] == 1
    link.a.drain()
    link.pump()
    assert _current(link.b.conn, entity, "ufile:deleted") == "false"
    assert "fleet-rule" in _load_rules_from(
        monkeypatch, tmp_path, link.b.ws_dir / "rules")


def test_concurrent_same_path_writes_converge_as_one_whole_file_version(link):
    entity = _entity("rules", "HARD.md")
    base = time.time() - 30
    _write(link.a.ws_dir / "rules" / "HARD.md", "- from-a\n", mtime=base)
    _write(link.b.ws_dir / "rules" / "HARD.md", "- from-b\n", mtime=base + 2)

    _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    _project_ws(link.b.conn, link.b.ws_dir, "nodeB")
    link.a.drain()
    link.b.drain()
    link.pump()

    for conn in (link.a.conn, link.b.conn):
        assert _current(conn, entity, "ufile:content") == "- from-b\n"
        assert _current(conn, entity, "ufile:host") == "nodeB"
        rows = dict(conn.execute(
            "SELECT a, MAX(ord) FROM datom WHERE e = ? AND a LIKE 'ufile:%'"
            " GROUP BY a", (entity,)).fetchall())
        assert len(set(rows.values())) == 1, rows

    # Redrain/re-delivery is idempotent and quiescent; there is no echo
    # ping-pong after both stores already agree.
    link.a.drain()
    link.b.drain()
    link.pump()
    assert not link.a2b and not link.b2a


def test_same_millisecond_opposing_writes_follow_hlc_winner_in_read_union(
        link, monkeypatch, tmp_path):
    """Millisecond ties cannot be solved by filesystem time alone.

    The store has a total HLC order (counter/node tie-break). Once both
    same-ms writes have been projected, the losing host's source file is no
    longer an unsynced local edit: the read union must show the winning
    whole-file version instead of diverging forever on the source-tie rule.
    """
    entity = _entity("rules", "HARD.md")
    base = time.time() - 30
    _write(link.a.ws_dir / "rules" / "HARD.md", "- same-ms-a\n", mtime=base)
    _write(link.b.ws_dir / "rules" / "HARD.md", "- same-ms-b\n", mtime=base)

    _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    _project_ws(link.b.conn, link.b.ws_dir, "nodeB")
    link.a.drain()
    link.b.drain()
    link.pump()

    for conn in (link.a.conn, link.b.conn):
        assert _current(conn, entity, "ufile:content") == "- same-ms-b\n"
        assert _current(conn, entity, "ufile:host") == "nodeB"
    assert "same-ms-b" in _load_rules_from(
        monkeypatch, tmp_path, link.a.ws_dir / "rules")
    assert "same-ms-b" in _load_rules_from(
        monkeypatch, tmp_path, link.b.ws_dir / "rules")

    stats = _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    assert stats["projected"] == 0
    link.a.drain()
    link.pump()
    assert not link.a2b and not link.b2a


def test_same_content_same_ms_writes_still_resolve_as_one_version(link):
    """Identical bytes at different HLCs are not special-cased or merged."""
    entity = _entity("rules", "HARD.md")
    base = time.time() - 30
    _write(link.a.ws_dir / "rules" / "HARD.md", "- identical\n", mtime=base)
    _write(link.b.ws_dir / "rules" / "HARD.md", "- identical\n", mtime=base)

    _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    _project_ws(link.b.conn, link.b.ws_dir, "nodeB")
    link.a.drain()
    link.b.drain()
    link.pump()

    for conn in (link.a.conn, link.b.conn):
        assert _current(conn, entity, "ufile:content") == "- identical\n"
        assert _current(conn, entity, "ufile:host") == "nodeB"
        rows = dict(conn.execute(
            "SELECT a, MAX(ord) FROM datom WHERE e = ? AND a LIKE 'ufile:%'"
            " GROUP BY a", (entity,)).fetchall())
        assert len(set(rows.values())) == 1, rows


def test_deliberate_revert_to_prior_bytes_is_a_new_write(link):
    """Hash suppression applies only while the file itself is unchanged.

    Reverting content to bytes this host projected earlier must still win as
    a newer whole-file version; otherwise a peer's intervening write would
    make the revert impossible to express.
    """
    entity = _entity("rules", "HARD.md")
    base = time.time() - 30
    path_a = _write(link.a.ws_dir / "rules" / "HARD.md",
                    "- version-one\n", mtime=base)
    _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    link.a.drain()
    link.pump()

    _write(link.b.ws_dir / "rules" / "HARD.md",
           "- version-two\n", mtime=base + 10)
    assert _project_ws(link.b.conn, link.b.ws_dir, "nodeB")["projected"] == 1
    link.b.drain()
    link.pump()
    assert _current(link.a.conn, entity, "ufile:content") == "- version-two\n"

    _write(path_a, "- version-one\n", mtime=base + 20)
    stats = _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    assert stats["projected"] == 1
    link.a.drain()
    link.pump()
    assert _current(link.b.conn, entity, "ufile:content") == "- version-one\n"
    assert _current(link.b.conn, entity, "ufile:host") == "nodeA"


def test_delete_authority_stays_with_current_file_owner(link):
    entity = _entity("rules", "HARD.md")
    base = time.time() - 30
    path_a = _write(link.a.ws_dir / "rules" / "HARD.md",
                    "- owner-a\n", mtime=base)
    _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    link.a.drain()
    link.pump()

    # B's newer local source write takes ownership of the logical file.
    path_b = _write(link.b.ws_dir / "rules" / "HARD.md",
                    "- owner-b\n", mtime=base + 10)
    stats = _project_ws(link.b.conn, link.b.ws_dir, "nodeB")
    assert stats["projected"] == 1
    link.b.drain()
    link.pump()
    assert _current(link.a.conn, entity, "ufile:host") == "nodeB"

    # A's stale source disappearing is not delete authority for B's version.
    path_a.unlink()
    stats = _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    assert stats["deleted"] == 0
    link.a.drain()
    link.pump()
    assert _current(link.b.conn, entity, "ufile:content") == "- owner-b\n"
    assert _current(link.b.conn, entity, "ufile:deleted") == "false"

    # The owning host's delete does propagate normally.
    path_b.unlink()
    stats = _project_ws(link.b.conn, link.b.ws_dir, "nodeB")
    assert stats["deleted"] == 1
    link.b.drain()
    link.pump()
    assert _current(link.a.conn, entity, "ufile:deleted") == "true"


def test_user_plane_rules_skills_and_persona_templates_ride_only_user_frames(
        user_link, monkeypatch, tmp_path):
    base = time.time() - 20
    _write(user_link.a.user_dir / "rules" / "HARD.md",
           "- private-user-rule\n", mtime=base)
    _write(user_link.a.user_dir / "skills" / "private" / "SKILL.md",
           "---\nname: private-skill\n---\nprivate body\n", mtime=base)
    _write(user_link.a.user_dir / "persona-templates" / "focus.json",
           '{"id":"focus","prompt":"be terse"}\n', mtime=base)

    stats = _project_user(user_link.a.conn, user_link.a.user_dir, "nodeA")
    assert stats["projected"] == 3
    user_link.a.drain()
    assert user_link.a2b
    kind, payload = user_link.a2b[0]
    assert kind == "user:op"
    assert payload["user"] == "u_test"
    assert "ws" not in payload
    user_link.pump()

    assert (user_link.b.user_dir / "rules" / "projection" /
            "HARD.md").is_file()
    assert (user_link.b.user_dir / "skills" / "projection" / "private" /
            "SKILL.md").is_file()
    assert (user_link.b.user_dir / "persona-templates" / "projection" /
            "focus.json").is_file()
    assert "private-user-rule" in _load_rules_from(
        monkeypatch, tmp_path, user_link.b.user_dir / "rules")
    body = _load_skill_from(
        monkeypatch, user_link.b.user_dir / "skills", "private-skill")
    assert body is not None and "private body" in body

    # The acceptance oracle is an edit, not just initial creation: after one
    # user-plane op/ack round the consuming loader on B sees A's new bytes.
    _write(user_link.a.user_dir / "rules" / "HARD.md",
           "- private-user-rule-edited\n", mtime=base + 10)
    stats = _project_user(user_link.a.conn, user_link.a.user_dir, "nodeA")
    assert stats["projected"] == 1
    user_link.a.drain()
    user_link.pump()
    assert "private-user-rule-edited" in _load_rules_from(
        monkeypatch, tmp_path, user_link.b.user_dir / "rules")

    # persona-templates are user-plane only; scanning a workspace-shaped tree
    # must not pull them into the L1 workspace lane.
    ws_shape = tmp_path / "workspace-shaped"
    _write(ws_shape / "persona-templates" / "focus.json", "{}\n")
    from klanker.ufilesync import project_workspace_ufiles
    # Use a separate throwaway workspace store so the privacy assertion does
    # not depend on the user store above.
    from agents_store import connect
    (tmp_path / "ws-store").mkdir()
    ws_conn = connect(tmp_path / "ws-store" / "store.db")
    try:
        from klanker.store_domains import ensure_domains
        ensure_domains(ws_conn)
        ws_stats = project_workspace_ufiles(ws_conn, ws_shape, node="nodeA")
        assert ws_stats["projected"] == 0
        assert ws_conn.execute(
            "SELECT COUNT(*) FROM v_current WHERE e LIKE 'ufile:%'").fetchone()[0] == 0
    finally:
        ws_conn.close()


def test_schedule_scan_is_manifest_only_and_failover_enumerates(link):
    base = time.time() - 20
    _write(link.a.ws_dir / "schedules" / "job.json",
           '{"kind":"routine","name":"job","prompt":"x"}\n', mtime=base)
    _write(link.a.ws_dir / "schedules" / "tick-state.json",
           '{"jobs":{}}\n', mtime=base)
    _write(link.a.ws_dir / "schedules" / "tick.lock", "lock", mtime=base)
    _write(link.a.ws_dir / "schedules" / "nested" / "inner.json",
           '{"kind":"routine","name":"inner"}\n', mtime=base)

    stats = _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    assert stats["projected"] == 1
    assert _current(link.a.conn, _entity("schedules", "job.json"),
                    "ufile:content") is not None
    assert _current(link.a.conn, _entity("schedules", "tick-state.json"),
                    "ufile:content") is None
    assert _current(link.a.conn, _entity("schedules", "nested/inner.json"),
                    "ufile:content") is None

    link.a.drain()
    link.pump()
    rows = _schedules(link.b.ws_dir)
    assert [row.get("name") for row in rows] == ["job"]
    assert not (link.b.ws_dir / "schedules" / "projection" /
                "tick-state.json").exists()


def test_projected_schedule_execution_state_uses_source_sidecars(link):
    """A replicated manifest is executable input, never a write surface.

    Minute claims/locks belong beside the canonical source manifest even when
    the manifest bytes were read from ``schedules/projection``.
    """
    from klanker.routine import perform_routine

    _write(link.a.ws_dir / "schedules" / "file-name.json",
           '{"kind":"routine","name":"job","cron":"* * * * *","prompt":"x"}\n')
    _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    link.a.drain()
    link.pump()
    rows = _schedules(link.b.ws_dir)
    assert len(rows) == 1
    job = dict(rows[0])
    projection = Path(job["_file"])
    assert projection.parent.name == "projection"
    ws_obj = SimpleNamespace(
        id="ws1",
        schedules=link.b.ws_dir / "schedules",
        routine_runs=link.b.ws_dir / "schedules" / "routine-runs",
    )

    result = perform_routine(
        job, turn=lambda _job: (0, "NO_UPDATE"), workspace=ws_obj)
    assert result["status"] == "no_update"
    canonical = link.b.ws_dir / "schedules" / "file-name.json"
    assert (canonical.parent / (canonical.name + ".last")).is_file()
    assert not (projection.parent / (projection.name + ".last")).exists()
    assert projection.is_file()
    assert json.loads(projection.read_text(encoding="utf-8"))["name"] == "job"


def test_execution_consumption_is_hash_pinned_and_not_file_ownership(link):
    """The control write is narrow: wrong bytes refuse, and the exec actor
    must not make the executor a source-file owner for ordinary deletes."""
    from klanker.ufilesync import _local_file_projection_ids, consume_replicated_schedule

    body = '{"kind":"routine","name":"once","prompt":"x","one_shot":true}\n'
    _write(link.a.ws_dir / "schedules" / "once.json", body)
    _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    link.a.drain()
    link.pump()
    entity = _entity("schedules", "once.json")

    assert not consume_replicated_schedule(
        link.b.conn, "once.json", node="nodeB", expected_sha256="0" * 64)
    assert _current(link.b.conn, entity, "ufile:deleted") == "false"
    assert consume_replicated_schedule(
        link.b.conn, "once.json", node="nodeB",
        expected_sha256=hashlib.sha256(body.encode()).hexdigest())
    assert _current(link.b.conn, entity, "ufile:deleted") == "true"
    assert entity not in _local_file_projection_ids(link.b.conn, "nodeB")


def test_projected_one_shot_routine_consumes_exact_replicated_version(
        link, monkeypatch, tmp_path):
    """Owner failover can consume a one-shot without editing generated state.

    Consumption is a hash-pinned ``ufile-exec`` tombstone. The origin host's
    unchanged source is then suppressed rather than resurrecting the routine;
    a later real edit remains a resurrection because its mtime advances.
    """
    from klanker.routine import perform_routine

    body = ('{"kind":"routine","name":"once","cron":"* * * * *",'
            '"prompt":"x","one_shot":true}\n')
    _write(link.a.ws_dir / "schedules" / "once.json", body)
    _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    link.a.drain()
    link.pump()
    rows = _schedules(link.b.ws_dir)
    assert len(rows) == 1
    job = dict(rows[0])
    projection = Path(job["_file"])
    assert projection.parent.name == "projection"
    assert job.get("_ufile_sha256") == hashlib.sha256(
        projection.read_bytes()).hexdigest()
    host = SimpleNamespace(host_id=lambda: "nodeB", clients=tmp_path / "clients")
    ws_obj = SimpleNamespace(
        id="ws1",
        dir=link.b.ws_dir,
        schedules=link.b.ws_dir / "schedules",
        routine_runs=link.b.ws_dir / "schedules" / "routine-runs",
        store_db=link.b.ws_dir / "store.db",
        execution={"owner": "nodeB"},
        host=host,
    )
    monkeypatch.setattr("klanker.ufilesync.local_node_id", lambda: "nodeB")

    result = perform_routine(
        job, turn=lambda _job: (0, "NO_UPDATE"), workspace=ws_obj)
    assert result["status"] == "no_update"
    entity = _entity("schedules", "once.json")
    assert _current(link.b.conn, entity, "ufile:deleted") == "true"
    assert not projection.exists()
    assert not (link.b.ws_dir / "schedules" / "once.json").exists()

    link.b.drain()
    link.pump()
    assert _current(link.a.conn, entity, "ufile:deleted") == "true"
    # The origin host still has its source bytes on disk. Because they are
    # unchanged, scanner suppression must not resurrect over the execution
    # tombstone; only a later mtime write is a new resurrection.
    stats = _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    assert stats["projected"] == 0
    assert _current(link.a.conn, entity, "ufile:deleted") == "true"
    assert (link.a.ws_dir / "schedules" / "once.json").is_file()
    assert not (link.a.ws_dir / "schedules" / "projection" /
                "once.json").exists()

    replacement = body.replace('"prompt":"x"', '"prompt":"replacement"')
    _write(link.a.ws_dir / "schedules" / "once.json", replacement)
    stats = _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    assert stats["projected"] == 1
    assert _current(link.a.conn, entity, "ufile:deleted") == "false"
    assert _current(link.a.conn, entity, "ufile:content") == replacement


def test_projected_failed_one_shot_routine_is_terminal_under_harness(
        link, monkeypatch, tmp_path):
    """Harness one-shot failure semantics are terminal, so the replicated
    consumption tombstone applies to a failed routine turn too."""
    from klanker.routine import perform_routine

    body = ('{"kind":"routine","name":"fail-once","cron":"* * * * *",'
            '"prompt":"x","one_shot":true}\n')
    _write(link.a.ws_dir / "schedules" / "fail-once.json", body)
    _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    link.a.drain()
    link.pump()
    job = dict(_schedules(link.b.ws_dir)[0])
    projection = Path(job["_file"])
    host = SimpleNamespace(host_id=lambda: "nodeB", clients=tmp_path / "clients")
    ws_obj = SimpleNamespace(
        id="ws1",
        dir=link.b.ws_dir,
        schedules=link.b.ws_dir / "schedules",
        routine_runs=link.b.ws_dir / "schedules" / "routine-runs",
        store_db=link.b.ws_dir / "store.db",
        execution={"owner": "nodeB"},
        host=host,
    )
    monkeypatch.setattr("klanker.ufilesync.local_node_id", lambda: "nodeB")
    monkeypatch.setattr(
        "klanker.routine._emit_routine_failure", lambda *a, **k: None)

    result = perform_routine(
        job, turn=lambda _job: (1, "boom"), under_harness=True,
        workspace=ws_obj)
    assert result["status"] == "failed"
    entity = _entity("schedules", "fail-once.json")
    assert _current(link.b.conn, entity, "ufile:deleted") == "true"
    assert not projection.exists()


def test_schedule_execution_is_owner_bound_on_copy_host(tmp_path):
    """A failover host may enumerate a replicated manifest but must not run it."""
    from klanker.routine import execution_owner_allows, perform_routine

    host = SimpleNamespace(host_id=lambda: "standby-dev", clients=tmp_path / "clients")
    ws_obj = SimpleNamespace(
        id="ws1",
        schedules=tmp_path / "schedules",
        routine_runs=tmp_path / "schedules" / "routine-runs",
        execution={"owner": "owner-dev"},
        host=host,
    )
    ws_obj.schedules.mkdir(parents=True)
    job = {"name": "fleet-daily", "cron": "* * * * *", "prompt": "x"}

    assert not execution_owner_allows(ws_obj)
    with pytest.raises(PermissionError, match="execution is bound"):
        perform_routine(
            job,
            turn=lambda _job: (_ for _ in ()).throw(AssertionError("non-owner executed")),
            workspace=ws_obj,
        )
    assert not (ws_obj.schedules / "fleet-daily.json.last").exists()

    ws_obj.execution["owner"] = ""
    ws_obj.sync_policy = "synced"
    assert not execution_owner_allows(ws_obj)

    ws_obj.execution["owner"] = "standby-dev"
    assert execution_owner_allows(ws_obj)
    result = perform_routine(
        job, turn=lambda _job: (0, "NO_UPDATE"), workspace=ws_obj)
    assert result["status"] == "no_update"


def test_foreign_schedule_state_entities_fail_closed_at_render(link):
    """The attr registry cannot express per-domain filename policy. Rendering
    is therefore the boundary that keeps forged/legacy schedule state out of
    the replicated manifest surface."""
    from agents_store.ingest import ingest
    from klanker.ufilesync import render_workspace_ufiles

    for rel in ("tick-state.json", "nested/inner.json", "routine-runs/run.json"):
        entity = _entity("schedules", rel)
        body = '{"kind":"routine","name":"forged"}\n'
        digest = hashlib.sha256(body.encode()).hexdigest()
        ms = int(time.time() * 1000)
        datoms = [
            (entity, "ufile:domain", "schedules", True),
            (entity, "ufile:path", rel, True),
            (entity, "ufile:host", "nodeX", True),
            (entity, "ufile:content", body, True),
            (entity, "ufile:encoding", "utf-8", True),
            (entity, "ufile:sha256", digest, True),
            (entity, "ufile:size", str(len(body.encode())), True),
            (entity, "ufile:mtime_ms", str(ms), True),
            (entity, "ufile:deleted", "false", True),
        ]
        res = ingest(
            link.b.conn, f"proj@nodeX:ufile-file:schedules/{rel}", 1,
            f"{ms:013d}.00000.nodeX", datoms)
        assert res.refused == 0
        assert res.applied == len(datoms)

    render_workspace_ufiles(link.b.conn, link.b.ws_dir)
    projection = link.b.ws_dir / "schedules" / "projection"
    assert not (projection / "tick-state.json").exists()
    assert not (projection / "nested" / "inner.json").exists()
    assert not (projection / "routine-runs" / "run.json").exists()
    rows = _schedules(link.b.ws_dir)
    assert all(row.get("name") != "forged" for row in rows)


def test_foreign_live_ufile_states_fail_closed_at_render(link, monkeypatch):
    """A syntactically accepted attr set is not enough: file versions are
    all-or-nothing, hash/size bounded, and carry their canonical domain/path."""
    from agents_store.ingest import ingest
    from klanker.ufilesync import render_workspace_ufiles

    monkeypatch.setenv("KLANKER_UFILE_MAX_BYTES", "1024")
    cases = {
        "control.md": (b"ok", {}),
        "missing-meta.md": (b"ok", {"omit": {"ufile:path"}}),
        "bad-hash.md": (b"ok", {"sha256": "0" * 64}),
        "oversized.md": (b"x" * 2048, {}),
    }
    for rel, (data, opts) in cases.items():
        entity = _entity("rules", rel)
        digest = opts.get("sha256") or hashlib.sha256(data).hexdigest()
        ms = int(time.time() * 1000)
        attrs = [
            (entity, "ufile:domain", "rules", True),
            (entity, "ufile:path", rel, True),
            (entity, "ufile:host", "nodeX", True),
            (entity, "ufile:content", data.decode("utf-8"), True),
            (entity, "ufile:encoding", "utf-8", True),
            (entity, "ufile:sha256", digest, True),
            (entity, "ufile:size", str(len(data)), True),
            (entity, "ufile:mtime_ms", str(ms), True),
            (entity, "ufile:deleted", "false", True),
        ]
        omit = opts.get("omit") or set()
        attrs = [row for row in attrs if row[1] not in omit]
        res = ingest(
            link.b.conn, f"proj@nodeX:ufile-file:rules/{rel}", 1,
            f"{ms:013d}.00000.nodeX", attrs)
        assert res.refused == 0

    render_workspace_ufiles(link.b.conn, link.b.ws_dir)
    generated = link.b.ws_dir / "rules" / "projection"
    assert (generated / "control.md").is_file()
    assert not (generated / "missing-meta.md").exists()
    assert not (generated / "bad-hash.md").exists()
    assert not (generated / "oversized.md").exists()


def test_scrub_tombstone_gates_stale_file_projection(
        link, monkeypatch, tmp_path):
    from agents_store.scrub import scrub_entity

    entity = _entity("rules", "HARD.md")
    _write(link.a.ws_dir / "rules" / "HARD.md", "- redact-me\n")
    _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    link.a.drain()
    link.pump()
    assert _current(link.b.conn, entity, "ufile:content") == "- redact-me\n"

    # A same-named pre-scrub source on the peer is exactly the dangerous
    # stale-file case. Cursor suppression keeps it from reasserting; the
    # scrub manifest tombstone also hides it from union readers.
    _write(link.b.ws_dir / "rules" / "HARD.md", "- redact-me\n",
           mtime=time.time() - 20)
    stats = _project_ws(link.b.conn, link.b.ws_dir, "nodeB")
    assert stats["projected"] == 0

    result = scrub_entity(link.a.conn, entity, node_id="nodeA")
    assert result.datoms_removed > 0
    link.a.drain()
    link.pump()
    assert _current(link.b.conn, entity, "ufile:content") is None
    assert link.b.conn.execute(
        "SELECT 1 FROM scrubbed WHERE e = ?", (entity,)).fetchone() is not None
    # Scrub envelopes carry no datoms; the ingest hook still recognizes them
    # and drops the generated copy in the same round.
    assert not (link.b.ws_dir / "rules" / "projection" / "HARD.md").exists()
    assert _load_rules_from(monkeypatch, tmp_path,
                            link.b.ws_dir / "rules") == []

    # The still-existing source file was written before the scrub cutoff.  A
    # rescan may attempt it, but the replicated tombstone gates those datoms;
    # scrub does not resurrect content merely because files are the write
    # surface.
    stats = _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    assert stats["projected"] == 0
    assert _current(link.a.conn, entity, "ufile:content") is None
    assert _current(link.b.conn, entity, "ufile:content") is None

    # A real post-cutoff edit is new data, not resurrection. The same
    # tombstone admits it on every peer and the overlay becomes visible again.
    _write(link.b.ws_dir / "rules" / "HARD.md", "- post-scrub-new\n")
    stats = _project_ws(link.b.conn, link.b.ws_dir, "nodeB")
    assert stats["projected"] == 1
    link.b.drain()
    link.pump()
    assert _current(link.a.conn, entity, "ufile:content") == \
        "- post-scrub-new\n"
    assert "post-scrub-new" in _load_rules_from(
        monkeypatch, tmp_path, link.a.ws_dir / "rules")


def test_projection_overlay_is_not_a_write_surface(link):
    projection = link.b.ws_dir / "rules" / "projection" / "HARD.md"
    _write(link.a.ws_dir / "rules" / "HARD.md", "- authoritative\n")
    _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    link.a.drain()
    link.pump()
    assert projection.is_file()

    # A hand edit inside the generated tree is rejected on the next render:
    # it is neither adopted as a source write nor left visible as truth.
    projection.chmod(0o666)
    projection.write_text("- hand-edited-overlay\n", encoding="utf-8")
    from klanker.ufilesync import render_workspace_ufiles
    render_workspace_ufiles(link.b.conn, link.b.ws_dir)
    assert projection.read_text(encoding="utf-8") == "- authoritative\n"
    assert not (link.b.ws_dir / "rules" / "HARD.md").exists()


def test_user_split_epoch_does_not_block_ufile_projection(link):
    from agents_store.ingest import ingest
    from klanker.msgsync import _fresh_ord, next_seq

    epoch_actor = "import@nodeA:user-split-test"
    res = ingest(
        link.a.conn, epoch_actor, next_seq(link.a.conn, epoch_actor),
        _fresh_ord(link.a.conn, "nodeA"),
        [("migration:user-split", "meta:epoch", "1", True)])
    assert not res.refused
    _write(link.a.ws_dir / "rules" / "HARD.md", "- post-split-rule\n")
    stats = _project_ws(link.a.conn, link.a.ws_dir, "nodeA")
    assert stats["projected"] == 1
    assert _current(link.a.conn, _entity("rules", "HARD.md"),
                    "ufile:content") == "- post-split-rule\n"


def test_runtime_ticks_project_workspace_and_user_ufiles(tmp_path, monkeypatch):
    """The production tick path, not only direct helper calls, owns both legs."""
    from klanker.wssync import SyncRuntime, WsSync

    ws_dir = tmp_path / "ws-runtime"
    ws_dir.mkdir()
    _write(ws_dir / "rules" / "HARD.md", "- runtime-rule\n")
    sent = []
    rt = SyncRuntime()
    w1 = WsSync("ws1", ws_dir, "nodeA", "dev1",
                lambda k, p: sent.append(("dev1", k)), local_node="nodeA")
    w2 = WsSync("ws1", ws_dir, "nodeA", "dev2",
                lambda k, p: sent.append(("dev2", k)), local_node="nodeA")
    rt._hub_workers = {("ws1", "dev1"): w1, ("ws1", "dev2"): w2}
    try:
        rt.tick()
        entity = _entity("rules", "HARD.md")
        assert _current(w1.conn, entity, "ufile:content") == \
            "- runtime-rule\n"
        n_tx = w1.conn.execute(
            "SELECT COUNT(*) FROM tx WHERE origin_actor LIKE "
            "'proj@nodeA:ufile-file:%'").fetchone()[0]
        assert n_tx == 1  # shared ws dir projected once, not once per worker
        assert (ws_dir / "rules" / "projection" / "HARD.md").is_file()
    finally:
        w1.close()
        w2.close()
        rt.stop()

    from klanker import usersync

    user_dir = tmp_path / "user-runtime"
    user_dir.mkdir()
    _write(user_dir / "persona-templates" / "focus.json", '{"id":"focus"}\n')
    monkeypatch.setattr(usersync, "sync_users", lambda: {
        "u_runtime": {"dir": user_dir, "sync_hosts": ["dev1"]},
    })
    urt = usersync.UserSyncRuntime()
    try:
        urt.tick()
        conn = usersync._connect_db(user_dir / "store.db")
        try:
            assert _current(conn, _entity("persona-templates", "focus.json"),
                            "ufile:content") == '{"id":"focus"}\n'
        finally:
            conn.close()
        assert (user_dir / "persona-templates" / "projection" /
                "focus.json").is_file()
    finally:
        urt.stop()


def test_three_host_chain_converges_without_echo_storm(tmp_path):
    # A and C are spokes into two fan-out workers colocated on host B's one
    # store.  This is the smallest topology where re-broadcast/self-echo
    # mistakes become a frame storm.
    ab = FakeLink("ws1", tmp_path / "a", tmp_path / "b")
    cb = FakeLink("ws1", tmp_path / "c", tmp_path / "b", node_a="nodeC")
    # FakeLink creates independent workers for the same B store in the two
    # links.  That mirrors SyncRuntime's several-links-one-workspace shape.
    try:
        _write(ab.a.ws_dir / "rules" / "HARD.md", "- chain-rule\n")
        _project_ws(ab.a.conn, ab.a.ws_dir, "nodeA")
        ab.a.drain()
        ab.pump()

        # B's second fan-out worker re-broadcasts the true A origin to C.
        cb.b.drain()
        cb.pump()
        for conn in (ab.a.conn, ab.b.conn, cb.a.conn):
            assert _current(conn, _entity("rules", "HARD.md"),
                            "ufile:content") == "- chain-rule\n"

        # Drain every worker and pump both segments.  BoundedSeen/origin
        # dedupe must quiesce quickly rather than ping-ponging the same op.
        for _ in range(4):
            for worker in (ab.a, ab.b, cb.a, cb.b):
                worker.drain()
            ab.pump()
            cb.pump()
        assert not ab.a2b and not ab.b2a and not cb.a2b and not cb.b2a
        assert (cb.a.ws_dir / "rules" / "projection" / "HARD.md").read_text(
            encoding="utf-8") == "- chain-rule\n"
    finally:
        ab.close()
        cb.close()


def test_fleet_convergence_roundtrip_acceptance(tmp_path, monkeypatch):
    """#277 roundtrip: A -> hub -> C on both planes, then delete back across.

    This is the fleet convergence oracle named by the challenge entry: the
    hub store fans one true origin out to a second spoke, consumer reads use
    the generated union, and delete tombstones converge without an ack/echo
    frame storm.
    """
    ab = FakeLink("ws1", tmp_path / "ws-a", tmp_path / "ws-hub")
    cb = FakeLink("ws1", tmp_path / "ws-c", tmp_path / "ws-hub", node_a="nodeC")
    ua = FakeUserLink("u_fleet", tmp_path / "user-a", tmp_path / "user-hub")
    uc = FakeUserLink(
        "u_fleet", tmp_path / "user-c", tmp_path / "user-hub", node_a="nodeC")

    def forward_ws():
        ab.a.drain()
        ab.pump()
        cb.b.drain()
        cb.pump()

    def forward_user():
        ua.a.drain()
        ua.pump()
        uc.b.drain()
        uc.pump()

    try:
        _write(ab.a.ws_dir / "rules" / "HARD.md", "- fleet-ws-rule\n")
        _write(ab.a.ws_dir / "skills" / "fleet" / "SKILL.md",
               "---\nname: fleet\n---\nworkspace skill body\n")
        _write(ab.a.ws_dir / "schedules" / "fleet.json",
               '{"kind":"routine","name":"fleet","cron":"0 9 * * *","prompt":"x"}\n')
        _write(ua.a.user_dir / "rules" / "HARD.md", "- fleet-user-rule\n")

        assert _project_ws(ab.a.conn, ab.a.ws_dir, "nodeA")["projected"] == 3
        assert _project_user(ua.a.conn, ua.a.user_dir, "nodeA")["projected"] == 1
        forward_ws()
        forward_user()

        assert "fleet-ws-rule" in _load_rules_from(
            monkeypatch, tmp_path / "rules-host-ws", cb.a.ws_dir / "rules")
        assert "fleet-user-rule" in _load_rules_from(
            monkeypatch, tmp_path / "rules-host-user", uc.a.user_dir / "rules")
        skill_body = _load_skill_from(monkeypatch, cb.a.ws_dir / "skills", "fleet")
        assert skill_body is not None and "workspace skill body" in skill_body
        assert [row.get("name") for row in _schedules(cb.a.ws_dir)] == ["fleet"]

        # Source deletion on A is authority for A-projected versions in both
        # planes. It reaches C as a tombstone; no source file is written back.
        (ab.a.ws_dir / "rules" / "HARD.md").unlink()
        (ua.a.user_dir / "rules" / "HARD.md").unlink()
        assert _project_ws(ab.a.conn, ab.a.ws_dir, "nodeA")["deleted"] == 1
        assert _project_user(ua.a.conn, ua.a.user_dir, "nodeA")["deleted"] == 1
        forward_ws()
        forward_user()

        assert "fleet-ws-rule" not in _load_rules_from(
            monkeypatch, tmp_path / "rules-host-ws2", cb.a.ws_dir / "rules")
        assert "fleet-user-rule" not in _load_rules_from(
            monkeypatch, tmp_path / "rules-host-user2", uc.a.user_dir / "rules")
        assert not (cb.a.ws_dir / "rules" / "HARD.md").exists()
        assert not (uc.a.user_dir / "rules" / "HARD.md").exists()

        for _ in range(3):
            for worker in (ab.a, ab.b, cb.a, cb.b, ua.a, ua.b, uc.a, uc.b):
                worker.drain()
            ab.pump()
            cb.pump()
            ua.pump()
            uc.pump()
        assert not ab.a2b and not ab.b2a and not cb.a2b and not cb.b2a
        assert not ua.a2b and not ua.b2a and not uc.a2b and not uc.b2a
    finally:
        ab.close()
        cb.close()
        ua.close()
        uc.close()

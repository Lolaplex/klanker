"""Workspace notes in the folders that once held personal memory reach the own devices."""
from __future__ import annotations

import threading
import time
from types import SimpleNamespace

import pytest
from agents_store import connect
from agents_workspace import Host

from klanker import peers
from klanker.migrate import WORKSPACE_NOTES, current_rows, render_memory_projection
from klanker.store_domains import ensure_domains
from klanker.usermigrate import _matches_split_path, project_workspace_memory, run_auto_user_split
from klanker.wssync import SyncRuntime

from test_usermigrate import _legacy_workspace, _replicate


def _write(ws, rel: str, text: str) -> None:
    path = ws.memory / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _tick(host, ws) -> dict:
    conn = connect(ws.store_db)
    try:
        ensure_domains(conn)
        return project_workspace_memory(conn, host, ws, node=str(host.host_id()))
    finally:
        conn.close()


@pytest.fixture
def devices(tmp_path):
    """Two devices of one person; the personal notes moved out of the workspace."""
    a = Host.open(tmp_path / "a")
    ws = _legacy_workspace(a, "w1")
    assert run_auto_user_split(a)["w1"]["status"] == "migrated"
    b = Host.open(tmp_path / "b")
    other = b.create("w1")

    def sync() -> dict[str, str]:
        _tick(a, ws)
        _replicate(ws.store_db, other.store_db)
        conn = connect(other.store_db)
        try:
            render_memory_projection(conn, other.dir)
        finally:
            conn.close()
        root = other.memory / "projection"
        return {p.relative_to(root).as_posix(): p.read_text(encoding="utf-8")
                for p in root.rglob("*.md")}

    return a, ws, b, other, sync


def test_a_new_note_in_a_folder_reaches_the_other_device_and_survives_its_restart(devices):
    a, ws, b, other, sync = devices
    _write(ws, "notes/office.md", "# Office\nroom 12\n")
    assert "room 12" in sync()["notes/office.md"]
    run_auto_user_split(b)
    run_auto_user_split(a)
    assert "room 12" in sync()["notes/office.md"]
    _write(ws, "notes/office.md", "# Office\nroom 14\n")
    assert "room 14" in sync()["notes/office.md"]
    (ws.memory / "notes" / "office.md").unlink()
    assert "notes/office.md" not in sync()


def test_an_old_personal_note_does_not_come_back(devices):
    a, ws, _b, _other, sync = devices
    _write(ws, "notes/n1.md", "# Note\n")            # was personal and moved out
    _write(ws, "USER.md", "# User\n\nName: Test\n")  # is always personal
    _write(ws, "staging/captured.md", "raw\n")
    uid = a.owner_user_id(create=False)
    private = a.users_dir / uid / "memory" / "concepts" / "diary.md"
    private.parent.mkdir(parents=True, exist_ok=True)
    private.write_text("private\n", encoding="utf-8")
    _write(ws, "concepts/diary.md", "private\n")     # a copy of a personal note
    assert set(sync()) == {"team-conventions.md"}


def test_a_note_keeps_syncing_when_a_personal_note_gets_the_same_name(devices):
    a, ws, _b, _other, sync = devices
    _write(ws, "notes/todo.md", "one\n")
    assert "one" in sync()["notes/todo.md"]
    private = a.users_dir / a.owner_user_id(create=False) / "memory" / "notes" / "todo.md"
    private.parent.mkdir(parents=True, exist_ok=True)
    private.write_text("mine\n", encoding="utf-8")
    _write(ws, "notes/todo.md", "two\n")
    assert "two" in sync()["notes/todo.md"]


def test_a_note_in_a_new_workspace_survives_the_first_restart(tmp_path):
    host = Host.open(tmp_path / "a")
    host.create("home")
    run_auto_user_split(host)
    time.sleep(0.01)
    ws = host.create("fresh")
    _write(ws, "projects/roof.md", "tiles\n")
    _tick(host, ws)
    run_auto_user_split(host)
    _tick(host, ws)
    conn = connect(ws.store_db)
    try:
        texts = [v for _e, a, v in current_rows(conn, "mem:") if a == "mem:text"]
    finally:
        conn.close()
    assert texts == ["tiles\n"]


def test_a_person_gets_the_note_of_my_other_device_under_its_own_name(devices):
    a, ws, b, other, sync = devices
    _write(ws, "notes/office.md", "room 12\n")
    sync()
    state = peers.collect_state(b, other)
    assert state["memory"]["notes/office.md"] == "room 12\n"
    assert not [path for path in state["memory"] if path.startswith("workspace")]


def test_the_sync_service_itself_carries_the_note(devices, monkeypatch):
    a, ws, _b, _other, _sync = devices
    monkeypatch.setenv("AGENTS_HOST_DIR", str(a.dir))
    _write(ws, "notes/office.md", "room 12\n")
    conn = connect(ws.store_db, check_same_thread=False)
    try:
        ensure_domains(conn)
        worker = SimpleNamespace(
            _db=threading.RLock(), conn=conn, ws_dir=ws.dir, ws_id="w1", local_node=str(a.host_id()))
        SyncRuntime._project_msgs(SimpleNamespace(), worker)
    finally:
        conn.close()
    assert "room 12" in (ws.memory / "projection" / "notes" / "office.md").read_text(encoding="utf-8")


def test_a_device_with_an_older_klanker_does_not_remove_the_note():
    """It removes every stored note whose path looks personal, for all devices."""
    assert _matches_split_path("notes/office.md")
    assert not _matches_split_path(WORKSPACE_NOTES + "notes/office.md")

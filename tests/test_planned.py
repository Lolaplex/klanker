"""One list for reminders, routines and watches: read, change, delete, add."""

import json
from datetime import datetime, timezone
from pathlib import Path

import pytest
from agents_workspace import Host

from klanker import planned, remind, routine


@pytest.fixture
def home(tmp_path):
    host = Host.from_env()
    ws = host.create("home")
    host.set_home_workspace(ws.id)
    return ws


def _names():
    return [row["name"] for row in planned.rows()]


def _made_elsewhere(ws, name):
    """The entry as another computer sees it: only the synced copy, no source."""
    from agents_store.db import connect

    from klanker.ufilesync import project_workspace_ufiles, render_workspace_ufiles

    conn = connect(ws.store_db)
    try:
        project_workspace_ufiles(conn, Path(ws.dir), node="other")
        (Path(ws.schedules) / f"{name}.json").unlink()
        (Path(ws.dir) / "ufile_cursors.json").unlink(missing_ok=True)
        render_workspace_ufiles(conn, Path(ws.dir))
    finally:
        conn.close()


def test_every_kind_is_in_one_list_with_its_next_time(home):
    planned.add({"type": "remind", "text": "drink tea", "cron": "0 8 * * *", "timezone": "Europe/Berlin"})
    planned.add({"type": "do", "text": "write the briefing", "cron": "0 6 * * 1", "timezone": "UTC"})
    rows = {row["type"]: row for row in planned.rows()}
    assert rows["reminder"]["text"] == "drink tea" and rows["reminder"]["workspace"] == home.id
    assert rows["routine"]["scope"] == "user"
    due = datetime.fromisoformat(rows["routine"]["next_run"])
    assert (due.weekday(), due.hour, due.minute) == (0, 6, 0) and due > datetime.now(timezone.utc)


def test_a_change_keeps_everything_else(home):
    made = planned.add({"type": "do", "name": "brief", "text": "old", "cron": "0 6 * * *", "timezone": "UTC"})
    before = routine.load_routine("brief", scope="user")
    row = planned.change(made["name"], {"cron": "30 7 * * *"})
    after = routine.load_routine("brief", scope="user")
    assert row["cron"] == after["cron"] == "30 7 * * *" and "T07:30" in row["next_run"]
    assert {k: v for k, v in after.items() if k != "cron"} == {k: v for k, v in before.items() if k != "cron"}


def test_a_changed_reminder_says_the_new_text(home):
    planned.add({"type": "remind", "name": "tea", "text": "drink tea", "cron": "0 8 * * *"})
    planned.change("tea", {"text": "it's time for coffee"})
    job = json.loads((Path(home.schedules) / "tea.json").read_text(encoding="utf-8"))
    import shlex

    argv = shlex.split(job["verb"])
    assert argv[argv.index("--body") + 1] == "it's time for coffee"


def test_a_paused_entry_has_no_next_time_and_can_go_on(home):
    planned.add({"type": "remind", "name": "tea", "text": "tea", "cron": "0 8 * * *"})
    assert planned.change("tea", {"paused": True})["next_run"] == ""
    assert planned.change("tea", {"paused": False})["next_run"]


def test_an_entry_from_another_computer_can_be_deleted(home):
    planned.add({"type": "remind", "name": "tea", "text": "tea", "cron": "0 8 * * *"})
    _made_elsewhere(home, "tea")
    assert _names() == ["tea"]
    assert planned.remove("tea")["text"] == "tea"
    assert _names() == []


def test_an_entry_from_another_computer_can_be_changed(home):
    planned.add({"type": "do", "name": "check", "text": "old", "cron": "0 8 * * *", "workspace": home.id})
    _made_elsewhere(home, "check")
    planned.change("check", {"text": "new"})
    assert [row["text"] for row in planned.rows()] == ["new"]


def test_the_same_name_does_not_replace_an_entry(home):
    first = planned.add({"type": "remind", "text": "tea", "cron": "0 8 * * *"})
    second = planned.add({"type": "remind", "text": "tea", "cron": "0 9 * * *"})
    assert first["name"] != second["name"] and len(_names()) == 2


@pytest.mark.parametrize("fields", [
    {"cron": "0 8 * *"}, {"cron": "0 8 31 2 *"}, {"at": "whenever"}, {"text": " "},
    {"at": "+1h", "cron": "0 8 * * *"}, {"verb": "rm -rf /"}, {"timezone": "Mars/Base"},
])
def test_a_wrong_change_leaves_the_entry_alone(home, fields):
    planned.add({"type": "remind", "name": "tea", "text": "tea", "cron": "0 8 * * *"})
    before = planned.rows()
    with pytest.raises((ValueError, KeyError)):
        planned.change("tea", fields)
    assert planned.rows() == before


def test_a_chat_lists_changes_and_deletes(home, capsys):
    planned.add({"type": "remind", "name": "tea", "text": "tea", "cron": "0 8 * * *"})
    assert remind.main(["change", "tea", "--cron", "0 9 * * *", "--paused", "true"]) == 0
    capsys.readouterr()
    assert remind.main(["list"]) == 0
    row = json.loads(capsys.readouterr().out)[0]
    assert row["cron"] == "0 9 * * *" and row["paused"] is True
    assert remind.main(["remove", "tea"]) == 0 and _names() == []
    assert remind.main(["remove", "tea"]) == 1


def test_the_tools_of_a_chat_reach_the_command():
    pytest.importorskip("runner.cordis_tools")
    from runner import cordis_tools

    from klanker.shim import install_argv_shim

    install_argv_shim()
    argv = cordis_tools._arguments_to_argv({"name": "mcp.schedule.change"}, {"cron": "0 9 * * *", "name": "tea"})
    assert argv == ["tea", "--cron", "0 9 * * *"]


def test_a_workspace_on_one_computer_alone_runs_there(home):
    host = Host.from_env()
    ws = host.update_workspace(home.id, sync_policy="synced", sync_hosts=[host.host_id()], execution={})
    assert routine.execution_owner_allows(ws)
    ws = host.update_workspace(home.id, sync_hosts=[host.host_id(), "another"])
    assert not routine.execution_owner_allows(ws)

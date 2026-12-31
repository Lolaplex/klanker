"""Removing a plugin keeps what it saved, unless the person deletes that too."""
from __future__ import annotations

import json

import pytest
from agents_workspace.secrets import resolve_secret, write_secret

from klanker.mail import vault_key
from test_plugin_home import GUEST, UID, pair  # noqa: F401 - the fixture


def _packaged(computer, plugin_id, ws="own"):
    computer("plugin.install", ws, package=plugin_id)


def _saved(computer, plugin_id, ws="own"):
    return computer.kernel.state_store.snapshot().get(ws, {}).get(plugin_id, {})


def _note(computer, key="note:a", ws="own"):
    computer("state.set", ws, storage_class="synced-store", key=key, plugin_id="notes", value={"id": "a", "text": "hello"})


def test_what_a_removed_plugin_saved_is_there_again(pair):  # noqa: F811
    one, _ = pair
    _packaged(one, "notes")
    _note(one)
    one("plugin.uninstall", plugin_id="notes")
    assert "notes" not in one.rows()
    _packaged(one, "notes")
    assert one("state.get", storage_class="synced-store", key="note:a", plugin_id="notes")["value"]["text"] == "hello"


def test_deleting_the_data_reaches_the_other_computer(pair):  # noqa: F811
    one, two = pair
    _packaged(one, "notes")
    _note(one)
    one("state.set", storage_class="local-ui", key="dev:open", plugin_id="notes", value="a")
    one("state.set", storage_class="synced-store", key="other", plugin_id="water", value=1)
    one.send(two)
    assert _saved(two, "notes")
    one("plugin.uninstall", plugin_id="notes", data=True)
    one.send(two)
    for computer in (one, two):
        assert not _saved(computer, "notes")
        assert "notes" not in computer.rows()
    # Nobody else's rows went.
    assert _saved(one, "water")
    _packaged(one, "notes")
    assert not _saved(one, "notes")
    _note(one)
    assert _saved(one, "notes")["note:a"]["value"]["text"] == "hello"


def test_an_open_window_learns_that_the_rows_are_gone(pair):  # noqa: F811
    one, _ = pair
    _packaged(one, "notes")
    _note(one)
    seen = []
    one.kernel.note_synced_state = lambda ws, rows: seen.append((ws, [(row["key"], row["deleted"]) for row in rows]))
    one("plugin.uninstall", plugin_id="notes", data=True)
    assert seen == [("own", [("note:a", True)])]


def test_a_self_made_plugin_goes_with_all_its_files(pair):  # noqa: F811
    one, two = pair
    folder = one.build("water")
    one.rows()
    one.send(two)
    one("plugin.uninstall", plugin_id="water", data=True)
    assert not [path for path in folder.rglob("*") if path.is_file()]
    one.send(two)
    assert "water" not in two.rows()


def test_a_shared_workspace_loses_only_its_own(pair):  # noqa: F811
    one, _ = pair
    _packaged(one, "notes")
    _note(one)
    _packaged(one, "notes", "team")
    _note(one, "note:team", "team")
    one("plugin.uninstall", "team", plugin_id="notes", data=True)
    assert not _saved(one, "notes", "team")
    assert set(_saved(one, "notes")) == {"note:a"}


def test_mail_and_pictures_and_events_go(pair, monkeypatch):  # noqa: F811
    from agents_calendar.own import Events

    one, _ = pair
    host = one.host
    write_secret(vault_key(UID), json.dumps({"address": "a@example.test"}), host=host, scope="host")
    write_secret("OTHER_KEY", "stays", host=host, scope="host")
    pictures = host.workspace("own").dir / "image-staging"
    pictures.mkdir()
    (pictures / "a.png").write_bytes(b"x")
    team = host.workspace("team").dir / "image-staging"
    team.mkdir()
    base = one.library.base
    Events(base / "calendars").write("a.ics", b"BEGIN:VCALENDAR")
    (base / "calendar-share.json").write_text("{}")

    for plugin_id in ("mail", "image", "calendar"):
        if plugin_id == "calendar" and plugin_id not in {row["id"] for row in one("plugin.list")["available"]}:
            pytest.skip("this environment has no calendar package")
        _packaged(one, plugin_id)
        one("plugin.uninstall", plugin_id=plugin_id)
    assert resolve_secret(vault_key(UID), host=host, scope="host")
    assert pictures.is_dir() and Events(base / "calendars").all()

    for plugin_id in ("mail", "image", "calendar"):
        _packaged(one, plugin_id)
        one("plugin.uninstall", plugin_id=plugin_id, data=True)
    assert not resolve_secret(vault_key(UID), host=host, scope="host")
    assert resolve_secret("OTHER_KEY", host=host, scope="host") == "stays"
    assert not pictures.exists() and team.is_dir()
    assert not Events(base / "calendars").all()
    assert not (base / "calendar-share.json").exists()


def test_klankers_own_apps_can_be_removed_everywhere(pair):  # noqa: F811
    one, two = pair

    def on(computer, ws="own"):
        return {row["id"]: row["enabled"] for row in computer("plugin.list", ws)["built_in"]}

    assert on(one) == {"builtin.meet": True, "builtin.map": True}
    one("plugin.uninstall", plugin_id="builtin.meet")
    assert on(one) == on(one, "team") == {"builtin.meet": False, "builtin.map": True}
    assert "builtin.meet" not in one.rows()
    one.send(two)
    assert on(two)["builtin.meet"] is False
    two("plugin.install", package="builtin.meet")
    assert on(two)["builtin.meet"] is True
    two.send(one)
    assert on(one)["builtin.meet"] is True


def test_only_the_person_deletes_data(pair):  # noqa: F811
    one, _ = pair
    _packaged(one, "notes", "team")
    one.sit()
    answer = one.kernel.invoke(
        {"schema": "abi/v1", "verb": "plugin.uninstall", "scope": {"workspace_id": "team"}, "params": {"plugin_id": "notes", "data": True}, "caller": GUEST},
        transport="inproc",
    )
    assert answer["ok"] is False
    assert "notes" in one.rows("team")

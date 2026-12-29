"""A plugin belongs to a person, on all their computers. In a workspace with
others there is only what somebody put into it."""
from __future__ import annotations

import json
import os
import sys

import pytest
from agents_store.db import connect
from agents_store.ingest import ingest, ops_since
from agents_workspace import Host

from klanker.kernel import Kernel, plugin_home, plugin_server
from klanker.plugincli import new_dir
from klanker.store_domains import ensure_domains
from klanker.ufilesync import project_user_ufiles, project_workspace_ufiles, render_user_ufiles, render_workspace_ufiles

OPERATOR = {"id": "operator", "class": "operator-ui", "grants": ["*"]}
GUEST = {"id": "device:guest", "class": "remote-device", "grants": ["ws:team"]}
UID = "u-person"


class Computer:
    """One of the person's computers with an own and a shared workspace."""

    def __init__(self, folder, name):
        folder.mkdir()
        self.name = name
        self.host = Host(folder)
        self.sit()
        (self.host.users_dir / UID).mkdir(parents=True)
        (self.host.users_dir / UID / "user.json").write_text(json.dumps({"id": UID}))
        self.host.set_owner_user(UID)
        self.host.create("own", label="own")
        self.host.create("team", label="team", sync_policy="shared")
        self.kernel = Kernel(host=self.host, relay_config=None, include_harness_catalog=False, register_core_capabilities=False)
        self.library = plugin_home.person(self.host, create=True)

    def sit(self):
        """What runs now runs on this computer."""
        os.environ["AGENTS_HOST_DIR"] = str(self.host.dir)

    def __call__(self, verb, ws="own", caller=OPERATOR, **params):
        self.sit()
        answer = self.kernel.invoke(
            {"schema": "abi/v1", "verb": verb, "scope": {"workspace_id": ws}, "params": params, "caller": caller},
            transport="inproc",
        )
        assert answer["ok"], answer
        return answer["result"]

    def rows(self, ws="own"):
        return {row["id"]: row for row in self("plugin.list", ws)["plugins"]}

    def agree(self, plugin_id, ws="own"):
        self("plugin.enable", ws, plugin_id=plugin_id, accept=self("plugin.get", ws, plugin_id=plugin_id)["permissions"]["digest"])

    def tools(self, ws="own"):
        self.sit()
        plugin_server.refresh(self.host.workspace(ws))
        path = self.host.dir / "mcp" / f"ws-{ws}.json"
        return set(json.loads(path.read_text())["mcpServers"]) if path.is_file() else set()

    def build(self, plugin_id, program=False, home=None):
        folder = (home or self.library).root / plugin_id
        new_dir(folder, plugin_id, program=program)
        if program:
            manifest = json.loads((folder / "plugin.json").read_text())
            manifest["server"]["command"] = sys.executable
            manifest.pop("agent_tools")
            (folder / "plugin.json").write_text(json.dumps(manifest))
        return folder

    def _plane(self, ws):
        if ws:
            return self.host.workspace(ws).dir, project_workspace_ufiles, render_workspace_ufiles
        return self.library.base, project_user_ufiles, render_user_ufiles

    def send(self, other, ws=""):
        """One round of the sync, as the workers do it."""
        self.sit()
        base, project, _ = self._plane(ws)
        target, _, render = other._plane(ws)
        here, there = connect(base / "store.db"), connect(target / "store.db")
        try:
            ensure_domains(here)
            ensure_domains(there)
            project(here, base, node=self.name)
            here.commit()
            for op in ops_since(here, 0):
                datoms = [(d["e"], d["a"], d["v"], d["added"]) for d in op["datoms"]]
                ingest(there, op["origin_actor"], op["origin_seq"], op["hlc"], datoms)
            there.commit()
            render(there, target)
        finally:
            here.close()
            there.close()


@pytest.fixture
def pair(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_KEYRING", "0")
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "one"))
    return Computer(tmp_path / "one", "one"), Computer(tmp_path / "two", "two")


def test_an_app_is_there_on_the_other_computer_with_what_it_saved(pair):
    one, two = pair
    one.build("water")
    assert one.rows()["water"]["enabled"] is False
    one("plugin.enable", plugin_id="water")
    one("state.set", storage_class="synced-store", key="glasses", plugin_id="water", value=3)
    one.send(two)
    assert two.rows()["water"]["enabled"] is True
    assert two("state.get", storage_class="synced-store", key="glasses", plugin_id="water")["value"] == 3
    two("plugin.disable", plugin_id="water")
    two.send(one)
    assert one.rows()["water"]["enabled"] is False
    two("plugin.uninstall", plugin_id="water")
    assert "water" not in two.rows()
    two.send(one)
    assert "water" not in one.rows()


def test_every_computer_asks_for_itself_before_a_program_runs(pair):
    one, two = pair
    folder = one.build("pc", program=True)
    one.agree("pc")
    assert one.tools() == {"plugin-pc"}
    one.send(two)
    row = two.rows()["pc"]
    assert (row["enabled"], row["waiting"]) == (False, True)
    assert two.tools() == set()
    two.agree("pc")
    assert two.rows()["pc"]["enabled"] is True
    assert two.tools() == {"plugin-pc"}

    # A new program needs a new yes there, and does not switch it off here.
    manifest = json.loads((folder / "plugin.json").read_text())
    (folder / "plugin.json").write_text(json.dumps({**manifest, "version": "2.0.0"}))
    assert one.rows()["pc"]["waiting"] is True
    one.agree("pc")
    one.send(two)
    assert two.rows()["pc"]["waiting"] is True
    assert two.tools() == set()
    two.send(one)
    assert one.rows()["pc"]["enabled"] is True


def test_others_see_only_what_was_put_into_the_workspace(pair):
    one, two = pair
    one.build("water")
    one("plugin.enable", plugin_id="water")
    one("state.set", storage_class="synced-store", key="glasses", plugin_id="water", value=3)
    assert one.rows("team") == {}
    assert "mine" not in one("plugin.list", "team", GUEST)
    assert [row["id"] for row in one("plugin.list", "team")["mine"]] == ["water"]

    one("plugin.share", "team", plugin_id="water", to="workspace")
    assert one.rows("team")["water"]["enabled"] is True
    assert one("plugin.list", "team")["mine"] == []
    one.send(two, "team")
    assert two.rows("team")["water"]["origin"] == "workspace"
    # What the person saved for themselves did not go along.
    answer = one.kernel.invoke({"schema": "abi/v1", "verb": "state.get", "scope": {"workspace_id": "team"}, "caller": OPERATOR,
                                "params": {"storage_class": "synced-store", "key": "glasses", "plugin_id": "water"}}, transport="inproc")
    assert answer["error"]["code"] == "not_found"
    # Somebody there takes it for themselves.
    assert two.rows() == {}
    assert two("plugin.list", "team")["theirs"] == ["water"]
    two("plugin.share", "team", plugin_id="water", to="user")
    assert two.rows()["water"]["enabled"] is True


def test_a_program_in_a_shared_workspace_waits_for_each_person(pair):
    one, two = pair
    one.build("pc", program=True)
    one.agree("pc")
    one("plugin.share", "team", plugin_id="pc", to="workspace")
    assert one.rows("team")["pc"]["waiting"] is True
    assert one.tools("team") == set()
    one.agree("pc", "team")
    assert one.tools("team") == {"plugin-pc"}
    one.send(two, "team")
    assert two.rows("team")["pc"]["waiting"] is True


def test_plugins_from_before_move_to_the_person(pair):
    one, _ = pair
    old = plugin_home.of_workspace(one.host.workspace("own"))
    folder = one.build("water", home=old)
    (folder / "install.json").write_text('{"enabled": true}')
    one.build("draft", home=old)
    row = one.rows()
    assert (row["water"]["origin"], row["water"]["enabled"]) == ("user", True)
    assert not (folder / "plugin.json").exists()
    # Nobody switched this one on yet, so it is still only a folder.
    assert row["draft"]["origin"] == "workspace"


def test_tools_go_when_other_people_join(pair, monkeypatch):
    one, _ = pair
    one.build("pc", program=True)
    one.agree("pc")
    assert one.tools() == {"plugin-pc"}
    monkeypatch.setattr(plugin_home, "is_shared", lambda ws: True)
    assert one.tools() == set()

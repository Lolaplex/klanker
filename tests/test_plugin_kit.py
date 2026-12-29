"""A person has an app built: started from the kit, agreed to, used, changed."""
from __future__ import annotations

import json
import sys

import pytest
from agents_workspace import Host

from klanker.kernel.capabilities import CapabilityRegistry
from klanker.kernel.errors import VerbError
from klanker.kernel.plugins import PluginManager
from klanker.plugincli import new_dir, validate_dir


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    (tmp_path / "host").mkdir()
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    host.create("w", label="w")
    return host.workspace("w")


@pytest.fixture
def manager(workspace):
    manager = PluginManager(workspace.host, CapabilityRegistry())
    manager.list(workspace)  # the table is loaded before the agent builds
    return manager


def _row(manager, workspace, plugin_id):
    return next(row for row in manager.list(workspace)["plugins"] if row["id"] == plugin_id)


def test_a_new_app_shows_up_switched_off(manager, workspace):
    folder = workspace.plugins / "water"
    new_dir(folder, "Water <3")
    assert validate_dir(folder) == []
    assert "Water &lt;3" in (folder / "dist" / "index.html").read_text()
    row = _row(manager, workspace, "water")
    assert (row["name"], row["enabled"], row["packaged"], row["icon"]) == ("Water <3", False, False, "activity")
    manager.enable(workspace, "water")
    assert "state:synced-store" in manager.caller(workspace, "water")["grants"]


def test_its_program_runs_only_as_agreed(manager, workspace):
    folder = workspace.plugins / "pc"
    new_dir(folder, "PC", program=True)
    manifest = json.loads((folder / "plugin.json").read_text())
    manifest["server"]["command"] = sys.executable
    (folder / "plugin.json").write_text(json.dumps(manifest))
    assert validate_dir(folder) == []
    _row(manager, workspace, "pc")

    def computer():
        call = manager._invoker("pc")
        caller = {"id": "person", "class": "cli"}
        answer = call({}, caller, {"workspace_id": workspace.id, "capability_id": "pc.computer"})
        return json.loads(answer["content"][0]["text"])

    def agree():
        manager.enable(workspace, "pc", manager.get(workspace, "pc")["permissions"]["digest"])

    with pytest.raises(VerbError):
        manager.enable(workspace, "pc")
    agree()
    assert computer()["name"]

    program = folder / "server" / "main.py"
    program.write_text(program.read_text().replace('"name": platform.node()', '"name": "changed"'))
    assert _row(manager, workspace, "pc")["changed"] is True
    assert computer()["name"] != "changed"
    agree()
    assert _row(manager, workspace, "pc")["changed"] is False
    assert computer()["name"] == "changed"
    manager.disable(workspace, "pc")


@pytest.mark.parametrize("arg", ["{plugin}/../../mcp.json", "{plugin}/server/../../x.py", "--x={plugin}/server/main.py", "{plugin}"])
def test_a_program_stays_in_its_folder(manager, workspace, arg):
    folder = workspace.plugins / "pc"
    new_dir(folder, program=True)
    manifest = json.loads((folder / "plugin.json").read_text())
    manifest["server"]["args"] = [arg]
    (folder / "plugin.json").write_text(json.dumps(manifest))
    _row(manager, workspace, "pc")
    with pytest.raises(VerbError):
        manager.enable(workspace, "pc", manager.get(workspace, "pc")["permissions"]["digest"])


def _cli(*args):
    from klanker.__main__ import main

    return main(["plugin", *args])


def test_an_agent_builds_saves_and_changes_an_app(manager, workspace, monkeypatch, capsys, tmp_path):
    monkeypatch.setenv("AGENTS_WORKSPACE", workspace.id)
    monkeypatch.setenv("AGENTS_WORKDIR", str(tmp_path / "checkout"))
    draft = tmp_path / "checkout" / "klanker-plugins" / "water"
    assert _cli("new", "--id=water", "--name=Water") == 0
    assert "klanker-plugins/water/dist/app.js" in capsys.readouterr().out
    page = draft / "dist" / "index.html"
    good = page.read_text()
    page.write_text(good + "<button onclick='x()'>")
    assert _cli("save", "--id=water") == 1
    assert draft.is_dir() and not (workspace.plugins / "water").exists()
    page.write_text(good)
    assert _cli("save", "--id=water") == 0
    assert not draft.exists()
    assert _row(manager, workspace, "water")["enabled"] is False
    manager.enable(workspace, "water")

    assert _cli("new", "--id=water", "--name=Water") == 2
    assert _cli("open", "--id=water") == 0
    assert not (draft / "install.json").exists()
    (draft / "dist" / "app.js").write_text("// new")
    assert _cli("save", "--id=water") == 0
    assert (workspace.plugins / "water" / "dist" / "app.js").read_text() == "// new"
    assert _row(manager, workspace, "water")["enabled"] is True


@pytest.mark.parametrize("name", ["Mail App", "../x", "mail"])
def test_a_bad_or_taken_id_is_refused(workspace, monkeypatch, name):
    monkeypatch.setenv("AGENTS_WORKSPACE", workspace.id)
    assert _cli("new", f"--id={name}", "--name=x") == 2


def test_a_broken_app_does_not_hide_the_others(manager, workspace):
    new_dir(workspace.plugins / "good")
    (workspace.plugins / "bad").mkdir()
    (workspace.plugins / "bad" / "plugin.json").write_text('{"id": "bad"}')
    assert _row(manager, workspace, "good")

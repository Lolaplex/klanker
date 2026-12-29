"""The notes plugin: a valid manifest, a real dist, and note records that
converge between two computers through the synced-store lane."""
from __future__ import annotations

import json
import os
from pathlib import Path

import pytest
from agents_store.db import connect
from agents_store.ingest import ingest, ops_since
from agents_workspace import Host

from klanker.kernel import Kernel, plugin_home
from klanker.kernel.plugins import PluginManager
from klanker.store_domains import ensure_domains
from klanker.ufilesync import project_user_ufiles, render_user_ufiles

OPERATOR = {"id": "operator", "class": "operator-ui", "grants": ["*"]}
UID = "u-person"
PLUGIN_ID = "builtin.notes"
FOLDER = Path(__file__).resolve().parent.parent / "src" / "klanker" / "notes_plugin"


def manifest():
    return json.loads((FOLDER / "plugin.json").read_text(encoding="utf-8"))


def test_manifest_validates_against_the_loader():
    row = PluginManager.validate_manifest(manifest())
    assert row["schema"] == "plugin/v1"
    assert row["id"] == PLUGIN_ID
    assert row["name"] == "Notes"
    assert row["trust_tier"] in {"L0", "L1", "L2"}
    assert row["entry"] == "dist/index.html"
    # The whole point of the plugin: its records live in the synced-store lane.
    assert "state:synced-store" in (row.get("needs") or [])
    # A pure window — no server program, no tools of its own.
    assert "server" not in row
    assert row.get("agent_tools") is False
    assert row["contributions"]["tabs"][0]["id"] == "notes"


def test_dist_files_exist_and_reference_the_bridge():
    html = FOLDER / "dist" / "index.html"
    app = FOLDER / "dist" / "app.js"
    assert html.is_file()
    assert app.is_file()
    assert "app.js" in html.read_text(encoding="utf-8")
    source = app.read_text(encoding="utf-8")
    assert "http://" not in source and "https://" not in source  # zero CDN deps
    assert ".save(" in source and ".load(" in source
    # conflict-safe last-saved surface
    assert "updated_at" in source and "last saved" in source


class Computer:
    """One of the person's computers with an own workspace."""

    def __init__(self, folder, name):
        folder.mkdir()
        self.name = name
        self.host = Host(folder)
        self.sit()
        (self.host.users_dir / UID).mkdir(parents=True)
        (self.host.users_dir / UID / "user.json").write_text(json.dumps({"id": UID}))
        self.host.set_owner_user(UID)
        self.host.create("own", label="own")
        self.kernel = Kernel(host=self.host, relay_config=None, include_harness_catalog=False, register_core_capabilities=False)
        self.library = plugin_home.person(self.host, create=True)

    def sit(self):
        os.environ["AGENTS_HOST_DIR"] = str(self.host.dir)

    def __call__(self, verb, ws="own", caller=OPERATOR, **params):
        self.sit()
        answer = self.kernel.invoke(
            {"schema": "abi/v1", "verb": verb, "scope": {"workspace_id": ws}, "params": params, "caller": caller},
            transport="inproc",
        )
        assert answer["ok"], answer
        return answer["result"]

    def install_notes(self):
        files = {
            "plugin.json": (FOLDER / "plugin.json").read_bytes(),
            "dist/index.html": (FOLDER / "dist" / "index.html").read_bytes(),
            "dist/app.js": (FOLDER / "dist" / "app.js").read_bytes(),
        }
        plugin_home.save(self.library, PLUGIN_ID, files)

    def save_note(self, key, value):
        self("state.set", storage_class="synced-store", key=key, plugin_id=PLUGIN_ID, value=value)

    def load_note(self, key):
        return self("state.get", storage_class="synced-store", key=key, plugin_id=PLUGIN_ID)["value"]

    def send(self, other):
        """One round of the user-plane sync, as the workers do it."""
        self.sit()
        here = connect(self.library.base / "store.db")
        there = connect(other.library.base / "store.db")
        try:
            ensure_domains(here)
            ensure_domains(there)
            project_user_ufiles(here, self.library.base, node=self.name)
            here.commit()
            for op in ops_since(here, 0):
                datoms = [(d["e"], d["a"], d["v"], d["added"]) for d in op["datoms"]]
                ingest(there, op["origin_actor"], op["origin_seq"], op["hlc"], datoms)
            there.commit()
            render_user_ufiles(there, other.library.base)
        finally:
            here.close()
            there.close()


@pytest.fixture
def pair(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_KEYRING", "0")
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "one"))
    return Computer(tmp_path / "one", "one"), Computer(tmp_path / "two", "two")


def test_two_hosts_write_different_notes_and_converge(pair):
    one, two = pair
    one.install_notes()
    one("plugin.enable", plugin_id=PLUGIN_ID)

    note_a = {"id": "n-a", "title": "alpha", "text": "# alpha\nfirst", "updated_at": "2026-01-01T10:00:00Z"}
    one.save_note("note:n-a", note_a)

    one.send(two)
    assert two.load_note("note:n-a") == note_a

    # The second computer writes a different note; neither write is lost.
    note_b = {"id": "n-b", "title": "beta", "text": "# beta\nsecond", "updated_at": "2026-01-01T10:01:00Z"}
    two.save_note("note:n-b", note_b)
    two.send(one)
    one.send(two)

    for host in (one, two):
        assert host.load_note("note:n-a") == note_a
        assert host.load_note("note:n-b") == note_b


def test_two_hosts_editing_the_same_note_keep_the_newer_copy(pair):
    one, two = pair
    one.install_notes()
    one("plugin.enable", plugin_id=PLUGIN_ID)
    base = {"id": "n-x", "title": "shared", "text": "v1", "updated_at": "2026-01-01T10:00:00Z"}
    one.save_note("note:n-x", base)
    one.send(two)

    newer = {**base, "text": "v2", "updated_at": "2026-01-01T10:05:00Z"}
    two.save_note("note:n-x", newer)
    two.send(one)
    one.send(two)

    assert one.load_note("note:n-x")["text"] == "v2"
    assert two.load_note("note:n-x")["text"] == "v2"

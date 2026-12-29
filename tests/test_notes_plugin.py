"""The notes plugin: a valid packaged manifest, a real dist, and note
records that converge between two computers through the synced-store lane —
with optimistic-concurrency conflicts enforced loudly, never silent
overwrites."""
from __future__ import annotations

import json
import os
from pathlib import Path

import pytest
from agents_store.db import connect
from agents_store.ingest import ingest, ops_since
from agents_workspace import Host

from klanker.kernel import Kernel, plugin_home
from klanker.kernel import plugin_packages
from klanker.kernel.plugins import PluginManager
from klanker.store_domains import ensure_domains
from klanker.ufilesync import project_user_ufiles, render_user_ufiles

OPERATOR = {"id": "operator", "class": "operator-ui", "grants": ["*"]}
UID = "u-person"
PLUGIN_ID = "notes"
FOLDER = Path(__file__).resolve().parent.parent / "src" / "klanker" / "notes_plugin"


def manifest():
    return json.loads((FOLDER / "plugin.json").read_text(encoding="utf-8"))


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

    def invoke_raw(self, verb, ws="own", caller=OPERATOR, **params):
        self.sit()
        is_plug = caller.get("class") in {"plugin-t1", "plugin-t2"}
        envelope = {"schema": "abi/v1", "verb": verb, "scope": {"workspace_id": ws}, "params": params}
        if is_plug:
            return self.kernel.invoke(envelope, transport="http", transport_caller=caller)
        envelope["caller"] = caller
        return self.kernel.invoke(envelope, transport="inproc")

    def __call__(self, verb, ws="own", caller=OPERATOR, **params):
        answer = self.invoke_raw(verb, ws=ws, caller=caller, **params)
        assert answer["ok"], answer
        return answer["result"]

    def install_notes(self):
        """The real entrypoint path: the installed Python package offers the
        plugin, the abi verbs install and enable it."""
        self("plugin.install", package=PLUGIN_ID)
        self("plugin.enable", plugin_id=PLUGIN_ID)

    def plugin_caller(self):
        """The plugin itself as a caller — what its iframe writes carry."""
        self.sit()
        workspace = self.host.workspace("own")
        return self.kernel.plugins.caller(workspace, PLUGIN_ID)

    def save_note(self, key, value, expected_rev=None, caller=OPERATOR):
        params = {"storage_class": "synced-store", "key": key, "plugin_id": PLUGIN_ID, "value": value}
        if expected_rev is not None:
            params["expected_rev"] = expected_rev
        return self("state.set", caller=caller, **params)

    def read_note(self, key):
        return self("state.get", storage_class="synced-store", key=key, plugin_id=PLUGIN_ID)

    def load_note(self, key):
        return self.read_note(key)["value"]

    def ui_state_notes(self):
        self.sit()
        baseline = self.kernel.hub.baseline_event("ui-state")["data"]
        return baseline.get("own", {}).get(PLUGIN_ID, {})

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


def test_manifest_validates_and_is_packaged(tmp_path, monkeypatch):
    row = PluginManager.validate_manifest(manifest())
    assert row["schema"] == "plugin/v1"
    assert row["id"] == PLUGIN_ID
    assert row["render"] == "iframe-mcp"
    assert row["entry"] == "./dist/index.html"
    # The whole point of the plugin: its records live in the synced-store lane.
    assert "state:synced-store" in (row.get("needs") or [])
    # A pure window — no server program, no tools of its own.
    assert "server" not in row
    assert row.get("agent_tools") is False

    # The real entrypoint: the editable install offers the plugin through the
    # ``klanker.plugins`` entry-point group, and the abi verb path installs it.
    monkeypatch.setenv("AGENTS_KEYRING", "0")
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "one"))
    computer = Computer(tmp_path / "one", "one")
    if PLUGIN_ID not in plugin_packages.packaged():
        listed = computer("plugin.list")
        assert any(offered["id"] == PLUGIN_ID for offered in listed["available"]), listed
    result = computer("plugin.install", package=PLUGIN_ID)
    assert result["installed"] is True and result["plugin_id"] == PLUGIN_ID
    computer("plugin.enable", plugin_id=PLUGIN_ID)
    dist = computer.library.root / PLUGIN_ID / "dist"
    assert (dist / "index.html").is_file()
    assert (dist / "app.js").is_file()
    assert (dist / "app.css").is_file()


def test_dist_files_exist_no_index_record_and_use_expected_rev():
    html = FOLDER / "dist" / "index.html"
    css = FOLDER / "dist" / "app.css"
    app = FOLDER / "dist" / "app.js"
    assert html.is_file()
    assert css.is_file()
    assert app.is_file()

    markup = html.read_text(encoding="utf-8")
    assert "<script>" not in markup and "<style>" not in markup
    assert '<meta http-equiv="Content-Security-Policy"' not in markup

    source = app.read_text(encoding="utf-8")
    assert "http://" not in source and "https://" not in source  # zero CDN deps
    # No single-index record: every note is its own key in the synced lane.
    assert "INDEX_KEY" not in source
    assert '"index"' not in source
    # The bridge contract: list the rows, write with optimistic concurrency,
    # and handle live deltas plus loud conflicts.
    assert "synced.list" in source
    assert "synced.set" in source and "expectedRev" in source
    assert "synced.delta" in source
    assert "conflict" in source


def test_two_hosts_concurrently_create_notes_and_both_survive(pair):
    one, two = pair
    one.install_notes()
    one.send(two)
    # The plugin files and their on-state traveled; host two picks them up.
    two("plugin.list")

    caller_one = one.plugin_caller()
    caller_two = two.plugin_caller()

    # WITHOUT syncing in between, both computers create a note at the same
    # time — the exact split-brain shape of two devices on one desk.
    note_a = {"id": "n-a", "title": "alpha", "text": "# alpha\nfirst", "updated_at": "2026-01-01T10:00:00Z"}
    note_b = {"id": "n-b", "title": "beta", "text": "# beta\nsecond", "updated_at": "2026-01-01T10:01:00Z"}
    assert one.save_note("note:n-a", note_a, expected_rev=0, caller=caller_one)["rev"] == 1
    assert two.save_note("note:n-b", note_b, expected_rev=0, caller=caller_two)["rev"] == 1

    one.send(two)
    two.send(one)

    # Zero data loss: both notes survive on both computers — in the synced
    # store AND in the ui-state baseline the shell renders.
    for host in (one, two):
        assert host.load_note("note:n-a") == note_a
        assert host.load_note("note:n-b") == note_b
        rows = host.ui_state_notes()
        assert rows["note:n-a"]["value"] == note_a
        assert rows["note:n-b"]["value"] == note_b


def test_stale_expected_rev_gets_conflict_and_shell_agent_edits_converge(pair):
    one, two = pair
    one.install_notes()
    one.send(two)
    two("plugin.list")

    sub = one.kernel.subscribe(["ui-state"], cursor=None)
    try:
        assert sub.next_event(timeout_ms=2000)["event"] == "baseline"

        # The shell creates the note.
        shell_v1 = {"id": "n-shared", "title": "shared", "text": "shell draft", "updated_at": "2026-01-01T10:00:00Z"}
        assert one.save_note("note:n-shared", shell_v1, expected_rev=0)["rev"] == 1
        delta = sub.next_event(timeout_ms=2000)
        assert delta["event"] == "delta" and delta["payload"]["rev"] == 1

        # The agent — writing as the plugin itself, like the iframe does —
        # edits the same note on top of rev 1.
        agent_caller = one.plugin_caller()
        agent_v2 = {**shell_v1, "text": "shell draft + agent edit", "updated_at": "2026-01-01T10:05:00Z"}
        assert one.save_note("note:n-shared", agent_v2, expected_rev=1, caller=agent_caller)["rev"] == 2
        delta = sub.next_event(timeout_ms=2000)
        assert delta["event"] == "delta" and delta["topic"] == "ui-state"
        assert delta["payload"]["rev"] == 2
        assert delta["payload"]["value"]["text"] == "shell draft + agent edit"
        assert delta["payload"]["plugin_id"] == PLUGIN_ID

        # The shell still holds rev 1: its stale write MUST conflict loudly,
        # never silently overwrite the agent's edit.
        answer = one.invoke_raw(
            "state.set",
            storage_class="synced-store", key="note:n-shared", plugin_id=PLUGIN_ID,
            value={**shell_v1, "text": "shell overwrite"}, expected_rev=1,
        )
        assert answer["ok"] is False, answer
        error = answer["error"]
        assert error["code"] == "conflict"
        assert error["details"]["actual_rev"] == 2
        # Nothing was overwritten.
        assert one.load_note("note:n-shared")["text"] == "shell draft + agent edit"

        # The shell reloads, merges both texts, and writes against the rev it
        # actually read — the merge commits.
        current = one.read_note("note:n-shared")
        assert current["rev"] == 2
        merged = {
            **current["value"],
            "text": "shell draft + agent edit + shell merge",
            "updated_at": "2026-01-01T10:10:00Z",
        }
        assert one.save_note("note:n-shared", merged, expected_rev=2)["rev"] == 3

        one.send(two)
        two.send(one)
        for host in (one, two):
            row = host.read_note("note:n-shared")
            assert "agent edit" in row["value"]["text"]
            assert "shell merge" in row["value"]["text"]
    finally:
        sub.close()


def test_usersync_state_op_emits_uistate_changed(pair, monkeypatch):
    """A replicated ``state:notes/...`` row on the user plane fans onto the
    local bus as ``uistate.changed`` for the person's own workspace — the
    live row as committed, so a second computer's shell redraws without a
    reload."""
    from klanker import usersync
    from klanker.usersync import UserSync

    one, _two = pair
    one.install_notes()
    note = {"id": "n-sync", "title": "synced", "text": "travels live", "updated_at": "2026-01-01T10:00:00Z"}
    one.save_note("note:n-sync", note, expected_rev=0)

    conn = connect(one.library.base / "store.db")
    try:
        envelopes = ops_since(conn, 0)
    finally:
        conn.close()
    flat = [{"datoms": [d for env in envelopes for d in env.get("datoms", [])]}]
    assert any(
        str(d.get("e", "")).startswith("state:notes/note:n-sync")
        for d in flat[0]["datoms"]
    )

    emitted = []

    def capture(kind, payload=None, *, workspace=""):
        emitted.append((kind, payload or {}, workspace))

    monkeypatch.setattr(usersync, "_emit_local_event", capture)

    one.sit()
    sync = UserSync(UID, one.library.base, "nodeA", "peerB", lambda kind, payload: None, origin_only=True)
    try:
        sync._materialize_hooks(flat)
    finally:
        sync.close()

    hits = [
        (payload, workspace)
        for kind, payload, workspace in emitted
        if kind == "uistate.changed"
    ]
    assert hits, emitted
    payload, workspace = hits[0]
    assert workspace == "own"
    entries = {entry["key"]: entry for entry in payload["entries"]}
    assert entries["note:n-sync"]["value"] == note
    assert entries["note:n-sync"]["rev"] == 1

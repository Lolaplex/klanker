"""Two accounts of one person become one when their computers are paired."""
from __future__ import annotations

import json

import pytest

from klanker.account_merge import merge_notes, settle_merges

KEPT = "u_000000000001"


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    yield host
    from klanker import usersync

    usersync._set_runtime(None)


def _hello(uid):
    return {"owner_user": uid, "owner_did": "did:example:peer",
            "owner_fresh": False}


def _note(host, uid, name, text):
    path = host.users_dir / uid / "memory" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def _pair(host, uid=KEPT):
    from klanker.usersync import converge_owner_hello

    return converge_owner_hello(_hello(uid), side="spoke",
                                peer_device_id="dev-hub")


def test_larger_account_gives_way_and_brings_its_content(host):
    from agents_relay.workspaces import (session_visible_to_uid,
                                         stamp_session_uid)
    from klanker.ownership import (read_workspace_members,
                                   upsert_workspace_member)

    old = host.ensure_owner_user().id
    assert old > KEPT
    _note(host, old, "user.md", "# User\n\n- likes tea\n- lives in Bonn\n")
    _note(host, old, "only-here.md", "from this computer\n")
    ws = host.create("w1")
    stamp_session_uid(ws, "ses_a", old)
    upsert_workspace_member(ws, old, role="owner", status="active")

    out = _pair(host)
    assert (out["action"], out["reason"]) == ("adopted", "accounts-merged")
    assert host.owner_user_id(create=False) == KEPT

    # Nothing arrived from the other computer yet: files wait, chats do not.
    assert settle_merges(host) == []
    assert not (host.users_dir / KEPT / "memory" / "user.md").exists()
    assert session_visible_to_uid(ws, "ses_a", KEPT)
    assert {r["uid"]: r["status"] for r in read_workspace_members(ws)} \
        == {old: "revoked", KEPT: "active"}

    kept = _note(host, KEPT, "user.md", "# User\n\n- likes tea\n- has a dog\n")
    assert settle_merges(host) == [old]
    assert kept.read_text() == \
        "# User\n\n- likes tea\n- has a dog\n- lives in Bonn\n"
    assert (kept.parent / "only-here.md").read_text() == "from this computer\n"
    assert (host.users_dir / old / "memory" / "only-here.md").is_file()
    assert settle_merges(host) == []


def test_smaller_account_stays_until_the_other_side_moved(host):
    from klanker.usersync import owner_identity_conflicts

    host.set_owner_user(KEPT)
    host.ensure_owner_user()
    _note(host, KEPT, "user.md", "mine\n")
    assert _pair(host, "u_ffffffffffff")["action"] == "conflict"
    assert host.owner_user_id(create=False) == KEPT
    assert len(owner_identity_conflicts(host)) == 1

    _pair(host, KEPT)
    assert owner_identity_conflicts(host) == []


def test_a_kept_file_is_never_replaced(host):
    old = host.ensure_owner_user().id
    _note(host, old, "user.md", "x\n")
    for uid, name in ((old, "old"), (KEPT, "kept")):
        path = host.users_dir / uid / "main_client.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"name": name}), encoding="utf-8")
    _pair(host)
    _note(host, KEPT, "other.md", "arrived\n")
    assert settle_merges(host) == [old]
    assert json.loads((host.users_dir / KEPT / "main_client.json").read_text())[
        "name"] == "kept"


def test_merge_notes_keeps_headings_and_adds_only_what_is_new():
    kept = "---\nname: a\n---\n# A\n- one\n\n# B\n- two\n"
    other = "---\nname: z\n---\n# B\n- two\n- three\n\n# C\n- four\n"
    assert merge_notes(kept, other) == (
        "---\nname: a\n---\n# A\n- one\n\n# B\n- two\n- three\n\n# C\n\n- four\n")
    assert merge_notes(kept, kept) == kept

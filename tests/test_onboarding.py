"""First-launch progress: one flag per user, resume, and restart."""
from __future__ import annotations

import json
import os
import shutil
import sqlite3
from pathlib import Path
from unittest.mock import patch

import pytest

from agents_workspace import Host

from klanker import mgmt
from klanker.onboarding import (
    QUESTION_PAGES,
    STEPS,
    OnboardingError,
    advance_record,
    apply_action,
    apply_progress,
    back_record,
    fresh_record,
    mint_user_did,
    read_progress,
    restart_record,
    resume_page,
    resume_step,
    setup_items,
)


class _Handler:
    def __init__(self, path: str, ctx: dict | None = None, body: dict | None = None):
        self.path = path
        self.relay_secret = "sec"
        self._ctx_val = ctx if ctx is not None else {"kind": "admin"}
        self._body = body
        self.error: tuple[int, str] | None = None
        self.json_body: dict | None = None
        self.status: int | None = None

    def _auth_ctx(self) -> dict:
        return self._ctx_val

    def send_error(self, code: int, msg: str = "") -> None:
        self.error = (code, msg)

    def _write_json(self, payload: dict, status: int = 200) -> None:
        self.json_body = payload
        self.status = status

    def _read_json(self):
        return self._body


def _host(tmp_path: Path, name: str = "host") -> Host:
    root = tmp_path / name
    root.mkdir(parents=True, exist_ok=True)
    os.environ["AGENTS_HOST_DIR"] = str(root)
    os.environ.pop("AGENTS_WORKSPACE", None)
    return Host.from_env()


def test_the_first_chat_knows_the_goal_from_setup(tmp_path, monkeypatch):
    from klanker.prompt import build_system_prompt
    from klanker.sensing import probe_host

    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    ws = _host(tmp_path).create("default")
    monkeypatch.setenv("AGENTS_WORKSPACE", ws.id)
    _patch_keys(monkeypatch)
    apply_progress("advance")
    apply_progress("answer", page="name", answers={"name": "Ada"})
    apply_progress("answer", page="goal", answers={"goal": "Learn Spanish,\nplan trips"})
    assert "Learn Spanish, plan trips" in build_system_prompt(probe_host(), ws)
    _host(tmp_path).update_workspace(ws.id, sync_policy="shared")
    assert "Learn Spanish" not in build_system_prompt(probe_host(), ws)


def test_question_pages_are_name_and_goal():
    assert QUESTION_PAGES == ("name", "goal")


def test_advance_back_and_restart_are_pure():
    row = fresh_record("ada")
    assert resume_step(row) == "intro"
    assert back_record(row)["step"] == "intro"
    walked = row
    seen = []
    for _ in range(len(STEPS) - 1):
        walked = advance_record(walked)
        seen.append(walked["step"])
        assert walked["done"] is False
    assert seen == ["questionnaire", "setup", "persona"]
    done = advance_record(walked)
    assert done["done"] is True
    assert done["step"] == "persona"
    assert resume_step(done) is None
    assert advance_record(done)["done"] is True
    reopened = back_record(done)
    assert reopened["done"] is False
    assert reopened["step"] == "persona"
    again = restart_record(done)
    assert again == fresh_record("ada")
    assert resume_step(again) == "intro"


def test_invalid_action_and_user_are_refused():
    with pytest.raises(OnboardingError, match="not valid"):
        apply_progress("nope")
    with pytest.raises(OnboardingError, match="not valid"):
        fresh_record("../ada")


def test_progress_resumes_and_restart_clears_the_flag(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = _host(tmp_path)
    host.create("default")
    assert read_progress()["done"] is False
    assert read_progress()["step"] == "intro"
    owner = host.ensure_owner_user()
    assert read_progress()["user"] == owner.id
    assert owner.id != "local"
    first = apply_progress("advance")
    assert first["step"] == "questionnaire"
    # A new read is the next launch.
    assert read_progress()["step"] == "questionnaire"
    assert resume_step(read_progress()) == "questionnaire"
    apply_progress("advance")
    assert read_progress()["step"] == "setup"
    apply_progress("back")
    assert read_progress()["step"] == "questionnaire"
    for _ in range(3):
        apply_progress("advance")
    done = read_progress()
    assert done["done"] is True
    assert resume_step(done) is None
    restarted = apply_progress("restart")
    assert restarted["done"] is False
    assert restarted["step"] == "intro"
    assert read_progress()["done"] is False


def test_progress_is_canonical_in_user_store_and_legacy_copy_adopts(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "alpha"))
    alpha = _host(tmp_path, "alpha")
    (alpha.users_file()).write_text(json.dumps({"users": {"ada": {"did": ""}}}), encoding="utf-8")
    alpha.create("default")
    alpha.create("other")
    assert read_progress()["user"] == "ada"
    apply_progress("advance")
    apply_progress("advance")
    assert read_progress()["step"] == "setup"

    user_db = alpha.user("ada").store_db
    assert user_db.is_file() and user_db.read_bytes() != b""
    # Workspace/host stores are adoption inputs only; saving progress must not
    # recreate the pre-user-plane mirrors.
    assert not (alpha.dir / "store.db").is_file()
    assert not (alpha.workspaces_dir / "default" / "store.db").is_file()
    assert not (alpha.workspaces_dir / "other" / "store.db").is_file()

    beta_root = tmp_path / "beta"
    (beta_root / "workspaces" / "default").mkdir(parents=True)
    shutil.copy(user_db, beta_root / "workspaces" / "default" / "store.db")
    (beta_root / "users.json").write_text(json.dumps({"users": {"ada": {"did": ""}}}), encoding="utf-8")
    monkeypatch.setenv("AGENTS_HOST_DIR", str(beta_root))
    adopted = read_progress()
    assert adopted["user"] == "ada"
    assert adopted["step"] == "setup"
    assert adopted["done"] is False
    assert (beta_root / "users" / "ada" / "store.db").is_file()


def test_legacy_mirror_with_two_users_adopts_only_the_named_user(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "alpha"))
    alpha = _host(tmp_path, "alpha")
    alpha.create("default")
    apply_progress("advance", user="ada")
    apply_progress("advance", user="bo")
    legacy = alpha.workspaces_dir / "default" / "store.db"
    from klanker.onboarding import _write_raw

    _write_raw(legacy, read_progress(user="ada"))
    _write_raw(legacy, read_progress(user="bo"))
    beta_root = tmp_path / "beta"
    (beta_root / "workspaces" / "default").mkdir(parents=True)
    shutil.copy(legacy, beta_root / "workspaces" / "default" / "store.db")
    monkeypatch.setenv("AGENTS_HOST_DIR", str(beta_root))
    # User-plane owner resolution is deterministic; it does not guess between
    # unrelated legacy identities.
    view = read_progress()
    assert view["ambiguous"] is False
    assert view["user"] not in ("ada", "bo")
    named = read_progress(user="ada")
    assert named["user"] == "ada"
    assert named["step"] == "questionnaire"
    assert (beta_root / "users" / "ada" / "store.db").is_file()
    assert not (beta_root / "users" / "bo" / "store.db").is_file()


def test_many_users_on_the_host_use_first_registry_user_as_owner(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = _host(tmp_path)
    host.users_file().write_text(
        json.dumps({"users": {"ada": {}, "bo": {}}}),
        encoding="utf-8",
    )
    view = read_progress()
    assert view["user"] == "ada"
    assert view["ambiguous"] is False


def test_unknown_workspace_is_refused(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    _host(tmp_path)
    with pytest.raises(OnboardingError, match="not on this host"):
        read_progress(workspace="missing")


def _patch_keys(monkeypatch, did: str = "did:key:z6Mkfresh"):
    """The key tool is a subprocess. Tests do not write key files."""
    calls: list[tuple[list[str], dict]] = []

    def fake_run(cmd, **kwargs):
        import subprocess

        calls.append((list(cmd), dict(kwargs.get("env") or {})))
        verb = cmd[-2]
        minted = any(item[0][-2] == "mint" for item in calls[:-1])
        if verb == "did" and not minted:
            return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="missing")
        if verb in ("did", "mint"):
            return subprocess.CompletedProcess(cmd, 0, stdout=f"{did}\n", stderr="")
        raise AssertionError(cmd)

    monkeypatch.setattr("klanker.onboarding.subprocess.run", fake_run)
    return calls


def test_name_is_required_and_mints_a_did_on_submit(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = _host(tmp_path)
    host.create("default")
    calls = _patch_keys(monkeypatch)
    apply_progress("advance")
    with pytest.raises(OnboardingError, match="Type a name"):
        apply_progress("answer", page="name", answers={"name": "   "})
    assert calls == []
    with pytest.raises(OnboardingError, match="Type a name"):
        apply_progress("skip", page="name")
    assert read_progress()["page"] == "name"
    assert read_progress()["answers"]["did"] == ""
    saved = apply_progress(
        "answer",
        page="name",
        answers={"name": "  Ada  Lovelace  ", "did": "did:key:z6Mkforged"},
    )
    assert saved["page"] == "goal"
    assert saved["answers"]["name"] == "Ada Lovelace"
    assert saved["answers"]["did"] == "did:key:z6Mkfresh"
    assert saved["answers"]["did"] != "did:key:z6Mkforged"
    assert [cmd[-2] for cmd, _env in calls] == ["did", "mint"]
    assert calls[0][0][-4:-1] == ["-m", "agents_keys", "did"]
    assert calls[0][0][-1] == host.ensure_owner_user().id.lower()
    assert calls[0][1]["AGENTS_KEYS_DIR"] == str(host.keys)
    assert read_progress()["page"] == "goal"
    assert resume_page(read_progress()) == "goal"
    apply_progress("back")
    assert read_progress()["page"] == "name"
    again = apply_progress("answer", page="name", answers={"name": "Ada"})
    assert again["answers"]["did"] == "did:key:z6Mkfresh"
    assert again["answers"]["name"] == "Ada"
    assert [cmd[-2] for cmd, _env in calls] == ["did", "mint"]
    empty = apply_progress("answer", page="goal", answers={})
    assert empty["step"] == "setup"
    assert empty["answers"]["goal"] == ""


def test_mint_user_did_reuses_an_existing_key(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = _host(tmp_path)
    calls = _patch_keys(monkeypatch, "did:key:z6Mkreuse")
    assert mint_user_did(host, "Ada") == "did:key:z6Mkreuse"
    assert calls[0][0][-1] == "ada"
    assert mint_user_did(host, "Ada") == "did:key:z6Mkreuse"
    assert [cmd[-2] for cmd, _env in calls] == ["did", "mint", "did"]
    with pytest.raises(OnboardingError, match="not valid for a key"):
        mint_user_did(host, "a" * 60)


def test_skip_paths_persist_and_resume_the_open_page(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = _host(tmp_path)
    host.create("default")
    host.create("other")
    _patch_keys(monkeypatch)
    apply_progress("advance", user="ada")
    apply_progress("answer", user="ada", page="name", answers={"name": "Ada"})
    assert resume_page(read_progress(user="ada")) == "goal"
    apply_progress("back", user="ada")
    assert read_progress(user="ada")["page"] == "name"
    apply_progress("answer", user="ada", page="name", answers={"name": "Ada"})
    done = apply_progress("skip", user="ada", page="goal")
    assert done["step"] == "setup"
    assert done["answers"]["goal"] == ""
    assert done["answers"]["name"] == "Ada"
    assert done["answers"]["vocation"] == []
    assert done["answers"]["interests"] == []
    assert resume_step(done) == "setup"
    assert resume_page(done) is None
    canonical = host.user("ada").store_db
    assert canonical.is_file()
    assert not (host.workspaces_dir / "other" / "store.db").is_file()
    beta_root = tmp_path / "beta"
    (beta_root / "workspaces" / "default").mkdir(parents=True)
    shutil.copy(canonical, beta_root / "workspaces" / "default" / "store.db")
    monkeypatch.setenv("AGENTS_HOST_DIR", str(beta_root))
    adopted = read_progress(user="ada")
    assert adopted["step"] == "setup"
    assert adopted["answers"]["name"] == "Ada"
    assert adopted["answers"]["did"] == "did:key:z6Mkfresh"
    assert adopted["answered"] == ["name", "goal"]
    restarted = apply_progress("restart", user="ada")
    assert restarted["step"] == "intro"
    assert restarted["page"] == "name"
    assert restarted["answers"]["name"] == ""
    assert restarted["answers"]["did"] == ""


def test_legacy_interests_page_loads_as_goal_and_preserves_answers(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = _host(tmp_path)
    host.create("default")
    read_progress(user="ada")
    path = host.user("ada").store_db
    from klanker.onboarding import ONBOARDING_ATTR, _write_raw

    seed = fresh_record("ada")
    seed["step"] = "questionnaire"
    seed["answered"] = ["name"]
    _write_raw(path, seed)
    legacy = dict(seed)
    legacy["page"] = "interests"
    legacy["answered"] = ["name", "vocation", "interests"]
    legacy["answers"] = {
        "name": "Ada",
        "did": "",
        "vocation": "build, research",
        "vocation_text": "tools",
        "interests": ["code", "research"],
        "interests_text": "maps",
        "goal": "",
    }
    payload = json.dumps(legacy, sort_keys=True, separators=(",", ":"))
    from agents_store.contracts import Change
    from agents_store.db import connect
    from agents_store.store import Store

    conn = connect(path)
    try:
        Store(conn, "legacy-node").transact(
            [Change(e="user:ada", a=ONBOARDING_ATTR, v=payload)],
            wrapper="store",
            note="legacy record",
        )
    finally:
        conn.close()

    view = read_progress(user="ada")
    assert view["page"] == "goal"
    assert resume_page(view) == "goal"
    assert view["answered"] == ["name", "goal"]
    assert view["answers"]["vocation"] == "build, research"
    assert view["answers"]["vocation_text"] == "tools"
    assert view["answers"]["interests"] == ["code", "research"]
    assert view["answers"]["interests_text"] == "maps"


def test_answer_refuses_a_closed_page(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    _host(tmp_path)
    _patch_keys(monkeypatch)
    with pytest.raises(OnboardingError, match="not open"):
        apply_progress("answer", page="name", answers={"name": "Ada"})
    apply_progress("advance")
    with pytest.raises(OnboardingError, match="not open"):
        apply_progress("answer", page="goal", answers={"goal": "later"})
    apply_progress("answer", page="name", answers={"name": "Ada"})
    with pytest.raises(OnboardingError, match="not open"):
        apply_progress("answer", page="vocation", answers={"vocation": ["pilot"]})


def test_name_submit_fills_user_plane_profile_never_workspace_memory(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = _host(tmp_path)
    host.create("default")
    host.create("lab")
    _patch_keys(monkeypatch)
    apply_progress("advance")
    apply_progress("answer", page="name", answers={"name": "Ada"}, workspace="default")
    owner = host.ensure_owner_user()
    profile = owner.user_md.read_text(encoding="utf-8")
    assert "- Name: Ada" in profile
    assert not (host.workspace("default").memory / "USER.md").exists()
    # The user plane is orthogonal to workspaces: a later answer updates the
    # one canonical profile, not per-workspace mirrors.
    apply_progress("restart")
    apply_progress("advance")
    apply_progress("answer", page="name", answers={"name": "Bo"})
    who = owner.user_md.read_text(encoding="utf-8").split("## Who", 1)[1]
    assert "- Name: Bo" in who
    assert "- Name: Ada" not in who
    for ws_id in ("default", "lab"):
        assert not (host.workspace(ws_id).memory / "USER.md").exists()


def test_name_submit_binds_did_to_first_party_records(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = _host(tmp_path)
    host.create("default")
    host.users_file().write_text(
        json.dumps(
            {
                "users": {
                    "u_local": {"id": "u_local", "aliases": ["local:user", "web:web"]},
                    "u_http": {"id": "u_http", "aliases": ["http:me"]},
                    "u_tg": {"id": "u_tg", "aliases": ["telegram:12345"]},
                    "u_dlg": {"id": "u_dlg", "aliases": ["delegate:dlg_1"]},
                }
            }
        ),
        encoding="utf-8",
    )
    _patch_keys(monkeypatch, did="did:key:z6Mkop")
    apply_progress("advance")
    apply_progress("answer", page="name", answers={"name": "Ada"})
    users = json.loads(host.users_file().read_text(encoding="utf-8"))["users"]
    # First-party fragments are provably the operator — they take the DID.
    assert users["u_local"]["did"] == "did:key:z6Mkop"
    assert users["u_http"]["did"] == "did:key:z6Mkop"
    # Foreign-channel and agent records stay unclaimed until a real bind.
    assert users["u_tg"].get("did") in (None, "")
    assert users["u_dlg"].get("did") in (None, "")
    owner = host.ensure_owner_user()
    who = owner.user_md.read_text(encoding="utf-8").split("## Who", 1)[1]
    assert "- Name: Ada" in who
    assert "- DID: did:key:z6Mkop" in who
    assert not (host.workspace("default").memory / "USER.md").exists()


def test_channels_row_lists_aliases_already_bound_under_the_did(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = _host(tmp_path)
    host.create("default")
    host.users_file().write_text(
        json.dumps(
            {
                "users": {
                    "u_op": {"id": "u_op", "aliases": ["local:user"], "did": "did:key:z6Mkop"},
                    "u_tg": {"id": "u_tg", "aliases": ["telegram:42", "discord:7"], "did": "did:key:z6Mkop"},
                    "u_other": {"id": "u_other", "aliases": ["telegram:99"], "did": "did:key:z6Mkother"},
                }
            }
        ),
        encoding="utf-8",
    )
    _patch_keys(monkeypatch, did="did:key:z6Mkop")
    apply_progress("advance")
    apply_progress("answer", page="name", answers={"name": "Ada"})
    owner = host.ensure_owner_user()
    who = owner.user_md.read_text(encoding="utf-8").split("## Who", 1)[1]
    assert "- Channels: discord:7, telegram:42" in who
    assert "telegram:99" not in who
    assert not (host.workspace("default").memory / "USER.md").exists()


def test_backfill_folds_stored_identity_into_blank_user_plane_rows(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = _host(tmp_path)
    host.create("default")
    _patch_keys(monkeypatch, did="did:key:z6Mkop")
    apply_progress("advance")
    apply_progress("answer", page="name", answers={"name": "Ada"})
    apply_progress("advance", user="bo")
    apply_progress("answer", user="bo", page="name", answers={"name": "Bo"})
    owner = host.ensure_owner_user()
    bo = host.user("bo")
    # Pre-fold install: the stored answers exist but the Who rows are blank
    # or manually edited inside the user plane.
    owner.user_md.write_text("# Agent profile\n\n## Who\n\n- Name:\n- DID:\n", encoding="utf-8")
    bo.user_md.write_text("# Agent profile\n\n## Who\n\n- Name: Manual\n", encoding="utf-8")
    from klanker.onboarding import backfill_profile_identity

    assert backfill_profile_identity(host) == 2
    who = owner.user_md.read_text(encoding="utf-8").split("## Who", 1)[1]
    assert "- Name: Ada" in who
    assert "- DID: did:key:z6Mkop" in who
    # An existing non-blank row is never overwritten by a backfill.
    manual = bo.user_md.read_text(encoding="utf-8").split("## Who", 1)[1]
    assert "- Name: Manual" in manual
    assert "- Name: Bo" not in manual
    assert not (host.workspace("default").memory / "USER.md").exists()


def test_route_round_trip_and_device_token_denied(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = _host(tmp_path)
    host.create("default")
    with patch("agents_relay.http_adapter._check_secret", return_value=True):
        got = _Handler("/v1/onboarding")
        assert mgmt._dispatch(got, "GET") is True
        assert got.json_body["step"] == "intro"
        assert got.json_body["done"] is False
        posted = _Handler("/v1/onboarding", body={"action": "advance", "workspace": "default"})
        assert mgmt._dispatch(posted, "POST") is True
        assert posted.json_body["step"] == "questionnaire"
        monkeypatch.setattr("klanker.onboarding.mint_user_did", lambda *_args, **_kwargs: "did:key:z6Mkroute")
        named = _Handler(
            "/v1/onboarding",
            body={"action": "answer", "page": "name", "answers": {"name": "Ada"}, "workspace": "default"},
        )
        assert mgmt._dispatch(named, "POST") is True
        assert named.json_body["page"] == "goal"
        assert named.json_body["answers"]["name"] == "Ada"
        assert named.json_body["answers"]["did"] == "did:key:z6Mkroute"
        bad = _Handler("/v1/onboarding", body={"action": "nope"})
        assert mgmt._dispatch(bad, "POST") is True
        assert bad.error[0] == 400
        denied = _Handler("/v1/onboarding", ctx={"kind": "device", "role": "client"})
        assert mgmt._dispatch(denied, "GET") is True
        assert denied.error[0] == 403


def _setup_row(page: str = "model") -> dict:
    row = fresh_record("ada")
    row["step"] = "setup"
    row["page"] = "goal"
    row["setup_page"] = page
    if page == "host":
        row["setup"] = {"provider": "echo", "provider_model": "", "host_place": ""}
        row["setup_answered"] = ["model"]
    return row


def test_setup_advance_and_model_skip_hand_off_to_persona():
    row = _setup_row()
    advanced = advance_record(row)
    assert advanced["step"] == "persona"
    skipped = apply_action(row, "skip", page="model")
    assert skipped["step"] == "persona"
    assert skipped["setup_page"] == "model"
    assert skipped["setup_answered"] == ["model"]
    assert skipped["setup"]["provider"] == ""
    done = advance_record(advanced)
    assert done["done"] is True
    assert done["step"] == "persona"


def test_model_page_requires_a_provider_and_drops_a_key():
    row = _setup_row()
    with pytest.raises(OnboardingError, match="Choose a provider."):
        apply_action(row, "answer", page="model", answers={"provider": "  "})
    with pytest.raises(OnboardingError, match="Choose a provider."):
        apply_action(row, "answer", page="model", answers={"provider": "../echo"})
    saved = apply_action(
        row,
        "answer",
        page="model",
        answers={"provider": " echo.remote ", "provider_model": " small ", "key": "secret-value"},
    )
    assert saved["step"] == "setup"
    assert saved["setup_page"] == "host"
    assert saved["setup"]["provider"] == "echo.remote"
    assert saved["setup"]["provider_model"] == "small"
    assert "key" not in saved["setup"]
    assert saved["setup_answered"] == ["model"]


def test_host_place_is_optional_and_back_returns_to_the_model():
    row = _setup_row("host")
    skipped = apply_action(row, "skip", page="host")
    assert skipped["setup_page"] == "agents"
    assert skipped["setup"]["host_place"] == ""
    assert skipped["setup"]["provider"] == "echo"
    chosen = apply_action(row, "answer", page="host", answers={"host_place": "remote", "host_url": "https://remote.example"})
    assert chosen["setup_page"] == "agents"
    assert chosen["setup"]["host_place"] == "remote"
    assert chosen["setup"]["host_url"] == "https://remote.example"
    assert back_record(row)["setup_page"] == "model"
    assert back_record(_setup_row())["step"] == "questionnaire"
    with pytest.raises(OnboardingError, match="Choose local or remote."):
        apply_action(row, "answer", page="host", answers={"host_place": "cloud"})


def test_agents_page_stores_nothing_and_finishes_setup():
    row = _setup_row("host")
    row["setup_page"] = "agents"
    row["setup_answered"] = ["model", "host"]
    skipped = apply_action(row, "skip", page="agents")
    assert skipped["step"] == "persona"
    assert skipped["setup_answered"] == ["model", "host", "agents"]
    answered = apply_action(row, "answer", page="agents", answers={})
    assert answered["step"] == "persona"
    # The review page owns no fields — the stored setup is untouched.
    assert answered["setup"]["provider"] == "echo"
    assert answered["setup"]["provider_model"] == ""
    assert answered["setup"]["host_place"] == ""


def test_setup_choice_resumes_after_a_later_read(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = _host(tmp_path)
    host.create("default")
    apply_progress("advance")
    apply_progress("advance")
    saved = apply_progress("answer", page="model", answers={"provider": "echo", "provider_model": ""})
    assert saved["setup_page"] == "host"
    assert read_progress()["setup"]["provider"] == "echo"
    assert read_progress()["setup_page"] == "host"
    next_page = apply_progress("skip", page="host")
    assert next_page["setup_page"] == "agents"
    done = apply_progress("skip", page="agents")
    assert done["step"] == "persona"
    assert read_progress()["setup"]["host_place"] == ""
    assert read_progress()["setup"]["provider"] == "echo"


def test_an_old_setup_record_without_setup_fields_still_opens():
    row = {
        "v": 1,
        "done": False,
        "step": "setup",
        "user": "ada",
        "page": "goal",
        "answered": [],
    }
    backed = back_record(row)
    assert backed["step"] == "questionnaire"
    assert backed["setup_page"] == "model"
    assert backed["setup"]["provider"] == ""
    assert backed["setup"]["host_place"] == ""


def test_setup_items_reports_real_host_capabilities_and_route(tmp_path, monkeypatch):
    monkeypatch.delenv("KLANKER_STT_PROVIDER", raising=False)
    monkeypatch.delenv("KLANKER_TTS_PROVIDER", raising=False)
    monkeypatch.delenv("AGENTS_EUREKA_URL", raising=False)
    monkeypatch.setenv("GROQ_API_KEY", "gsk_test")
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = _host(tmp_path)
    host.create("default")
    host.mcp_json.write_text(json.dumps({"servers": {"docs": {}, "browser": {}}}), encoding="utf-8")

    class _FakeCfg:
        telegram_bot_token = "123:abc"
        discord_bot_token = ""

    monkeypatch.setattr("klanker.onboarding._relay_cfg", lambda: _FakeCfg())
    monkeypatch.setattr(
        "klanker.onboarding._provider_rows",
        lambda: [
            {"name": "openai", "kind": "openai", "key_configured": True},
            {"name": "acp.devin", "kind": "acp-agent", "key_configured": False},
        ],
    )
    out = setup_items(workspace="default", record={"setup_answered": ["host"]})
    rows = {r["id"]: r for g in out["groups"] for r in g["rows"]}
    assert rows["llm"]["configured"] is True
    assert rows["llm"]["page"] == "model"
    assert rows["llm"]["required"] is True
    assert rows["stt"]["configured"] is True
    assert rows["tts"]["configured"] is True
    assert rows["mcp"]["configured"] is True
    assert rows["mcp"]["detail"] == "2 MCP servers (browser, docs)"
    assert rows["host"]["configured"] is True
    assert rows["telegram"]["configured"] is True
    assert rows["discord"]["configured"] is False

    with patch("agents_relay.http_adapter._check_secret", return_value=True):
        got = _Handler("/v1/onboarding/setup-items")
        assert mgmt._dispatch(got, "GET") is True
        assert got.status == 200
        assert any(g["title"] == "Channels" for g in got.json_body["groups"])
        denied = _Handler("/v1/onboarding/setup-items", ctx={"kind": "device", "role": "client"})
        assert mgmt._dispatch(denied, "GET") is True
        assert denied.error[0] == 403

"""First-launch progress: one flag per user, resume, and restart."""
from __future__ import annotations

import json
import os
import shutil
from pathlib import Path
from unittest.mock import patch

import pytest

from agents_workspace import Host

from klanker import mgmt
from klanker.onboarding import (
    STEPS,
    OnboardingError,
    advance_record,
    apply_progress,
    back_record,
    fresh_record,
    read_progress,
    restart_record,
    resume_step,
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
        apply_progress("skip")
    with pytest.raises(OnboardingError, match="not valid"):
        fresh_record("../ada")


def test_progress_resumes_and_restart_clears_the_flag(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = _host(tmp_path)
    host.create("default")
    assert read_progress()["done"] is False
    assert read_progress()["step"] == "intro"
    assert read_progress()["user"] == "local"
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


def test_flag_is_mirrored_and_a_second_host_adopts_it(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "alpha"))
    alpha = _host(tmp_path, "alpha")
    (alpha.users_file()).write_text(json.dumps({"users": {"ada": {"did": ""}}}), encoding="utf-8")
    alpha.create("default")
    alpha.create("other")
    assert read_progress()["user"] == "ada"
    apply_progress("advance")
    apply_progress("advance")
    assert read_progress()["step"] == "setup"
    host_db = alpha.dir / "store.db"
    default_db = alpha.workspaces_dir / "default" / "store.db"
    other_db = alpha.workspaces_dir / "other" / "store.db"
    assert host_db.is_file() and default_db.is_file() and other_db.is_file()
    assert host_db.read_bytes() != b""

    beta_root = tmp_path / "beta"
    (beta_root / "workspaces" / "default").mkdir(parents=True)
    shutil.copy(default_db, beta_root / "workspaces" / "default" / "store.db")
    monkeypatch.setenv("AGENTS_HOST_DIR", str(beta_root))
    adopted = read_progress()
    assert adopted["user"] == "ada"
    assert adopted["step"] == "setup"
    assert adopted["done"] is False
    assert (beta_root / "store.db").is_file()


def test_two_mirrored_users_do_not_pick_a_local_reader(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "alpha"))
    alpha = _host(tmp_path, "alpha")
    alpha.create("default")
    apply_progress("advance", user="ada")
    apply_progress("advance", user="bo")
    mirror = alpha.workspaces_dir / "default" / "store.db"
    beta_root = tmp_path / "beta"
    (beta_root / "workspaces" / "default").mkdir(parents=True)
    shutil.copy(mirror, beta_root / "workspaces" / "default" / "store.db")
    monkeypatch.setenv("AGENTS_HOST_DIR", str(beta_root))
    view = read_progress()
    assert view["ambiguous"] is True
    assert view["done"] is False
    with pytest.raises(OnboardingError, match="Name the user"):
        apply_progress("advance")
    named = read_progress(user="ada")
    assert named["user"] == "ada"
    assert named["step"] == "questionnaire"


def test_many_users_on_the_host_fall_back_to_local(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = _host(tmp_path)
    host.users_file().write_text(
        json.dumps({"users": {"ada": {}, "bo": {}}}),
        encoding="utf-8",
    )
    view = read_progress()
    assert view["user"] == "local"
    assert view["ambiguous"] is False


def test_unknown_workspace_is_refused(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    _host(tmp_path)
    with pytest.raises(OnboardingError, match="not on this host"):
        read_progress(workspace="missing")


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
        bad = _Handler("/v1/onboarding", body={"action": "nope"})
        assert mgmt._dispatch(bad, "POST") is True
        assert bad.error[0] == 400
        denied = _Handler("/v1/onboarding", ctx={"kind": "device", "role": "client"})
        assert mgmt._dispatch(denied, "GET") is True
        assert denied.error[0] == 403

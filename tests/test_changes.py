"""Keep or discard changed files one by one."""
from __future__ import annotations

import os
import subprocess
from threading import Timer

import pytest

from klanker.changes import ChangeError, changed_files, decide, diff_target, pull_request
from klanker.mgmt import _git_status_payload


def _git(repo, *args):
    return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True).stdout


@pytest.fixture
def repo(tmp_path):
    _git(tmp_path, "init", "-q")
    _git(tmp_path, "config", "user.email", "t@example.com")
    _git(tmp_path, "config", "user.name", "T")
    for name in ("a.py", "b.py", "old.py"):
        (tmp_path / name).write_text(f"{name}\n" * 5)
    _git(tmp_path, "add", "-A")
    _git(tmp_path, "commit", "-qm", "init")
    return tmp_path


def _rows(repo):
    return {row["path"]: row for row in changed_files(repo)}


def test_keep_and_discard_touch_only_their_file(repo):
    (repo / "a.py").write_text("new a")
    (repo / "b.py").write_text("new b")
    decide(repo, "keep", "a.py")
    assert _rows(repo)["a.py"]["kept"] and not _rows(repo)["b.py"]["kept"]
    decide(repo, "discard", "b.py")
    assert (repo / "b.py").read_text() == "b.py\n" * 5
    assert (repo / "a.py").read_text() == "new a"
    assert _rows(repo)["a.py"]["kept"]
    decide(repo, "unkeep", "a.py")
    assert not _rows(repo)["a.py"]["kept"]
    # The discarded text is still there.
    assert _git(repo, "show", "stash@{0}:b.py") == "new b"


@pytest.mark.parametrize("name", ["neu.txt", "grüße an alle.txt", "[a-z].py", "sub/deep.txt"])
def test_new_files_with_any_name(repo, name):
    (repo / "a.py").write_text("stays")
    (repo / name).parent.mkdir(exist_ok=True)
    (repo / name).write_text("hello\n")
    payload, _ = _git_status_payload(repo, name)
    assert "+hello" in payload["diff"]
    decide(repo, "keep", name)
    assert _rows(repo)[name]["kept"]
    decide(repo, "unkeep", name)
    decide(repo, "discard", name)
    assert not (repo / name).exists()
    assert (repo / "a.py").read_text() == "stays"


def test_deleted_and_renamed_files_come_back(repo):
    (repo / "a.py").unlink()
    decide(repo, "discard", "a.py")
    assert (repo / "a.py").is_file()
    _git(repo, "mv", "old.py", "new.py")
    assert _rows(repo)["new.py"]["old_path"] == "old.py"
    decide(repo, "discard", "new.py")
    assert (repo / "old.py").is_file() and not (repo / "new.py").exists()


def test_a_workspace_inside_a_larger_repository_sees_only_itself(repo):
    folder = repo / "part"
    folder.mkdir()
    (folder / "x.txt").write_text("x\n")
    (repo / "a.py").write_text("outside")
    assert set(_rows(folder)) == {"part/x.txt"}
    assert "+x" in _git_status_payload(folder, "part/x.txt")[0]["diff"]
    assert diff_target(folder, "a.py") is None
    with pytest.raises(ChangeError):
        decide(folder, "discard", "a.py")
    decide(folder, "discard", "part/x.txt")
    assert not (folder / "x.txt").exists()
    assert (repo / "a.py").read_text() == "outside"


def test_refusals(repo):
    (repo / "a.py").write_text("new")
    for action, path in (("discard", "b.py"), ("discard", "../a.py"), ("discard", ""), ("delete", "a.py")):
        with pytest.raises(ChangeError):
            decide(repo, action, path)
    assert (repo / "a.py").read_text() == "new"


def test_looking_does_not_lock_and_deciding_waits_for_a_lock(repo):
    (repo / "a.py").write_text("new")
    lock = repo / ".git" / "index.lock"
    before = (repo / ".git" / "index").stat().st_mtime_ns
    # Only touched: a plain git status or git diff would rewrite the index.
    for name in ("b.py", "old.py"):
        os.utime(repo / name, (1, 1))
    payload, _ = _git_status_payload(repo, "")
    assert payload["diff"].count("diff --git") == 1
    assert (repo / ".git" / "index").stat().st_mtime_ns == before
    lock.touch()
    Timer(0.3, lock.unlink).start()
    decide(repo, "keep", "a.py")
    assert _rows(repo)["a.py"]["kept"]


def test_the_pull_request_of_a_branch(repo, monkeypatch):
    from runner import pr_tool
    from runner.git_tool import GitToolError

    asked = []

    def view(folder, answer={"number": 7}):
        asked.append(folder)
        if isinstance(answer, Exception):
            raise answer
        return answer

    monkeypatch.setattr(pr_tool, "view", view)
    # The default branch has none, so nobody is asked.
    assert pull_request(repo) == {"pull_request": None} and not asked
    _git(repo, "branch", "side")
    _git(repo, "checkout", "-qb", "feat/x")
    assert pull_request(repo) == {"pull_request": {"number": 7}}
    monkeypatch.setattr(pr_tool, "view", lambda folder: view(folder, GitToolError("no pull requests found for branch")))
    assert pull_request(repo) == {"pull_request": None}
    monkeypatch.setattr(pr_tool, "view", lambda folder: view(folder, GitToolError("sign in first")))
    assert pull_request(repo) == {"pull_request": None, "reason": "sign in first"}

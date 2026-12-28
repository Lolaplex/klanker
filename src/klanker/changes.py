"""Changed files of a folder, and keeping or discarding them one by one.

Keeping a file stages it. Discarding puts it into git's stash first, so a
wrong click loses nothing."""
from __future__ import annotations

import os
import subprocess
import time
from pathlib import Path
from typing import Any


class ChangeError(RuntimeError):
    def __init__(self, message: str, status: int = 409) -> None:
        super().__init__(message)
        self.status = status


def _git(repo: Path, *args: str) -> subprocess.CompletedProcess[str]:
    # File names are names here, never patterns. Looking never locks the
    # repository, an agent may be working in it.
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_LITERAL_PATHSPECS": "1", "GIT_OPTIONAL_LOCKS": "0"}
    for wait in (0.1, 0.2, 0.4, 0.8, 0):
        done = subprocess.run(
            ["git", "-C", str(repo), *args],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            env=env, timeout=30, check=False,
        )
        if done.returncode == 0 or "index.lock" not in done.stderr or not wait:
            break
        time.sleep(wait)
    return done


def changed_files(repo: Path) -> list[dict[str, Any]]:
    """``status``, ``path``, ``kept`` and, for a renamed file, ``old_path``.
    Only files inside ``repo``, but their paths count from the top of the
    repository, as git gives them."""
    fields = iter(_git(repo, "status", "--porcelain", "-z", "--untracked-files=all", "--", ".").stdout.split("\0"))
    rows = []
    for field in fields:
        if len(field) < 4:
            continue
        code = field[:2]
        row: dict[str, Any] = {
            "status": code.strip(),
            "path": field[3:],
            "kept": code[1] == " " and "U" not in code,
        }
        if "R" in code or "C" in code:
            row["old_path"] = next(fields, "")
        rows.append(row)
    return rows


def top(repo: Path) -> Path:
    return Path(_git(repo, "rev-parse", "--show-toplevel").stdout.strip() or repo)


def diff_target(repo: Path, path: str) -> tuple[Path, list[str], bool] | None:
    """Where and with which paths to ask for the diff of a changed file, and
    whether git does not know the file yet."""
    row = next((r for r in changed_files(repo) if r["path"] == path), None)
    if row is None:
        return None
    return top(repo), [p for p in (row.get("old_path"), row["path"]) if p], row["status"] == "??"


def pull_request(repo: Path) -> dict[str, Any]:
    """The pull request of the current branch, or why there is none to show."""
    from runner import pr_tool
    from runner.git_tool import GitToolError, current_branch, default_branch

    try:
        branch = current_branch(repo)
        if not branch or branch == default_branch(repo):
            return {"pull_request": None}
        return {"pull_request": pr_tool.view(repo)}
    except GitToolError as exc:
        text = exc.message.removeprefix("refused: ")
        return {"pull_request": None} if "no pull requests found" in text else {"pull_request": None, "reason": text}


def decide(repo: Path, action: str, path: str) -> None:
    """``keep``, ``unkeep`` or ``discard`` one changed file."""
    row = next((r for r in changed_files(repo) if r["path"] == path), None)
    if row is None:
        raise ChangeError("this file has no changes any more", 404)
    paths = [p for p in (row["path"], row.get("old_path")) if p]
    commands = {
        "keep": ("add", "-A", "--"),
        "unkeep": ("reset", "-q", "--"),
        "discard": ("stash", "push", "-q", "--include-untracked", "-m", f"klanker: discarded {path}", "--"),
    }
    if action not in commands:
        raise ChangeError("action must be keep, unkeep or discard", 400)
    if action == "discard":
        # Out of the staging area first, else git does not find the old name
        # of a renamed file.
        _git(top(repo), "reset", "-q", "--", *paths)
    done = _git(top(repo), *commands[action], *paths)
    if done.returncode != 0:
        raise ChangeError(" ".join((done.stderr or done.stdout).split())[:300] or f"git could not {action} this file")

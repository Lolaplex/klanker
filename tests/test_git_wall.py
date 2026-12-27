"""The commit guard works with the bash that macOS ships."""
from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "git_wall.sh"


@pytest.fixture
def repo(tmp_path):
    (tmp_path / "scripts").mkdir()
    shutil.copy(SCRIPT, tmp_path / "scripts" / "git_wall.sh")
    (tmp_path / "scripts" / "git_wall_allowlist.txt").write_text("# none\n")
    (tmp_path / ".gitignore").write_text("*.log\n")
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    return tmp_path


def _stage(repo, *names):
    for name in names:
        path = repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("x\n")
        subprocess.run(["git", "-C", str(repo), "add", "-f", name], check=True)


def _guard(repo):
    out = subprocess.run(["/bin/bash", "scripts/git_wall.sh", "--staged"],
                         cwd=repo, capture_output=True, text=True)
    assert out.stderr == ""
    return out


def test_lockfile_needs_its_manifest(repo):
    _stage(repo, "web/package-lock.json")
    out = _guard(repo)
    assert out.returncode != 0
    assert "web/package-lock.json" in out.stdout

    _stage(repo, "web/package.json")
    assert _guard(repo).returncode == 0


def test_ignored_file_is_refused(repo):
    _stage(repo, "debug.log")
    assert _guard(repo).returncode != 0

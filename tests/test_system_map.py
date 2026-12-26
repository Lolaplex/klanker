"""Unit tests for scripts/check_system_map.py."""

import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import check_system_map as gate  # noqa: E402


def write(root: Path, rel: str, content: str) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")


def write_object(repo: Path, anchor: str, body: str = "") -> None:
    write(
        repo,
        "docs/system-map/objects/thing.md",
        f"""---
kind: object
name: Thing
repos:
  - klanker
anchors:
  - {anchor}
---
# Thing

[Index](../INDEX.md)
{body}
""",
    )


def make_repo(root: Path, anchor: str = "klanker:src/klanker/thing.py:build_thing") -> Path:
    repo = root / "repo"
    write(
        repo,
        "docs/system-map/INDEX.md",
        "# System Map\n\n- [Thing](objects/thing.md)\n",
    )
    write(repo, "src/klanker/thing.py", "def build_thing():\n    return True\n")
    write_object(repo, anchor)
    return repo


def run_gate(repo: Path, *args: str) -> int:
    return gate.main([
        "--map-dir",
        str(repo / "docs/system-map"),
        "--repo-root",
        str(repo),
        *args,
    ])


def test_valid_minimal_system_map_passes(tmp_path, capsys):
    repo = make_repo(tmp_path)
    assert run_gate(repo) == 0
    out = capsys.readouterr().out
    assert "system-map OK" in out
    assert "2 files" in out
    assert "1 anchors verified" in out
    assert "0 sibling anchors skipped" in out


def test_oversized_index_fails_cleanly(tmp_path, capsys):
    repo = make_repo(tmp_path)
    write(repo, "docs/system-map/INDEX.md", "# System Map\n" + "line\n" * 5)
    assert run_gate(repo, "--max-index-lines", "3") == 1
    out = capsys.readouterr().out
    assert "INDEX.md has 6 lines (limit 3)" in out
    assert "system-map FAIL" in out


def test_broken_relative_markdown_link_fails_cleanly(tmp_path, capsys):
    repo = make_repo(tmp_path)
    write(
        repo,
        "docs/system-map/INDEX.md",
        "# System Map\n\n[Missing](objects/missing.md)\n",
    )
    assert run_gate(repo) == 1
    assert "broken relative markdown link: objects/missing.md" in capsys.readouterr().out


def test_external_fragment_and_anchored_links_are_ignored(tmp_path, capsys):
    repo = make_repo(tmp_path)
    write(
        repo,
        "docs/system-map/INDEX.md",
        "# System Map\n\n"
        "[Thing](objects/thing.md#details)\n"
        "[Section](#system-map)\n"
        "[External](https://example.com/docs)\n"
        "[Mail](mailto:ops@example.com)\n",
    )
    assert run_gate(repo) == 0
    assert "system-map OK" in capsys.readouterr().out


def test_missing_klanker_anchor_file_fails_cleanly(tmp_path, capsys):
    repo = make_repo(tmp_path, "klanker:src/klanker/missing.py:build_thing")
    assert run_gate(repo) == 1
    out = capsys.readouterr().out
    assert "anchor target does not exist: klanker:src/klanker/missing.py" in out


def test_missing_klanker_anchor_symbol_fails_cleanly(tmp_path, capsys):
    repo = make_repo(tmp_path, "klanker:src/klanker/thing.py:missing_symbol")
    assert run_gate(repo) == 1
    out = capsys.readouterr().out
    assert "symbol 'missing_symbol' is not defined" in out


def test_frontmatter_kind_mismatch_fails_cleanly(tmp_path, capsys):
    repo = make_repo(tmp_path)
    path = repo / "docs/system-map/objects/thing.md"
    path.write_text(path.read_text(encoding="utf-8").replace("kind: object", "kind: process"), encoding="utf-8")
    assert run_gate(repo) == 1
    assert "frontmatter kind must be 'object'" in capsys.readouterr().out


def test_malformed_anchor_fails_cleanly(tmp_path, capsys):
    repo = make_repo(tmp_path, "klanker:../outside.py")
    assert run_gate(repo) == 1
    assert "malformed anchor" in capsys.readouterr().out


def test_present_sibling_repo_anchor_is_verified(tmp_path, capsys):
    repo = make_repo(tmp_path, "agents-memory:src/memory.py:remember")
    write(tmp_path / "agents-memory", "src/memory.py", "def remember():\n    return True\n")
    assert run_gate(repo) == 0
    out = capsys.readouterr().out
    assert "1 anchors verified" in out
    assert "0 sibling anchors skipped" in out


def test_present_sibling_repo_missing_symbol_fails(tmp_path, capsys):
    repo = make_repo(tmp_path, "agents-memory:src/memory.py:missing")
    write(tmp_path / "agents-memory", "src/memory.py", "def remember():\n    return True\n")
    assert run_gate(repo) == 1
    assert "symbol 'missing' is not defined" in capsys.readouterr().out


def test_absent_sibling_repo_anchor_is_skipped_by_default(tmp_path, capsys):
    repo = make_repo(tmp_path, "agents-memory:src/memory.py:remember")
    assert run_gate(repo) == 0
    out = capsys.readouterr().out
    assert "0 anchors verified" in out
    assert "1 sibling anchors skipped" in out


def test_absent_sibling_repo_anchor_fails_with_strict_siblings(tmp_path, capsys):
    repo = make_repo(tmp_path, "agents-memory:src/memory.py:remember")
    assert run_gate(repo, "--strict-siblings") == 1
    assert "sibling repo 'agents-memory' required by anchor" in capsys.readouterr().out


@pytest.mark.parametrize(
    ("rel", "source", "symbol"),
    [
        ("sample.py", "async def async_value():\n    pass\n", "async_value"),
        ("sample.py", "VALUE: int = 1\n", "VALUE"),
        ("sample.ts", "export interface Widget {\n  id: string\n}\n", "Widget"),
        ("sample.ts", "export const buildWidget = () => null\n", "buildWidget"),
        ("sample.js", "function renderWidget() {\n  return null\n}\n", "renderWidget"),
        ("sample.rs", "pub fn render_widget() {}\n", "render_widget"),
        ("sample.rs", "pub struct Widget;\n", "Widget"),
    ],
)
def test_symbol_detection_supports_python_typescript_javascript_and_rust(
    tmp_path, rel, source, symbol
):
    write(tmp_path, rel, source)
    assert gate.symbol_defined(tmp_path / rel, symbol)


def run_git(repo: Path, *args: str) -> str:
    env = os.environ.copy()
    env.update({
        "GIT_AUTHOR_NAME": "Test User",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "Test User",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    })
    result = subprocess.run(
        ["git", *args],
        cwd=repo,
        env=env,
        check=True,
        capture_output=True,
        text=True,
    )
    return result.stdout.strip()


def test_check_diff_reports_impacted_object_and_process_docs(tmp_path, capsys):
    if shutil.which("git") is None:
        pytest.skip("git is not available")
    repo = make_repo(tmp_path)
    write(
        repo,
        "docs/system-map/processes/build.md",
        """---
kind: process
name: Build
repos: [klanker]
anchors:
  - klanker:src/klanker/thing.py:build_thing
---
# Build
""",
    )
    run_git(repo, "init", "-q")
    run_git(repo, "add", ".")
    run_git(repo, "commit", "-q", "-m", "base")
    base = run_git(repo, "rev-parse", "HEAD")

    source = repo / "src/klanker/thing.py"
    source.write_text(source.read_text(encoding="utf-8") + "\nVALUE = 1\n", encoding="utf-8")
    run_git(repo, "add", "src/klanker/thing.py")
    run_git(repo, "commit", "-q", "-m", "change thing")

    assert run_gate(repo, "--check-diff", base) == 0
    out = capsys.readouterr().out
    assert f"system-map impact vs {base}:" in out
    assert "src/klanker/thing.py:" in out
    assert "objects/thing.md" in out
    assert "processes/build.md" in out
    assert "system-map check-diff OK (2 impacted docs, 1 referenced files)" in out


def test_real_system_map_validates_when_present(capsys):
    if not (REPO_ROOT / "docs/system-map/INDEX.md").is_file():
        pytest.skip("docs/system-map is not present in this checkout")
    assert gate.main([]) == 0
    assert "system-map OK" in capsys.readouterr().out

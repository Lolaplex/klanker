"""--workspace points the turn at a repo; the prompt gains a coding block."""

from __future__ import annotations

import os
import warnings
from collections.abc import Mapping
from typing import Any
from unittest.mock import patch

import klanker.__main__ as cli
from klanker.prompt import build_system_prompt
from klanker.sensing import HostCapabilities, probe_host


def _caps() -> HostCapabilities:
    return HostCapabilities(
        os_name="Linux",
        is_tty=False,
        python_version="3.10.0",
        suite_modules={"harness": True},
    )


def test_prompt_names_edit_and_write():
    text = build_system_prompt(probe_host())
    assert "mcp.terminal.edit" in text
    assert "mcp.terminal.write" in text
    assert "Do not use `mcp.terminal.run` for a file edit" in text


def test_git_workspace_adds_coding_block(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    monkeypatch.setenv("AGENTS_WORKDIR", str(repo))
    text = build_system_prompt(probe_host())
    assert "Coding workspace" in text
    assert repo.as_posix() in text
    assert "AGENTS.md" in text
    assert "NEVER push to `main`" in text
    assert "gh pr create --base dev" in text
    assert "GH_TOKEN" in text


def test_turn_env_passes_gh_token(tmp_path, monkeypatch):
    """GH_TOKEN/GITHUB_TOKEN reach turn children via env, never ws files."""
    from agents_workspace import Workspace

    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setenv("GH_TOKEN", "secret-tok")
    ws = Workspace.from_env()
    env = ws.env()
    assert env["GH_TOKEN"] == "secret-tok"
    # the token value is not written anywhere under the workspace dir
    for p in ws.dir.rglob("*"):
        if p.is_file() and p.stat().st_size < 1_000_000:
            assert "secret-tok" not in p.read_bytes().decode("utf-8", "replace")


def test_non_git_workspace_has_no_coding_block(tmp_path, monkeypatch):
    work = tmp_path / "work"
    work.mkdir()
    monkeypatch.setenv("AGENTS_WORKDIR", str(work))
    text = build_system_prompt(probe_host())
    assert "Coding workspace" not in text


def test_workspace_flag_sets_env_for_spawned_loop(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    repo.mkdir()
    monkeypatch.delenv("AGENTS_WORKDIR", raising=False)
    monkeypatch.delenv("AGENTS_WORKDIR_LOCK", raising=False)
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "home"))
    caps = _caps()
    # A bare directory is the deprecated workdir alias for --workspace.
    import warnings

    with warnings.catch_warnings():
        warnings.simplefilter("ignore", DeprecationWarning)
        assert cli.apply_workspace(str(repo)) is None

    nucleus = cli.Nucleus(caps=caps)
    with patch("klanker.nucleus.probe_host", return_value=caps), \
         patch("subprocess.run") as mock_run:
        mock_run.return_value.returncode = 0
        rc = nucleus.run_turn(message="hi")

    assert rc == 0
    assert mock_run.called
    child_env = mock_run.call_args.kwargs["env"]
    assert child_env["AGENTS_WORKDIR"] == str(repo.resolve())
    assert os.environ["AGENTS_WORKDIR"] == str(repo.resolve())
    assert os.environ["AGENTS_WORKDIR_LOCK"] == "1"


def test_turn_spawns_strip_infra_and_foreign_llm_secrets(tmp_path, monkeypatch):
    from agents_workspace import Host
    from klanker.routine import default_turn

    host_dir = tmp_path / "host"
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host_dir))
    monkeypatch.setenv("RELAY_SECRET", "rsec")
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "ttok")
    monkeypatch.setenv("OPENAI_API_KEY", "oak")
    monkeypatch.setenv("LLM_API_KEY", "lak")
    monkeypatch.setenv("LOOP_PROVIDER", "openai.default")
    ws = Host.from_env().create("demo")
    monkeypatch.setenv("AGENTS_WORKSPACE", "demo")

    caps = _caps()
    nucleus = cli.Nucleus(caps=caps)
    with patch("klanker.nucleus.probe_host", return_value=caps), \
         patch("subprocess.run") as mock_run:
        mock_run.return_value.returncode = 0
        rc = nucleus.run_turn(message="hi", workspace=ws)
    assert rc == 0
    child_env = mock_run.call_args.kwargs["env"]
    assert "RELAY_SECRET" not in child_env
    assert "TELEGRAM_BOT_TOKEN" not in child_env
    assert "OPENAI_API_KEY" not in child_env
    assert child_env["LLM_API_KEY"] == "lak"

    with patch("klanker.prompt.save_system_prompt", return_value=tmp_path / "p.txt"), \
         patch("klanker.sensing.probe_host", return_value=caps), \
         patch("subprocess.run") as mock_run:
        mock_run.return_value.returncode = 0
        mock_run.return_value.stdout = "ok"
        default_turn({"name": "j1", "prompt": "p", "user": "u", "provider": "openai.default"}, workspace=ws)
    r_env = mock_run.call_args.kwargs["env"]
    assert "RELAY_SECRET" not in r_env
    assert "TELEGRAM_BOT_TOKEN" not in r_env
    assert "OPENAI_API_KEY" not in r_env
    assert r_env["LLM_API_KEY"] == "lak"


def test_workspace_id_selects_data_workspace(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "home"))
    from agents_workspace import Host

    Host.from_env().create("demo")
    assert cli.apply_workspace("demo") is None
    assert os.environ["AGENTS_WORKSPACE"] == "demo"


def test_workdir_flag_sets_env(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    repo.mkdir()
    monkeypatch.delenv("AGENTS_WORKDIR", raising=False)
    monkeypatch.delenv("AGENTS_WORKDIR_LOCK", raising=False)
    assert cli.apply_workdir(str(repo)) is None
    assert os.environ["AGENTS_WORKDIR"] == str(repo.resolve())
    assert os.environ["AGENTS_WORKDIR_LOCK"] == "1"


def test_workspace_missing_path_exits_2(tmp_path, monkeypatch, capsys):
    missing = tmp_path / "nope"
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "home"))
    with patch("klanker.__main__.Nucleus") as nucleus_cls:
        rc = cli.main(["chat", "hi", "--workspace", str(missing)])
    assert rc == 2
    nucleus_cls.assert_not_called()
    assert "unknown workspace id" in capsys.readouterr().err


def test_workspace_file_path_exits_2(tmp_path, monkeypatch, capsys):
    target = tmp_path / "file.txt"
    target.write_text("x", encoding="utf-8")
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "home"))
    with patch("klanker.__main__.Nucleus") as nucleus_cls:
        rc = cli.main(["chat", "hi", "--workspace", str(target)])
    assert rc == 2
    nucleus_cls.assert_not_called()
    assert "unknown workspace id" in capsys.readouterr().err


def test_terminal_edit_counts_as_a_file_write():
    from klanker.evidence import flag_unbacked_side_effects

    calls: list[Mapping[str, Any]] = [
        {
            "name": "call_job",
            "ok": True,
            "arguments": {
                "name": "mcp.terminal",
                "arguments": {"command_name": "edit", "path": "a.py"},
            },
        }
    ]
    assert flag_unbacked_side_effects("I wrote the file.", calls) == []
    assert flag_unbacked_side_effects("I wrote the file.", []) != []


def test_prompt_subcommand_shows_coding_block(tmp_path, monkeypatch, capsys):
    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    monkeypatch.delenv("AGENTS_WORKSPACE", raising=False)
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "home"))
    with patch("klanker.updates.check_for_updates", return_value=None), warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        rc = cli.main(["prompt", "--workspace", str(repo)])
    assert rc == 0
    assert any(
        item.category is DeprecationWarning and "--workspace <dir> is deprecated" in str(item.message)
        for item in caught
    )
    out = capsys.readouterr().out
    assert "Coding workspace" in out
    assert repo.as_posix() in out

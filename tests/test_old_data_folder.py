"""A computer whose data folder is older than workspaces just starts."""
from pathlib import Path

import pytest
from agents_workspace import Host

from klanker import serve_boot


class Started(Exception):
    pass


@pytest.fixture
def old(tmp_path, monkeypatch) -> Path:
    root = tmp_path / ".agents"
    (root / "memory" / "notes").mkdir(parents=True)
    (root / "memory" / "notes" / "router.md").write_text("# Router\n", encoding="utf-8")
    (root / "agents.json").write_text("{}", encoding="utf-8")
    monkeypatch.setenv("AGENTS_HOST_DIR", str(root))
    for name in ("AGENTS_WORKSPACE", "AGENTS_WORKSPACE_ROOT", "AGENTS_USER"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr("klanker.gating.telegram_refusal", lambda **_: "")

    def started(_self):
        raise Started

    monkeypatch.setattr(Host, "resolve_entry_workspace", started)
    return root


def test_the_old_folder_moves_and_the_server_starts(old):
    with pytest.raises(Started):
        serve_boot.serve_command(no_telegram=True)
    assert (old / "workspaces" / "default" / "memory" / "notes" / "router.md").is_file()
    assert not (old / "memory").exists()
    assert list((old / "logs").glob("migrate-*.json")), "no log to undo it with"


def test_a_file_in_use_leaves_everything_in_place(old, monkeypatch, capsys):
    def busy(*_args):
        raise PermissionError("in use")

    monkeypatch.setattr("agents_workspace.migrate._move", busy)
    assert serve_boot.serve_command(no_telegram=True) == 1
    assert (old / "memory" / "notes" / "router.md").is_file()
    assert "in use" in capsys.readouterr().err

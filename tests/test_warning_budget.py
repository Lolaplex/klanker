"""Contract checks for the zero-warning budget and legacy alias table."""

from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
DOC = ROOT / "docs" / "LEGACY_ALIASES.md"


def _rows(section: str) -> list[list[str]]:
    text = DOC.read_text(encoding="utf-8")
    block = text.split(section, 1)[1].split("\n## ", 1)[0]
    rows = []
    for line in block.splitlines():
        if not line.startswith("|") or line.startswith("| ---") or "Legacy alias" in line:
            continue
        rows.append([cell.strip() for cell in line.strip("|").split("|")])
    return rows


def test_alias_tables_are_complete_contracts():
    for section in (
        "## Klanker-owned aliases and compatibility inputs",
        "## Inherited one-release aliases",
    ):
        rows = _rows(section)
        assert rows, section
        for row in rows:
            assert len(row) == 6, row
            assert all(row), row
            assert "deprecated" in row[3] or "migration input" in row[3], row
            assert row[4] not in {"-", "n/a", "none"}, row
            assert "test" in row[5], row


def test_every_known_alias_is_documented():
    text = DOC.read_text(encoding="utf-8")
    for token in (
        "--workspace <dir>",
        "KLANKER_TELEGRAM_OPEN",
        "AGENTS_WORKSPACE_DIR",
        "AGENTS_MCP_CONFIG",
        "AGENTS_RELAY_STATE",
        "AGENTS_MEMORY_PATH",
        "AGENTS_IDENTITY_PATH",
        "AGENTS_WORKSPACE_ROOT",
        "AGENTS_WORKSPACES_DIR",
        "AGENTS_WORKSPACE_ALLOW",
        "AGENTS_WORKSPACE_LOCK",
        "AGENTS_MCP_CACHE",
        "AGENTS_SYNC_CONFIG",
        "AGENTS_KNOWN_DIDS",
        "AGENTS_BROWSER_SESSION",
        "GATEWAY_SECRET",
        "GATEWAY_HOST",
        "GATEWAY_PORT",
        "RELAY_STATIC_DIR",
        "GatewayConfig",
        "agents-workspace init",
        "Workspace.open(dir)",
        "Workspace.create(label)",
        "Workspace.root",
        "Workspace.explicit_root",
        "work_root()",
        "workspace_dir()",
    ):
        assert token in text, token


def test_pytest_enforces_zero_unscoped_warnings():
    text = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
    section = text.split("[tool.pytest.ini_options]", 1)[1]
    filters = re.findall(r'^\s*"([^"]+)",?$', section.split("filterwarnings = [", 1)[1].split("]", 1)[0], re.M)
    # Cleanup notices surface in whichever test runs when Python collects.
    assert filters == [
        "error", "default::ResourceWarning", "default::pytest.PytestUnraisableExceptionWarning"]
    assert "ignore::DeprecationWarning" not in section
    assert "ignore:.*DeprecationWarning" not in section


def test_klanker_alias_tests_assert_their_warnings():
    expectations = {
        "tests/test_bg.py": ("test_legacy_workspace_dir_emits_deprecation_warning", "catch_warnings"),
        "tests/test_config_sense.py": ("test_mcp_config_legacy_alias_warns", "catch_warnings"),
        "tests/test_daemon.py": ("test_read_pid_precedence_and_legacy_fallbacks", "catch_warnings"),
        "tests/test_migrate.py": ("test_cli_workspace_accepts_directory", "catch_warnings"),
        "tests/test_suite_upgrade.py": ("test_open_opt_in", "assertWarnsRegex"),
        "tests/test_workspace.py": ("test_prompt_subcommand_shows_coding_block", "catch_warnings"),
    }
    for rel, needles in expectations.items():
        text = (ROOT / rel).read_text(encoding="utf-8")
        for needle in needles:
            assert needle in text, f"{rel}: {needle}"

def test_documented_klanker_nodeids_exist():
    text = DOC.read_text(encoding="utf-8")
    nodeids = re.findall(r"`(tests/[^`,]+?::[^`,]+?)`", text)
    assert nodeids
    for nodeid in nodeids:
        rel, symbol = nodeid.split("::", 1)
        file_text = (ROOT / rel).read_text(encoding="utf-8")
        func = symbol.rsplit("::", 1)[-1]
        assert f"def {func}(" in file_text, nodeid

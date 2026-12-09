

def test_mcp_path_matches_harness(tmp_path, monkeypatch):
    """klanker and harness resolve the identical mcp.json path."""
    from runner.mcp_client import mcp_config_path as harness_path
    from klanker.config_sense import mcp_config_path as klanker_path
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.delenv("AGENTS_MCP_CONFIG", raising=False)
    monkeypatch.delenv("AGENTS_MCP_CONFIG_FILE", raising=False)
    assert klanker_path() == harness_path() == tmp_path / "host" / "mcp.json"


def test_mcp_report_ws_overlay(tmp_path, monkeypatch):
    import json
    host = tmp_path / "host"
    ws = host / "workspaces" / "alpha"
    ws.mkdir(parents=True)
    (ws / "workspace.json").write_text('{"id": "alpha"}')
    (host / "mcp.json").write_text(json.dumps({"mcpServers": {"a": {"command": "x"}, "b": {"command": "y"}}}))
    (ws / "mcp.json").write_text(json.dumps({"mcpServers": {"b": {"command": "z"}, "c": {"url": "http://x"}}}))
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host))
    monkeypatch.setenv("AGENTS_WORKSPACE", "alpha")
    monkeypatch.delenv("AGENTS_MCP_CONFIG", raising=False)
    monkeypatch.delenv("AGENTS_MCP_CONFIG_FILE", raising=False)
    from klanker.config_sense import mcp_report
    rep = mcp_report()
    names = {r["name"] for r in rep["mcp_servers"]}
    assert names == {"a", "b", "c"}


def test_mcp_report_control_plane_ws_overlay(tmp_path, monkeypatch):
    import json
    host = tmp_path / "host"
    ws = host / "workspaces" / "alpha"
    ws.mkdir(parents=True)
    (ws / "workspace.json").write_text('{"id": "alpha"}')
    (host / "mcp").mkdir(parents=True)
    (host / "mcp.json").write_text(json.dumps({"mcpServers": {"a": {"command": "x"}}}))
    (host / "mcp" / "ws-alpha.json").write_text(json.dumps({"mcpServers": {"d": {"url": "http://d"}}}))
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host))
    monkeypatch.setenv("AGENTS_WORKSPACE", "alpha")
    monkeypatch.delenv("AGENTS_MCP_CONFIG", raising=False)
    monkeypatch.delenv("AGENTS_MCP_CONFIG_FILE", raising=False)
    from klanker.config_sense import mcp_report
    names = {r["name"] for r in mcp_report()["mcp_servers"]}
    assert names == {"a", "d"}

def test_mcp_config_legacy_alias_warns(tmp_path, monkeypatch):
    """AGENTS_MCP_CONFIG still resolves, but both readers assert the sunset."""
    import warnings

    from runner.mcp_client import mcp_config_path as harness_path
    from klanker.config_sense import mcp_config_path as klanker_path

    cfg = tmp_path / "legacy-mcp.json"
    monkeypatch.delenv("AGENTS_MCP_CONFIG_FILE", raising=False)
    monkeypatch.setenv("AGENTS_MCP_CONFIG", str(cfg))
    for reader in (klanker_path, harness_path):
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            assert reader() == cfg
        assert any(
            item.category is DeprecationWarning and "AGENTS_MCP_CONFIG is deprecated" in str(item.message)
            for item in caught
        )

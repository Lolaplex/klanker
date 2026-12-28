"""A plugin runs code through one MCP server, and only after a person agreed."""
from __future__ import annotations

import json
import sys

import pytest
from agents_workspace import Host, denied_paths

from klanker.kernel import Kernel

OPERATOR = {"id": "operator", "class": "operator-ui", "grants": ["*"]}
AGENT = {"id": "agent", "class": "mcp-agent", "grants": ["*"]}
VIEW = {"id": "demo", "class": "plugin-t2", "grants": []}
WS = "ws-plug"

SERVER = '''
import json, os, sys
for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg:
        continue
    params = msg.get("params") or {}
    result = {"protocolVersion": "2025-06-18", "capabilities": {}}
    if msg["method"] == "tools/list":
        result = {"tools": [{"name": n, "inputSchema": {"type": "object"}} for n in ("add", "whoami", "where")]}
    if msg["method"] == "tools/call":
        args = params["arguments"]
        text = {
            "add": lambda: str(args["a"] + args["b"]),
            "whoami": lambda: os.environ.get("DEMO_KEY", ""),
            "where": lambda: os.environ.get("AGENTS_WORKSPACE", ""),
        }[params["name"]]()
        result = {"content": [{"type": "text", "text": text}]}
    print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
'''


@pytest.fixture
def host(tmp_path, monkeypatch):
    (tmp_path / "host").mkdir()
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setenv("AGENTS_KEYRING", "0")
    host = Host.from_env()
    for name in (WS, "other"):
        host.create(name, label=name)
    yield host
    from runner import mcp_client

    mcp_client.close_mcp_wire_pool()


def _kernel(host):
    return Kernel(host=host, relay_config=None, include_harness_catalog=False, register_core_capabilities=False)


def _invoke(kernel, verb, params, caller=OPERATOR, ws=WS):
    return kernel.invoke(
        {"schema": "abi/v1", "verb": verb, "scope": {"workspace_id": ws}, "params": params, "caller": caller},
        transport="inproc",
    )


def _ok(answer):
    assert answer["ok"] is True, answer
    return answer["result"]


def _code(answer):
    assert answer["ok"] is False, answer
    return answer["error"]["code"]


@pytest.fixture
def manifest(tmp_path):
    script = tmp_path / "server.py"
    script.write_text(SERVER, encoding="utf-8")
    return {
        "schema": "plugin/v1",
        "id": "demo",
        "version": "1.0.0",
        "trust_tier": "L2",
        "provides": [{"id": "demo.sum", "tool": "add"}, {"id": "demo.key", "tool": "whoami"}, {"id": "demo.where", "tool": "where"}],
        "server": {"command": sys.executable, "args": [str(script)], "env": {"DEMO_KEY": "${DEMO_SECRET}"}},
    }


def _config(host, ws=WS):
    path = host.dir / "mcp" / f"ws-{ws}.json"
    return json.loads(path.read_text())["mcpServers"] if path.is_file() else {}


def _switch_on(kernel, manifest, ws=WS):
    _ok(_invoke(kernel, "plugin.install", {"manifest": manifest}, ws=ws))
    wanted = _ok(_invoke(kernel, "plugin.get", {"plugin_id": manifest["id"]}, ws=ws))["permissions"]
    _ok(_invoke(kernel, "plugin.enable", {"plugin_id": manifest["id"], "accept": wanted["digest"]}, ws=ws))
    return wanted


def _sum(kernel, ws=WS, caller=OPERATOR):
    return _invoke(kernel, "capability.invoke", {"capability_id": "demo.sum", "params": {"a": 2, "b": 3}}, caller, ws)


def _text(answer):
    return _ok(answer)["output"]["content"][0]["text"]


def test_a_tool_runs_after_the_person_agreed(host, manifest, monkeypatch):
    monkeypatch.setenv("DEMO_SECRET", "s3cret")
    kernel = _kernel(host)
    _ok(_invoke(kernel, "plugin.install", {"manifest": manifest}))
    refused = _invoke(kernel, "plugin.enable", {"plugin_id": "demo"})
    assert _code(refused) == "conflict"
    wanted = refused["error"]["details"]["permissions"]
    assert wanted["runs"].startswith(sys.executable) and wanted["secrets"] == ["DEMO_SECRET"]
    assert _config(host) == {}
    assert _code(_sum(kernel)) == "missing_capability"

    _ok(_invoke(kernel, "plugin.enable", {"plugin_id": "demo", "accept": wanted["digest"]}))
    assert _text(_sum(kernel)) == "5"
    key = _invoke(kernel, "capability.invoke", {"capability_id": "demo.key", "params": {}})
    assert _text(key) == "s3cret"
    # The secret itself is never written down.
    assert _config(host)["plugin-demo"]["env"] == {"DEMO_KEY": "${DEMO_SECRET}", "AGENTS_WORKSPACE": WS}


def test_the_agent_gets_the_same_tool(host, manifest, monkeypatch):
    from runner import mcp_client

    _switch_on(_kernel(host), manifest)
    monkeypatch.setenv("AGENTS_WORKSPACE", WS)
    assert "plugin-demo" in mcp_client.server_map(mcp_client.load_mcp_config())


def test_switching_off_stops_the_server_and_asks_again(host, manifest):
    from runner import mcp_client

    kernel = _kernel(host)
    _switch_on(kernel, manifest)
    assert _text(_sum(kernel)) == "5"
    [entry] = mcp_client._STDIO_POOL.values()
    _ok(_invoke(kernel, "plugin.disable", {"plugin_id": "demo"}))
    assert entry[1]._proc.poll() is not None
    assert _config(host) == {}
    assert _code(_sum(kernel)) == "missing_capability"
    assert _code(_invoke(kernel, "plugin.enable", {"plugin_id": "demo"})) == "conflict"


def test_one_workspace_does_not_switch_on_another(host, manifest):
    kernel = _kernel(host)
    _ok(_invoke(kernel, "plugin.install", {"manifest": manifest}, ws="other"))
    _switch_on(kernel, manifest)
    assert _text(_sum(kernel)) == "5"
    assert _code(_sum(kernel, ws="other")) == "missing_capability"
    _ok(_invoke(kernel, "plugin.uninstall", {"plugin_id": "demo"}, ws="other"))
    assert _text(_sum(kernel)) == "5"


def test_the_server_works_in_the_workspace_of_its_plugin(host, manifest, monkeypatch):
    """One process serves many workspaces, its own environment names only one."""
    monkeypatch.setenv("AGENTS_WORKSPACE", WS)
    kernel = _kernel(host)
    for name in (WS, "other"):
        _switch_on(kernel, manifest, ws=name)
    for name in (WS, "other"):
        assert _text(_invoke(kernel, "capability.invoke", {"capability_id": "demo.where", "params": {}}, ws=name)) == name
        assert _config(host, name)["plugin-demo"]["env"]["AGENTS_WORKSPACE"] == name


def test_a_changed_server_is_never_run(host, manifest):
    kernel = _kernel(host)
    _switch_on(kernel, manifest)
    path = host.workspace(WS).dir / "plugins" / "demo" / "plugin.json"
    path.write_text(json.dumps({**manifest, "server": {"command": "/bin/echo"}}), encoding="utf-8")
    # After a restart the plugin is off, whatever its folder says.
    again = _kernel(host)
    assert _ok(_invoke(again, "plugin.list", {}))["plugins"][0]["enabled"] is False
    assert _code(_sum(again)) == "missing_capability"
    # And a reload in the running process switches it off.
    assert _ok(_invoke(kernel, "plugin.reload", {"plugin_id": "demo"}))["enabled"] is False
    assert _code(_sum(kernel)) == "missing_capability"
    assert _config(host) == {}


def test_only_the_files_a_person_agreed_to_are_used(host, manifest):
    from klanker.kernel.plugin_server import copy_dir

    kernel, ws = _kernel(host), host.workspace(WS)
    source = ws.dir / "plugins" / "demo" / "dist" / "app.js"
    _ok(_invoke(kernel, "plugin.install", {"manifest": manifest}))
    source.parent.mkdir()
    source.write_text("seen", encoding="utf-8")
    digest = _ok(_invoke(kernel, "plugin.get", {"plugin_id": "demo"}))["permissions"]["digest"]
    # Changed between looking and agreeing: ask again.
    source.write_text("swapped", encoding="utf-8")
    assert _code(_invoke(kernel, "plugin.enable", {"plugin_id": "demo", "accept": digest})) == "conflict"
    source.write_text("seen", encoding="utf-8")
    _ok(_invoke(kernel, "plugin.enable", {"plugin_id": "demo", "accept": digest}))
    source.write_text("swapped", encoding="utf-8")
    assert (copy_dir(ws, "demo") / "dist" / "app.js").read_text() == "seen"
    # Agents may write to the workspace, not to the copy.
    assert any(copy_dir(ws, "demo").is_relative_to(path) for path in denied_paths(ws))
    _ok(_invoke(kernel, "plugin.disable", {"plugin_id": "demo"}))
    assert not copy_dir(ws, "demo").exists()


def test_a_window_can_keep_its_tools_from_the_agent(host, manifest):
    kernel = _kernel(host)
    _switch_on(kernel, {**manifest, "agent_tools": False})
    assert _config(host) == {}
    assert _text(_sum(kernel)) == "5"


def test_agents_cannot_agree_and_views_need_a_grant(host, manifest):
    kernel = _kernel(host)
    _ok(_invoke(kernel, "plugin.install", {"manifest": manifest}))
    digest = _ok(_invoke(kernel, "plugin.get", {"plugin_id": "demo"}))["permissions"]["digest"]
    assert _code(_invoke(kernel, "plugin.enable", {"plugin_id": "demo", "accept": digest}, AGENT)) == "forbidden"
    _ok(_invoke(kernel, "plugin.enable", {"plugin_id": "demo", "accept": digest}))
    assert _code(_sum(kernel, caller=AGENT)) == "forbidden"
    assert _code(_sum(kernel, caller=VIEW)) == "forbidden"
    assert _text(_sum(kernel, caller={**VIEW, "grants": ["cap:demo.sum"]})) == "5"


def test_a_server_may_not_come_from_the_workspace_or_take_host_keys(host, manifest):
    kernel = _kernel(host)
    inside = host.workspace(WS).dir / "plugins" / "demo" / "run.py"
    for number, server in enumerate((
        {"command": sys.executable, "args": [str(inside)]},
        {"command": sys.executable, "args": [f"--file={inside}"]},
        {"command": "tool", "env": {"X": "${RELAY_SECRET}"}},
    )):
        row = {**manifest, "id": f"bad{number}", "server": server, "provides": []}
        _ok(_invoke(kernel, "plugin.install", {"manifest": row}))
        digest = _ok(_invoke(kernel, "plugin.get", {"plugin_id": row["id"]}))["permissions"]["digest"]
        assert _code(_invoke(kernel, "plugin.enable", {"plugin_id": row["id"], "accept": digest})) == "forbidden"
    for server in ({}, {"command": "a", "url": "https://x"}, {"url": "http://example.com"}, {"command": ["a"]}, "a"):
        assert _code(_invoke(kernel, "plugin.install", {"manifest": {**manifest, "server": server}})) == "invalid_request"


def test_other_entries_of_the_file_stay_and_a_block_is_respected(host, manifest):
    path = host.dir / "mcp" / f"ws-{WS}.json"
    path.parent.mkdir(exist_ok=True)
    path.write_text(json.dumps({"mcpServers": {"mine": {"command": "x"}}, "deny": {"plugin-demo": ["add"]}}))
    kernel = _kernel(host)
    _switch_on(kernel, manifest)
    assert set(_config(host)) == {"mine", "plugin-demo"}
    assert _code(_sum(kernel)) == "forbidden"
    _ok(_invoke(kernel, "plugin.uninstall", {"plugin_id": "demo"}))
    assert set(_config(host)) == {"mine"}

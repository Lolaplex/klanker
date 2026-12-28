"""The one way a plugin runs code: an MCP server of its own.

A manifest may name a ``server`` (a program on this computer, or a URL). What
it runs is shown before the plugin is switched on. The plugin folder lies in
the workspace, where agents may write, so nothing in it is run or shown after
that: agreeing copies the manifest and the files of its window to
``<host>/mcp/plugins/ws-<id>/<plugin>``, and only this copy counts. A changed
manifest has to be agreed to again, and a server may not point into the
workspace.

A self-made plugin can bring its program along in ``server/``. ``{plugin}`` in
the arguments stands for the agreed copy, so an agent that edits the file later
changes nothing until a person agreed again.

The server also goes into the host's MCP file for the workspace
(``<host>/mcp/ws-<id>.json``). From there the agent gets the tools like those
of any other MCP server, approvals included. ``"agent_tools": false`` leaves
that out, for a window on tools the agent already has.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import sys
import threading
from pathlib import Path
from typing import Any

from .errors import VerbError

_SECRET = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)")
# Stands for the folder of the agreed copy in a server's arguments.
HERE = "{plugin}"
_FILE_LOCK = threading.RLock()


def _invalid(message: str, **details: Any) -> VerbError:
    return VerbError("invalid_request", message, details)


def server_name(plugin_id: str) -> str:
    return f"plugin-{plugin_id}"


def server_spec(manifest: dict[str, Any]) -> dict[str, Any] | None:
    """The declared server in the form of an MCP config entry, or ``None``."""
    raw = manifest.get("server")
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise _invalid("plugin server must be an object")
    local = "command" in raw
    allowed = {"command", "args", "env"} if local else {"url", "headers"}
    if set(raw) - allowed or local == ("url" in raw):
        raise _invalid("plugin server is either command, args, env or url, headers")
    target = raw["command"] if local else raw["url"]
    if not isinstance(target, str) or not target.strip():
        raise _invalid("plugin server needs a command or a url")
    if not local and not target.startswith(("https://", "http://127.0.0.1", "http://localhost")):
        raise _invalid("plugin server url must use https")
    args = raw.get("args", [])
    if not isinstance(args, list) or any(not isinstance(a, str) for a in args):
        raise _invalid("plugin server args must be strings")
    pairs = raw.get("env" if local else "headers", {})
    if not isinstance(pairs, dict) or any(not isinstance(v, str) for v in pairs.values()):
        raise _invalid("plugin server env and headers must map names to strings")
    spec = json.loads(json.dumps(raw))
    if local and not os.path.isabs(target):
        # Programs of packages installed with klanker are often not on PATH.
        beside = shutil.which(target, path=os.path.dirname(sys.executable))
        spec["command"] = beside or target
    return spec


def _bound(workspace, spec: dict[str, Any], plugin_id: str) -> dict[str, Any]:
    """The server entry, tied to its workspace. One klanker process serves
    many workspaces, so the process environment names the wrong one."""
    if "command" not in spec:
        return spec
    here = str(copy_dir(workspace, plugin_id))
    args = [arg.replace(HERE, here) for arg in spec.get("args", [])]
    return {**spec, "args": args, "env": {**spec.get("env", {}), "AGENTS_WORKSPACE": workspace.id}}


def _files(folder: Path) -> dict[str, bytes]:
    """The files of the plugin's window and of its own program. Links are
    refused, they could lead anywhere."""
    out: dict[str, bytes] = {}
    for part in (folder / "dist", folder / "server"):
        for path in [part, *sorted(part.rglob("*"))]:
            rel = path.relative_to(folder).as_posix()
            if path.is_symlink():
                raise VerbError("forbidden", "a plugin may not contain links", {"path": rel})
            if path.is_file() and "__pycache__" not in path.parts:
                out[rel] = path.read_bytes()
    return out


def _digest(manifest: dict[str, Any], files: dict[str, bytes]) -> str:
    rows = {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}
    text = json.dumps([manifest, server_spec(manifest), rows], sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def digest(manifest: dict[str, Any], folder: Path) -> str:
    """What an agreement is tied to, for a plugin that lies in ``folder``."""
    return _digest(manifest, _files(folder))


def permissions(workspace, manifest: dict[str, Any]) -> dict[str, Any] | None:
    """What switching the plugin on allows, in a form a person can read.

    ``digest`` ties the agreement to exactly this server and these files."""
    spec = server_spec(manifest)
    if spec is None:
        return None
    text = json.dumps(spec)
    out: dict[str, Any] = {
        "secrets": sorted(set(_SECRET.findall(text))),
        "digest": _digest(manifest, _files(_source(workspace, manifest["id"]))),
        "agent_tools": manifest.get("agent_tools") is not False,
    }
    if "command" in spec:
        out["runs"] = " ".join([spec["command"], *spec.get("args", [])])
    else:
        out["connects"] = spec["url"]
    return out


def _check_target(workspace, spec: dict[str, Any]) -> None:
    from agents_workspace.secrets import INFRA_SECRET_KEYS

    text = json.dumps(spec)
    taken = sorted(set(_SECRET.findall(text)) & set(INFRA_SECRET_KEYS))
    if taken:
        raise VerbError("forbidden", "a plugin may not receive the keys of this computer", {"secrets": taken})
    if "command" not in spec:
        return
    command = spec["command"]
    if not os.path.isabs(command) and ("/" in command or "\\" in command):
        raise _invalid("plugin server command must be a program name or an absolute path")
    for part in spec.get("args", []):
        if HERE in part and (not part.startswith(f"{HERE}/server/") or ".." in Path(part).parts):
            raise _invalid(f"a plugin's own program lies in {HERE}/server/", path=part)
    root = Path(workspace.dir).resolve()
    for part in [command, *spec.get("args", [])]:
        path = Path(part.split("=", 1)[-1]).expanduser()
        if path.is_absolute() and path.resolve().is_relative_to(root):
            raise VerbError(
                "forbidden",
                "a plugin server may not run files from the workspace, install it as a program",
                {"path": part},
            )


def _config_path(workspace) -> Path:
    return Path(workspace.host.dir) / "mcp" / f"ws-{workspace.id}.json"


def _read(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as exc:
        raise VerbError("internal", "the MCP file of this workspace cannot be read", {"file": path.name}) from exc
    if not isinstance(data, dict) or not isinstance(data.get("mcpServers", {}), dict):
        raise VerbError("internal", "the MCP file of this workspace has an unknown form", {"file": path.name})
    return data


def _write(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp-{os.getpid()}-{threading.get_ident()}")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def _source(workspace, plugin_id: str) -> Path:
    from .plugins import _plugins_root

    return _plugins_root(workspace) / plugin_id


def copy_dir(workspace, plugin_id: str) -> Path:
    """Where the agreed copy of a plugin lies.

    Agents reach nothing below ``mcp`` (``agents_workspace.denied_paths``)."""
    return Path(workspace.host.dir) / "mcp" / "plugins" / f"ws-{workspace.id}" / plugin_id


def is_confirmed(workspace, manifest: dict[str, Any]) -> bool:
    """A plugin without a server needs no agreement."""
    try:
        if server_spec(manifest) is None:
            return True
        copy = json.loads((copy_dir(workspace, manifest["id"]) / "plugin.json").read_text(encoding="utf-8"))
    except (VerbError, OSError, ValueError):
        return False
    return copy == manifest


def is_changed(workspace, manifest: dict[str, Any]) -> bool:
    """The plugin runs something, and its files are not those agreed to."""
    if server_spec(manifest) is None:
        return False
    return digest(manifest, _source(workspace, manifest["id"])) != digest(manifest, copy_dir(workspace, manifest["id"]))


def confirm(workspace, manifest: dict[str, Any], accept: Any, caller_class: str) -> None:
    """Keep the agreed copy once a person agreed to exactly this plugin."""
    spec = server_spec(manifest)
    if spec is None:
        return
    _check_target(workspace, spec)
    if caller_class == "mcp-agent":
        raise VerbError("forbidden", "only a person may let a plugin run a program")
    plugin_id = manifest["id"]
    files = _files(_source(workspace, plugin_id))
    if accept != _digest(manifest, files):
        raise VerbError("conflict", "confirm what this plugin may do first", {"permissions": permissions(workspace, manifest)})
    target = copy_dir(workspace, plugin_id)
    config = _config_path(workspace)
    with _FILE_LOCK:
        # Stops the program of an earlier version.
        revoke(workspace, plugin_id)
        data = _read(config)
        shutil.rmtree(target, ignore_errors=True)
        for name, content in files.items():
            (target / name).parent.mkdir(parents=True, exist_ok=True)
            (target / name).write_bytes(content)
        if manifest.get("agent_tools") is not False:
            data.setdefault("mcpServers", {})[server_name(plugin_id)] = _bound(workspace, spec, plugin_id)
            _write(config, data)
        # Written last: without the manifest there is no agreement.
        _write(target / "plugin.json", manifest)


def revoke(workspace, plugin_id: str) -> None:
    """Take the agreement away again and stop the server."""
    target = copy_dir(workspace, plugin_id)
    config = _config_path(workspace)
    with _FILE_LOCK:
        try:
            spec = server_spec(json.loads((target / "plugin.json").read_text(encoding="utf-8")))
        except (OSError, ValueError, VerbError):
            spec = None
        shutil.rmtree(target, ignore_errors=True)
        data = _read(config)
        if data.get("mcpServers", {}).pop(server_name(plugin_id), None) is not None:
            _write(config, data)
    if spec is not None:
        from runner import mcp_client

        mcp_client.close_mcp_wire(_expanded(workspace, spec, plugin_id))


def _expanded(workspace, spec: dict[str, Any], plugin_id: str) -> dict[str, Any]:
    from agents_workspace import expand_secrets

    return expand_secrets(_bound(workspace, spec, plugin_id), ws=workspace, host=workspace.host, trusted=True)


def call(workspace, manifest: dict[str, Any], tool: str, params: dict[str, Any], caller: dict[str, Any]) -> Any:
    """Call one tool of the plugin's server for a view or a person."""
    plugin_id = manifest["id"]
    spec = server_spec(manifest)
    if spec is None:
        raise VerbError("missing_capability", "this plugin has no server that could run it", {"plugin_id": plugin_id})
    if caller["class"] == "mcp-agent":
        # Agents have the same tool in their own list, where approvals apply.
        raise VerbError("forbidden", "agents use the plugin's tool directly", {"plugin_id": plugin_id, "tool": tool})
    if not is_confirmed(workspace, manifest):
        raise VerbError("forbidden", "confirm what this plugin may do first", {"plugin_id": plugin_id})
    from runner import mcp_client

    name = server_name(plugin_id)
    for path in (Path(workspace.host.dir) / "mcp.json", _config_path(workspace)):
        if not mcp_client.tool_allowed(name, tool, _read(path)):
            raise VerbError("forbidden", "this tool is blocked in the MCP settings", {"plugin_id": plugin_id, "tool": tool})
    try:
        return mcp_client._wire_session(_expanded(workspace, spec, plugin_id), lambda session: session.call_tool(tool, params))
    except Exception as exc:  # noqa: BLE001 - every wire failure reads the same to the caller
        raise VerbError(
            "provider_unavailable",
            f"the plugin's server did not answer: {type(exc).__name__}",
            {"plugin_id": plugin_id, "tool": tool},
        ) from exc

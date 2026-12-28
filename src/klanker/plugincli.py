"""``klanker plugin`` — plugin development + install tooling.

Instrumentalize before automate: validate catches manifest/contract drift
before anything reaches ``plugin.install``; list/install/enable/disable
drive the same ``PluginManager`` the abi dispatcher owns, in-process (the
CLI operator IS the control plane).
"""
from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path

from .kernel.errors import VerbError
from .kernel.plugins import MANIFEST_FILENAME, PluginManager

_TIER_ALLOWED = {
    # contribution kind -> allowed render kinds (doc §3 allowed-tiers)
    "tabs": {"shadow-wc", "iframe-mcp"},
    "overlays": {"shadow-wc", "iframe-mcp"},
    "nativeMounts": {"shadow-wc", "iframe-mcp"},
    "sidebarItems": {"css-only", "shadow-wc", "iframe-mcp"},
    "theme": {"css-only"},
    "background": {"css-only", "shadow-wc", "iframe-mcp"},
    "avatar": {"css-only", "shadow-wc"},
}


def _render_kind(manifest: dict) -> str:
    if manifest.get("render"):
        return manifest["render"]
    return {"L0": "css-only", "L1": "shadow-wc", "L2": "iframe-mcp"}.get(manifest.get("trust_tier"), "shadow-wc")


def validate_dir(plugin_dir: Path) -> list[str]:
    """Manifest + contract checks beyond the kernel's required four.

    Returns a list of problems; empty means the manifest is installable.
    """
    problems: list[str] = []
    manifest_path = plugin_dir / MANIFEST_FILENAME
    if not manifest_path.is_file():
        return [f"missing {MANIFEST_FILENAME}"]
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        return [f"{MANIFEST_FILENAME} is not valid JSON: {exc}"]
    try:
        PluginManager.validate_manifest(manifest)
    except VerbError as exc:
        problems.append(str(exc))
        return problems

    if manifest.get("server") and not manifest.get("contributions"):
        return problems  # brings tools only, there is nothing to draw
    kind = _render_kind(manifest)
    contributions = manifest.get("contributions") or {}
    if contributions and not isinstance(contributions, dict):
        problems.append("contributions must be an object")
        contributions = {}
    for point, allowed in _TIER_ALLOWED.items():
        if contributions.get(point) and kind not in allowed:
            problems.append(f"contribution {point} is not allowed for render kind {kind}")
    if kind == "shadow-wc" and (contributions.get("tabs") or contributions.get("overlays") or contributions.get("nativeMounts")):
        if not manifest.get("element"):
            problems.append("shadow-wc plugin requires an element tag")
    if kind != "css-only":
        entry = manifest.get("entry")
        if not entry:
            problems.append(f"{kind} plugin requires an entry path")
        elif not (plugin_dir / "dist" / entry.replace("./", "")).is_file() and not (plugin_dir / entry.replace("./", "")).is_file():
            problems.append(f"entry {entry} not found under plugin dir or dist/")
    if contributions.get("theme", {}).get("stylesheet") and kind == "css-only":
        sheet = contributions["theme"]["stylesheet"].replace("./", "")
        if not (plugin_dir / "dist" / sheet).is_file() and not (plugin_dir / sheet).is_file():
            problems.append(f"theme stylesheet {sheet} not found")
    return problems


def _manager(host):
    from .kernel.capabilities import CapabilityRegistry

    return PluginManager(host, CapabilityRegistry())


def _workspace(host, ws_ref: str):
    if ws_ref and not host.workspace_exists(ws_ref):
        raise VerbError("not_found", f"unknown workspace: {ws_ref}")
    return host.workspace(ws_ref) if ws_ref else host.select_workspace()


def _enable(mgr, ws, plugin_id: str, yes: bool) -> dict | None:
    """Show what the plugin runs and switch it on once that is agreed to."""
    wanted = mgr.get(ws, plugin_id).get("permissions")
    if wanted is None:
        return mgr.enable(ws, plugin_id)
    print(f"  runs      {wanted['runs']}" if "runs" in wanted else f"  connects  {wanted['connects']}")
    if wanted["secrets"]:
        print(f"  receives  {', '.join(wanted['secrets'])}")
    if not yes:
        if not sys.stdin.isatty():
            print("Error: add --yes to agree", file=sys.stderr)
            return None
        if input("Allow this? [y/N] ").strip().lower() not in ("y", "yes"):
            return None
    return mgr.enable(ws, plugin_id, wanted["digest"])


def main(args) -> int:
    sub = getattr(args, "plugin_cmd", "")
    if sub == "validate":
        plugin_dir = Path(args.dir).expanduser().resolve()
        problems = validate_dir(plugin_dir)
        if problems:
            for p in problems:
                print(f"  FAIL {p}", file=sys.stderr)
            return 1
        print(f"  ok {plugin_dir.name}: manifest valid")
        return 0

    from agents_workspace import Host

    host = Host.from_env()
    ws_ref = getattr(args, "workspace", "") or ""
    try:
        ws = _workspace(host, ws_ref)
    except VerbError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2
    mgr = _manager(host)

    try:
        if sub == "list":
            for row in mgr.list(ws)["plugins"]:
                mark = "enabled" if row["enabled"] else "installed"
                print(f"{row['id']}  {row['version']}  {row['trust_tier']}  {mark}")
            return 0
        if sub == "install":
            plugin_dir = Path(args.dir).expanduser().resolve()
            problems = validate_dir(plugin_dir)
            if problems:
                for p in problems:
                    print(f"  FAIL {p}", file=sys.stderr)
                return 1
            manifest = json.loads((plugin_dir / MANIFEST_FILENAME).read_text(encoding="utf-8"))
            result = mgr.install(ws, manifest, source="local")
            plugin_id = result["plugin_id"]
            # The manifest lands via install(); the bundle payload follows —
            # dist/ is data, not part of the validated manifest write.
            dist_src = plugin_dir / "dist"
            if dist_src.is_dir():
                dist_dst = ws.dir / "plugins" / plugin_id / "dist"
                if dist_dst.exists():
                    shutil.rmtree(dist_dst)
                shutil.copytree(dist_src, dist_dst)
            print(json.dumps(result, indent=2))
            return 0
        if sub == "enable":
            result = _enable(mgr, ws, args.plugin_id, bool(getattr(args, "yes", False)))
            if result is None:
                return 1
            print(json.dumps(result, indent=2))
            return 0
        if sub in ("disable", "uninstall", "reload"):
            result = getattr(mgr, sub)(ws, args.plugin_id)
            print(json.dumps(result, indent=2))
            return 0
    except VerbError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2
    print(f"Error: unknown plugin command: {sub}", file=sys.stderr)
    return 2

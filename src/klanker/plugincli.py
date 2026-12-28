"""``klanker plugin`` — plugin development + install tooling.

Instrumentalize before automate: validate catches manifest/contract drift
before anything reaches ``plugin.install``; list/install/enable/disable
drive the same ``PluginManager`` the abi dispatcher owns, in-process (the
CLI operator IS the control plane).
"""
from __future__ import annotations

import html
import json
import os
import re
import shutil
import sys
from pathlib import Path

from .kernel import plugin_packages, plugin_server
from .kernel.errors import VerbError
from .kernel.plugins import INSTALL_FILENAME, MANIFEST_FILENAME, PluginManager

KIT = Path(__file__).with_name("plugin_kit")
# Where agents write, below their working folder.
DRAFTS = "klanker-plugins"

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
    for arg in (manifest.get("server") or {}).get("args", []):
        if plugin_server.HERE in arg and not Path(arg.replace(plugin_server.HERE, str(plugin_dir))).is_file():
            problems.append(f"server file {arg} not found")
    problems += _window_problems(plugin_dir)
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


def _window_problems(plugin_dir: Path) -> list[str]:
    """What a plugin window would refuse without telling anybody."""
    problems = []
    for page in sorted((plugin_dir / "dist").rglob("*.html")):
        text = page.read_text(encoding="utf-8", errors="replace")
        if re.search(r"<script(?![^>]*\bsrc=)[^>]*>|<[^>]+\son[a-z]+\s*=", text, re.I):
            problems.append(f"{page.name}: code inside the page does not run, move it to a .js file")
        if re.search(r"<(?:script|link|img)[^>]+(?:src|href)=[\"']?(?:https?:)?//", text, re.I):
            problems.append(f"{page.name}: files from the internet do not load, put them into dist/")
    for script in sorted((plugin_dir / "dist").rglob("*.js")):
        if re.search(r"\b(?:localStorage|sessionStorage|indexedDB|fetch|XMLHttpRequest)\b", script.read_text(encoding="utf-8", errors="replace")):
            problems.append(f"{script.name}: the window has no network and no browser storage, use klanker.save, klanker.load or server/main.py")
    return problems


def _build(ws, step: str, args) -> int:
    """How an agent builds: it writes a draft in its own folder, and saving
    puts the draft into the workshop. Only a person switches it on."""
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", args.id):
        raise VerbError("invalid_request", "the id may have small letters, digits and hyphens")
    if args.id in plugin_packages.packaged():
        raise VerbError("conflict", f"{args.id} comes with an installed package, take another id")
    # A chat on a repository works in its own checkout, named in the environment.
    from agents_workspace import Workspace

    workdir = Path(Workspace.from_env().workdir)
    draft = workdir / DRAFTS / args.id
    kept = Path(ws.plugins) / args.id
    if step == "save":
        if not draft.is_dir():
            raise VerbError("not_found", f"no draft in {DRAFTS}/{args.id}, start with new or open")
        problems = validate_dir(draft)
        if not problems and json.loads((draft / MANIFEST_FILENAME).read_text(encoding="utf-8"))["id"] != args.id:
            problems = [f"the id in {MANIFEST_FILENAME} must stay {args.id}"]
        if problems:
            # An agent gets to see only stderr of a failed call.
            print("\n".join(["Not saved. Fix this and save again:", *problems]), file=sys.stderr)
            return 1
        save_draft(draft, kept)
        print("Saved. The person switches it on in the Workshop. To change it again, open it first.")
        return 0
    if step == "open":
        if not (kept / MANIFEST_FILENAME).is_file():
            raise VerbError("not_found", f"there is no plugin {args.id} in this workspace")
        if not draft.exists():
            shutil.copytree(kept, draft, ignore=shutil.ignore_patterns(INSTALL_FILENAME, "state.json", "__pycache__"))
    else:
        if (kept / MANIFEST_FILENAME).is_file():
            raise VerbError("conflict", f"{args.id} exists already, open it to change it")
        new_dir(draft, args.name, args.program == "true")
    print((KIT / "GUIDE.md").read_text(encoding="utf-8"))
    print(f"Your draft, below your working folder {workdir}:")
    for path in sorted(draft.rglob("*")):
        if path.is_file():
            print(f"  {path.relative_to(workdir).as_posix()}")
    return 0


def save_draft(draft: Path, kept: Path) -> None:
    """Swap the draft in as a whole. Whether it is on stays as it was."""
    from .kernel.plugin_server import _files

    files = {**_files(draft), MANIFEST_FILENAME: (draft / MANIFEST_FILENAME).read_bytes()}
    for name in (INSTALL_FILENAME, "state.json"):
        if (kept / name).is_file():
            files[name] = (kept / name).read_bytes()
    fresh, old = (kept.with_name(f".{part}-{kept.name}-{os.getpid()}") for part in ("staging", "residue"))
    try:
        for name, data in files.items():
            (fresh / name).parent.mkdir(parents=True, exist_ok=True)
            (fresh / name).write_bytes(data)
        if kept.exists():
            os.replace(kept, old)
        os.replace(fresh, kept)
    finally:
        shutil.rmtree(fresh, ignore_errors=True)
        shutil.rmtree(old, ignore_errors=True)
    shutil.rmtree(draft)


def new_dir(target: Path, name: str = "", program: bool = False) -> None:
    """Copy the working example into a new folder."""
    plugin_id = target.name
    if target.exists():
        raise VerbError("conflict", f"{target} already exists")
    name = name.strip() or plugin_id
    shutil.copytree(KIT / "dist", target / "dist")
    page = target / "dist" / "index.html"
    page.write_text(page.read_text(encoding="utf-8").replace("__NAME__", html.escape(name)), encoding="utf-8")
    manifest: dict = {
        "schema": "plugin/v1",
        "id": plugin_id,
        "name": name,
        "version": "1.0.0",
        "trust_tier": "L2",
        "render": "iframe-mcp",
        "entry": "./dist/index.html",
        "icon": {"kind": "symbol", "value": "activity"},
        "needs": ["state:synced-store"],
        "contributions": {"tabs": [{"id": "main", "title": name}]},
    }
    if program:
        shutil.copytree(KIT / "server", target / "server")
        manifest["server"] = {"command": "python3", "args": ["{plugin}/server/main.py"]}
        manifest["agent_tools"] = False
        manifest["provides"] = [{"id": f"{plugin_id}.computer", "tool": "computer"}]
    (target / MANIFEST_FILENAME).write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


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
        if sub in ("new", "open", "save"):
            return _build(ws, sub, args)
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

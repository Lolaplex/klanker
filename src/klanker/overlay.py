"""Install Klanker Cordis module overlays into AGENTS_MODULES_DIR."""

from __future__ import annotations

import json
import logging
import shutil
from pathlib import Path

from agents_workspace import Workspace

log = logging.getLogger(__name__)

BUNDLED = Path(__file__).resolve().parent / "modules"
OVERLAY_ALWAYS = frozenset({
    "mcp.schedule.add.json", "mcp.schedule.change.json", "mcp.schedule.list.json", "mcp.schedule.remove.json",
    "mcp.mail.list.json", "mcp.mail.read.json", "mcp.mail.draft.json",
    "mcp.plugin.new.json", "mcp.plugin.open.json", "mcp.plugin.save.json",
})
_done: set[Path] = set()


def _canonical_a2a_peer_manifest() -> tuple[str, dict] | None:
    """Canonical packaged agents-harness ``a2a.peer`` manifest, when present."""
    try:
        from importlib import resources

        text = resources.files("runner").joinpath("modules/a2a.peer.json").read_text(encoding="utf-8")
        data = json.loads(text)
        if isinstance(data, dict) and data.get("name") == "a2a.peer":
            return text, data
    except Exception:  # noqa: BLE001 - agents-harness absent/minimal install
        return None
    return None


def _workspace_module_dirs(host_or_ws) -> list[Path]:
    if hasattr(host_or_ws, "modules"):
        return [Path(host_or_ws.modules)]
    if hasattr(host_or_ws, "list_workspaces"):
        try:
            return [Path(ws.modules) for ws in host_or_ws.list_workspaces()]
        except Exception:  # noqa: BLE001 - caller shape was close, fail empty
            return []
    path = Path(host_or_ws)
    if (path / "modules").is_dir():
        return [path / "modules"]
    if (path / "workspaces").is_dir():
        return [ws / "modules" for ws in (path / "workspaces").iterdir() if ws.is_dir()]
    return [path]


def heal_stale_stub_modules(host_or_ws) -> list[Path]:
    """Replace legacy stub ``modules/a2a.peer.json`` files with harness truth.

    Returns healed manifest paths. A missing agents-harness canonical copy is
    a loud no-op, never a deletion: the stale file remains visible evidence.
    """
    canonical = _canonical_a2a_peer_manifest()
    if canonical is None:
        log.warning("a2a peer stub heal requested but agents-harness canonical manifest is unavailable")
        return []
    canonical_text, _manifest = canonical
    healed: list[Path] = []
    for modules in _workspace_module_dirs(host_or_ws):
        target = modules / "a2a.peer.json"
        try:
            raw = target.read_text(encoding="utf-8")
        except OSError:
            continue
        compact = raw.replace(" ", "").replace("\n", "")
        if '"stub":true' not in compact:
            continue
        try:
            if raw != canonical_text:
                target.write_text(canonical_text, encoding="utf-8")
            healed.append(target)
            log.warning("healed stale stub a2a.peer module at %s from canonical agents-harness manifest", target)
        except OSError as exc:
            log.warning("stale stub a2a.peer module at %s could not be healed: %s", target, exc)
    return healed


def overlay_dir(workspace: Workspace | None = None) -> Path:
    return (workspace or Workspace.from_env()).modules


def install_overlay(target: Path | None = None, *, generate: bool = True) -> Path:
    dest = target or overlay_dir()
    dest.mkdir(parents=True, exist_ok=True)
    if BUNDLED.is_dir():
        for src in sorted(BUNDLED.glob("*.json")):
            out = dest / src.name
            if src.name in OVERLAY_ALWAYS or not out.exists():
                shutil.copy2(src, out)
    if generate:
        from .helpjson import generate_overlays

        generate_overlays(dest)
    heal_stale_stub_modules(type("_WsModules", (), {"modules": dest})())
    return dest


def ensure_default_overlay(workspace: Workspace | None = None, *, generate: bool = True) -> Path:
    """Install the overlay for ``workspace`` once per process per directory."""
    dest = overlay_dir(workspace)
    if dest in _done:
        return dest
    install_overlay(dest, generate=generate)
    _done.add(dest)
    return dest


def ensure_workspace_overlay(ws: Workspace) -> Path:
    """Install the bundled overlay into one workspace's modules dir."""
    return install_overlay(ws.modules)

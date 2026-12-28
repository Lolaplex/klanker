"""Plugins that come with an installed Python package.

A package that is useful on its own can bring a thin window for klanker. It
names a folder with ``plugin.json`` and ``dist/`` in its metadata::

    [project.entry-points."klanker.plugins"]
    calendar = "agents_calendar.klanker_plugin"

The plugin page then offers it. Nothing of the package is imported for that.
"""
from __future__ import annotations

import json
import sys
from importlib import metadata, util
from pathlib import Path
from typing import Any

GROUP = "klanker.plugins"


def _folder(target: str) -> Path | None:
    """The folder of ``package.sub`` without running the package's code."""
    top, *rest = target.split(".")
    spec = util.find_spec(top)
    for place in (spec.submodule_search_locations or []) if spec else []:
        folder = Path(place).joinpath(*rest)
        if (folder / "plugin.json").is_file():
            return folder
    return None


def packaged() -> dict[str, dict[str, Any]]:
    """``{plugin id: {"folder", "manifest"}}`` of all installed packages."""
    from .plugins import PluginManager

    found: dict[str, dict[str, Any]] = {}
    for entry in metadata.entry_points(group=GROUP):
        try:
            folder = _folder(entry.value)
            if folder is None:
                continue
            manifest = PluginManager.validate_manifest(json.loads((folder / "plugin.json").read_text(encoding="utf-8")))
        except Exception as exc:  # noqa: BLE001 - one broken package must not hide the others
            print(f"plugin of package entry {entry.name!r} ignored: {type(exc).__name__}: {exc}", file=sys.stderr)
            continue
        found.setdefault(manifest["id"], {"folder": folder, "manifest": manifest})
    return found

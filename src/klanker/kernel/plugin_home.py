"""Whose a plugin is, and where its files lie.

A plugin belongs to a person (``<host>/users/<uid>/plugins``) and is there in
all their own workspaces. A workspace with other members shows only what was
put into it (``<ws>/plugins``), so nobody sees the apps of somebody else.

Both folders travel to other computers like rules and skills do
(``ufilesync``). What came from another computer lies in the generated
``projection`` folder, so files are looked up here and never by path.
"""
from __future__ import annotations

import logging
import os
import shutil
import threading
from dataclasses import dataclass
from pathlib import Path

from agents_workspace.fileoverlay import effective_entries

log = logging.getLogger(__name__)

DOMAIN = "plugins"
MANIFEST_FILENAME = "plugin.json"
INSTALL_FILENAME = "install.json"
# Stays on this computer: a remnant of the time before ``.local``.
_LOCAL = {"state.json"}
_LOCK = threading.RLock()


@dataclass(frozen=True)
class Home:
    scope: str  # "user" or "workspace"
    base: Path

    @property
    def root(self) -> Path:
        return self.base / DOMAIN


def is_shared(workspace) -> bool:
    from agents_workspace.userplane import is_shared_workspace

    return is_shared_workspace(workspace)


def person(host, *, create: bool = False) -> Home | None:
    """The collection of the person this computer belongs to."""
    from ..ownership import owner_uid

    try:
        uid = owner_uid(host, create=create)
        return Home("user", Path(host.users_dir) / uid) if uid else None
    except (AttributeError, TypeError):  # a host without persons
        return None


def of_workspace(workspace) -> Home:
    plugins = getattr(workspace, "plugins", None)
    return Home("workspace", Path(plugins).parent if plugins is not None else Path(workspace.dir))


def homes(workspace) -> list[Home]:
    """Where to look for plugins, the first place that has one wins."""
    own = None if is_shared(workspace) else person(getattr(workspace, "host", None))
    return [home for home in (own, of_workspace(workspace)) if home is not None]


def write_home(workspace) -> Home:
    """Where a new plugin goes."""
    own = None if is_shared(workspace) else person(getattr(workspace, "host", None), create=True)
    return own or of_workspace(workspace)


def listing(home: Home) -> dict[str, dict[str, Path]]:
    """Every plugin folder with its files, by their name inside the folder."""
    out: dict[str, dict[str, Path]] = {}
    for rel, entry in effective_entries(home.root).items():
        folder, _, name = rel.partition("/")
        if name and not folder.startswith(".") and name not in _LOCAL and "__pycache__" not in name:
            out.setdefault(folder, {})[name] = entry.path
    return {folder: files for folder, files in out.items() if MANIFEST_FILENAME in files}


def find(workspace, plugin_id: str) -> tuple[Home, dict[str, Path]] | None:
    for home in homes(workspace):
        files = listing(home).get(plugin_id)
        if files is not None:
            return home, files
    return None


def scope(workspace, plugin_id: str) -> str:
    found = find(workspace, plugin_id)
    return found[0].scope if found else "workspace"


def write(home: Home, plugin_id: str, name: str, data: bytes) -> None:
    """Write one file so that it counts from now on, also against a version
    from another computer whose clock is ahead."""
    path = home.root / plugin_id / name
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}-{threading.get_ident()}")
    tmp.write_bytes(data)
    os.replace(tmp, path)
    _win(home, [f"{plugin_id}/{name}"])


def _win(home: Home, rels: list[str]) -> None:
    from agents_workspace.fileoverlay import read_projection_manifest

    rows = read_projection_manifest(home.root)
    for rel in rels:
        path, row = home.root / rel, rows.get(rel)
        if row and path.is_file() and row["ms"] >= path.stat().st_mtime_ns // 1_000_000:
            os.utime(path, ns=((row["ms"] + 1) * 1_000_000,) * 2)


def save(home: Home, plugin_id: str, files: dict[str, bytes]) -> None:
    """Put a whole plugin in place of the one that is there, in one step."""
    folder = home.root / plugin_id
    fresh, old = (folder.with_name(f".{part}-{plugin_id}-{os.getpid()}-{threading.get_ident()}") for part in ("staging", "residue"))
    with _LOCK:
        before = set(listing(home).get(plugin_id) or {})
        try:
            for name, data in files.items():
                (fresh / name).parent.mkdir(parents=True, exist_ok=True)
                (fresh / name).write_bytes(data)
            for name in _LOCAL:
                if (folder / name).is_file():
                    shutil.copy2(folder / name, fresh / name)
            if folder.exists():
                os.replace(folder, old)
            try:
                os.replace(fresh, folder)
            except BaseException:
                if old.exists():
                    os.replace(old, folder)
                raise
        finally:
            shutil.rmtree(fresh, ignore_errors=True)
        shutil.rmtree(old, ignore_errors=True)
        _win(home, [f"{plugin_id}/{name}" for name in files])
        drop(home, plugin_id, before - set(files))


def drop(home: Home, plugin_id: str, names) -> None:
    """Delete files here and on the other computers."""
    names = set(names)
    for name in names:
        try:
            (home.root / plugin_id / name).unlink()
        except OSError:
            pass
    left = names & {rel.partition("/")[2] for rel in effective_entries(home.root) if rel.startswith(f"{plugin_id}/")}
    if not left:
        return
    from agents_store.db import connect

    from ..ufilesync import delete_replicated_file, render_domain

    conn = connect(home.base / "store.db")
    try:
        for name in left:
            delete_replicated_file(conn, DOMAIN, f"{plugin_id}/{name}")
        render_domain(conn, home.base, DOMAIN)
    finally:
        conn.close()


def adopt(workspace) -> None:
    """Plugins a person took into a workspace of their own, before plugins
    belonged to persons, move into their collection. What they saved and what
    they agreed to on this computer moves along."""
    here = of_workspace(workspace)
    if is_shared(workspace) or not here.root.is_dir():
        return
    mine = person(getattr(workspace, "host", None))
    if mine is None:
        return
    from . import plugin_server
    from .state import copy_scope

    with _LOCK:
        have = listing(mine)
        for plugin_id, files in listing(here).items():
            if plugin_id in have or INSTALL_FILENAME not in files:
                continue
            try:
                agreed = plugin_server.agreed_dir(workspace, "workspace", plugin_id)
                kept = plugin_server.agreed_dir(workspace, "user", plugin_id)
                save(mine, plugin_id, {name: path.read_bytes() for name, path in files.items()})
                copy_scope(here.base / "store.db", mine.base / "store.db", plugin_id)
                if agreed.is_dir() and not kept.exists():
                    kept.parent.mkdir(parents=True, exist_ok=True)
                    os.replace(agreed, kept)
                drop(here, plugin_id, {MANIFEST_FILENAME, INSTALL_FILENAME})
            except Exception:  # noqa: BLE001 - it stays where it is and works there
                log.warning("plugin %s stays in workspace %s", plugin_id, workspace.id, exc_info=True)

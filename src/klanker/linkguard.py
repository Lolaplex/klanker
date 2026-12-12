"""Shared link/reparse-point detection for file-scanning sync lanes.

Windows directory junctions (``mklink /J``) are reparse points, NOT
symlinks: ``Path.is_symlink()`` returns False for them, yet ``os.walk``
and pathlib globbing descend into them.  Any scan lane guarding only
``is_symlink()`` therefore leaks whatever the junction points at into
replicated datoms — including host secrets a junction was aimed at
(QA wave F1).  Junctions need no admin rights on Windows, so every
scan point must treat reparse points exactly like symlinks.
"""
from __future__ import annotations

import os
import stat
from pathlib import Path

FILE_ATTRIBUTE_REPARSE_POINT = 0x400


def is_link_or_reparse(path) -> bool:
    """True for symlinks/junctions/reparse points without following them."""
    try:
        st = os.lstat(path)
    except OSError:
        return False
    if stat.S_ISLNK(st.st_mode):
        return True
    attrs = getattr(st, "st_file_attributes", 0)
    return bool(attrs & FILE_ATTRIBUTE_REPARSE_POINT)


def unlink_link_or_reparse(path) -> None:
    """Remove a link/reparse object itself, never its target."""
    try:
        os.unlink(path)
        return
    except (IsADirectoryError, PermissionError):
        pass
    os.rmdir(path)


def escapes_through_link(path, root) -> bool:
    """True if any ancestor of ``path`` from ``root`` (inclusive) downward
    is a link/reparse point — i.e. the file does not actually live inside
    ``root``'s own tree even though its path suggests so.  ``path`` itself
    is NOT checked; use :func:`is_link_or_reparse` for the leaf.  Paths
    outside ``root`` count as escapes."""
    path, root = Path(path), Path(root)
    try:
        rel = path.relative_to(root)
    except ValueError:
        return True
    if is_link_or_reparse(root):
        return True
    cur = root
    for part in rel.parts[:-1]:
        cur = cur / part
        if is_link_or_reparse(cur):
            return True
    return False


def scan_blocked(path, root) -> bool:
    """True if ``path`` must not enter a sync projection: the file itself
    or any directory component down from ``root`` is a link/reparse."""
    return is_link_or_reparse(path) or escapes_through_link(path, root)

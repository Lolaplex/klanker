"""Keep the user's memory files the same on every device.

Agents read and edit the real files in ``memory/``. The store carries them
between devices, so a file must also follow the store, not only feed it:

* edited here since the last agreement -> it is imported (``project_memory``);
* newer in the store, and that version was made from ours -> we take it over;
* both differ without a common history (a new device joins, or both were
  edited offline) -> the store version stays, except that a profile nobody
  filled in never wins. The other version is kept in ``memory/conflicts/``.

Every import notes in ``tx.note`` which version it was made from. This is how
a device knows that a newer version already contains its own.
"""
from __future__ import annotations

import hashlib
import logging
import os
import re
import tempfile
from functools import lru_cache
from pathlib import Path

log = logging.getLogger(__name__)

CONFLICT_DIR = "conflicts"
_NOTE = "memory-from:"


def digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def note_for(previous: str | None) -> str:
    return _NOTE + (digest(previous) if previous is not None else "")


def is_unfilled(rel: str, text: str) -> bool:
    """A profile or project list that still has nothing of the user in it."""
    if rel == "USER.md":
        return re.search(r"(?m)^- Name:[ \t]*$", text) is not None
    if rel == "PROJECTS.md":
        rows = [line for line in text.splitlines() if line.lstrip().startswith("|")]
        return all(re.fullmatch(r"[|\s:-]*", row) or re.match(r"\s*\|\s*slug\s*\|", row)
                   for row in rows)
    return False


@lru_cache(maxsize=1)
def _templates() -> frozenset[str]:
    try:
        import agents_memory

        root = Path(agents_memory.__file__).parent / "bundled" / "examples"
        return frozenset(p.read_text(encoding="utf-8").strip() for p in root.glob("*.md"))
    except (ImportError, OSError):
        return frozenset()


def _versions(conn, entity: str) -> list[tuple[str, str, str]]:
    """``(text, digest of the version it was made from, writer)``, newest first."""
    rows = conn.execute(
        "SELECT d.v, COALESCE(t.note, ''), t.origin_actor FROM datom d JOIN tx t ON t.id = d.tx"
        " WHERE d.e = ? AND d.a = 'mem:text' AND d.added = 1 ORDER BY d.ord DESC",
        (entity,)).fetchall()
    return [(str(text), str(note)[len(_NOTE):] if str(note).startswith(_NOTE) else "",
             str(writer or "")) for text, note, writer in rows]


def _contains(versions: list[tuple[str, str, str]], ours: str) -> bool:
    """Was the newest version made from ours, directly or through others?"""
    if not versions:
        return False
    parents: dict[str, set[str]] = {}
    for text, parent, _writer in versions:
        parents.setdefault(digest(text), set()).add(parent)
    todo, done = [versions[0][1]], set()
    while todo:
        item = todo.pop()
        if item == ours:
            return True
        if item and item not in done:
            done.add(item)
            todo.extend(parents.get(item, ()))
    return False


def _write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def _keep_copy(root: Path, rel: str, text: str) -> None:
    if text.strip() in _templates():
        return
    path = Path(rel)
    name = "-".join(path.with_suffix("").parts)
    _write(root / CONFLICT_DIR / f"{name}.{digest(text)[:8]}{path.suffix}", text)
    log.warning("memory/%s differed between devices; the other version is in memory/%s/",
                rel, CONFLICT_DIR)


def follow_store(conn, user_dir: Path, files, read, current: dict[str, str],
                 writer: str) -> set[str]:
    """Bring the files in line with the store; return the entities not to import.

    ``files`` holds ``(path, rel)``, ``read`` returns ``(entity, text)`` as it
    would be imported, ``current`` maps an entity to its text in the store,
    ``writer`` is the name this device imports under.
    """
    from .msgsync import _load_cursors, _save_cursors

    root = Path(user_dir) / "memory"
    cursors = _load_cursors(user_dir)
    before = dict(cursors.get("memory_files") or {})
    agreed, settled = dict(before), set()
    for path, rel in files:
        unit = read(path, rel)
        if unit is None or unit[0] not in current:
            continue
        entity, text = unit
        stored, name = current[entity], rel.as_posix()
        ours, theirs = digest(text), digest(stored)
        if ours != theirs:
            versions = _versions(conn, entity)
            if agreed.get(entity) == theirs or (versions and versions[0][2] == writer):
                continue  # edited here since: import it
            contained = _contains(versions, ours)
            if not contained and is_unfilled(name, stored) and not is_unfilled(name, text):
                _keep_copy(root, name, stored)
                continue  # ours is the filled one: import it
            settled.add(entity)
            try:
                raw = path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            if raw.rstrip("\n") != text.rstrip("\n"):
                # The file holds secrets that never reach the store, or it
                # changed just now: do not write over it.
                continue
            if not contained:
                _keep_copy(root, name, text)
            _write(path, stored)
        settled.add(entity)
        agreed[entity] = theirs
    if agreed != before:
        cursors["memory_files"] = agreed
        _save_cursors(user_dir, cursors)
    return settled

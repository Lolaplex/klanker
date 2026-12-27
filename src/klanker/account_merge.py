"""Two accounts of one person become one when their computers are paired.

Each computer starts with an account of its own. Pairing as an own device
proves that both belong to the same person, so the account with the larger
id gives way. Every device applies that rule alone and reaches the same
result, whatever the order of pairing.

The account that gives way is copied, never deleted: its folder stays where
it is.
"""
from __future__ import annotations

import logging
from pathlib import Path

log = logging.getLogger("klanker.accounts")

_FOLDERS = ("memory", "rules", "skills", "persona-templates", "specialists",
            "schedules")
_FILES = ("main_client.json", "calendar.json", "config.json")


def gives_way(local_uid: str, peer_uid: str) -> bool:
    return bool(peer_uid) and peer_uid < local_uid


def _journal(host) -> Path:
    return Path(host.run) / "account-merges.json"


def record_merge(host, old: str, new: str) -> None:
    from agents_relay.state import read_json, write_json_atomic

    path = _journal(host)
    data = read_json(path) or {}
    # An earlier merge into the account that now gives way moves along.
    data = {k: new if v == old else v for k, v in data.items()}
    data[old] = new
    path.parent.mkdir(parents=True, exist_ok=True)
    write_json_atomic(path, data)


def settle_merges(host, *, node: str = "local") -> list[str]:
    """Finish recorded merges. Returns the accounts that are done.

    Files wait until the kept account has arrived from the other computer.
    Copying earlier would let a file replace the other computer's version.
    """
    from agents_relay.state import read_json, write_json_atomic

    from .ownership import owner_uid, user_store_only_derivable_control_plane

    path = _journal(host)
    data = read_json(path) or {}
    done = []
    for old, new in sorted(data.items()):
        if owner_uid(host, create=False) != new:
            continue
        for ws in host.list_workspaces():
            try:
                _move_workspace(ws, old, new, node=node)
            except Exception as exc:  # noqa: BLE001 - one workspace never blocks the rest
                log.warning("ws %s: account merge retries: %s", ws.id, exc)
                break
        else:
            if user_store_only_derivable_control_plane(host.user(new)):
                continue
            merge_files(Path(host.users_dir) / old, Path(host.users_dir) / new)
            done.append(old)
            log.info("account %s is now part of %s", old, new)
    if done:
        write_json_atomic(path, {k: v for k, v in data.items() if k not in done})
    return done


def _move_workspace(ws, old: str, new: str, *, node: str) -> None:
    """Chats, membership and owner marks of ``old`` now name ``new``."""
    import json

    from agents_relay.workspaces import _read_session_meta, stamp_session_uid
    from agents_workspace.members import read_members_strict, write_members

    from .ownership import (_atomic_json_write, _connect_store_readonly,
                            read_workspace_members, upsert_workspace_member)

    sessions = {sid for sid, row in _read_session_meta(ws).items()
                if isinstance(row, dict) and row.get("uid") == old}
    if Path(ws.store_db).is_file():
        conn = _connect_store_readonly(Path(ws.store_db))
        try:
            sessions |= {str(e).split(":", 1)[1] for (e,) in conn.execute(
                "SELECT e FROM v_current WHERE a = 'session:uid' AND v = ?",
                (old,))}
        finally:
            conn.close()
        rows = {r["uid"]: r for r in read_workspace_members(ws)}
        row = rows.get(old)
        if row and row["status"] != "revoked":
            if rows.get(new, {}).get("status") != "active":
                upsert_workspace_member(
                    ws, new, role=row["role"] or "member", granted_by=new,
                    status=row["status"], node=node)
            upsert_workspace_member(
                ws, old, role=row["role"], granted_by=new, status="revoked",
                node=node)
    for sid in sorted(sessions):
        if not stamp_session_uid(ws, sid, new):
            raise RuntimeError(f"chat {sid} could not be moved")

    members = read_members_strict(ws)
    moved, seen = [], {str(m.get("id")) for m in members}
    for member in members:
        member = dict(member)
        if member.get("user_id") == old:
            member["user_id"] = new
        if member.get("id") == old:
            if new in seen:
                continue
            member["id"] = new
        moved.append(member)
    if moved != members:
        write_members(ws, moved)

    path = Path(ws.dir) / "workspace.json"
    meta = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}
    marks = [k for k in ("owner_uid", "owner_user") if meta.get(k) == old]
    if marks:
        _atomic_json_write(path, {**meta, **dict.fromkeys(marks, new)})


def merge_files(source: Path, target: Path) -> None:
    """Copy what the kept account lacks. Notes gain the missing lines, any
    other file that both have keeps the version of the kept account."""
    files = [source / name for name in _FILES]
    for folder in _FOLDERS:
        files += sorted((source / folder).rglob("*"))
    for src in files:
        rel = src.relative_to(source)
        if not src.is_file() or src.is_symlink() \
                or rel.parts[:2] == ("memory", "projection"):
            continue
        dst = target / rel
        body = src.read_bytes()
        if dst.is_file():
            if src.suffix.lower() != ".md" or rel.parts[0] != "memory":
                continue
            merged = merge_notes(dst.read_text(encoding="utf-8"),
                                 body.decode("utf-8"))
            if merged == dst.read_text(encoding="utf-8"):
                continue
            body = merged.encode("utf-8")
        dst.parent.mkdir(parents=True, exist_ok=True)
        tmp = dst.with_name(f".{dst.name}.merge")
        tmp.write_bytes(body)
        tmp.replace(dst)


def merge_notes(kept: str, other: str) -> str:
    """``kept`` plus the lines only ``other`` has, under the same heading."""
    lines = kept.rstrip("\n").split("\n")
    known = {" ".join(line.split()) for line in lines}
    missing: dict[str, list[str]] = {}
    heading = ""
    for line in _without_frontmatter(other).split("\n"):
        if line.startswith("#"):
            heading = line.rstrip()
        elif line.strip() and " ".join(line.split()) not in known:
            missing.setdefault(heading, []).append(line.rstrip())
    for heading, extra in missing.items():
        at = next((i for i, line in enumerate(lines)
                   if heading and line.rstrip() == heading), None)
        if at is None:
            lines += ["", *([heading, ""] if heading else []), *extra]
            continue
        end = next((i for i in range(at + 1, len(lines))
                    if lines[i].startswith("#")), len(lines))
        while end > at + 1 and not lines[end - 1].strip():
            end -= 1
        lines[end:end] = extra
    return "\n".join(lines) + "\n" if missing else kept


def _without_frontmatter(text: str) -> str:
    if text.startswith("---\n") and "\n---\n" in text[4:]:
        return text[4:].split("\n---\n", 1)[1]
    return text

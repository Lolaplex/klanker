"""First-launch progress for one user, stored on the host.

The record lives on the host store (``<host>/store.db``) as one
``user:onboarding`` value, on the entity ``user:<id>``. Every workspace
store on this host gets the same value. The attribute is in the sync
domain, so another device that shares a workspace receives it. A read
with an empty host store adopts that mirror.

This follows the host-store pattern used for the persona face: the host
file is the copy this machine reads, and the workspace file is what
moves. ``users.json`` stays on the never-sync boundary and is only a
source of user ids.

Decision: Fabian, chat, 2026-11-30. The flow runs once per user. A later
launch resumes the last step. Settings can restart it.

Steps, in order: intro, questionnaire, setup, persona.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

ONBOARDING_ATTR = "user:onboarding"
USER_ID_ATTR = "user:id"
STEPS = ("intro", "questionnaire", "setup", "persona")
_USER_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$")


class OnboardingError(ValueError):
    """The start record cannot be read or stored."""


def fresh_record(user_id: str) -> dict[str, Any]:
    """A user who has not started."""
    return {"v": 1, "done": False, "step": "intro", "user": _check_user(user_id)}


def resume_step(record: dict[str, Any]) -> str | None:
    """The step to open, or None when the flow is finished or unnamed."""
    if record.get("ambiguous") or record.get("done"):
        return None
    step = record.get("step")
    if step not in STEPS:
        raise OnboardingError("The start record is not valid.")
    return step


def advance_record(record: dict[str, Any]) -> dict[str, Any]:
    """Move one step. The last step sets the done flag."""
    current = _plain(record)
    if current["done"]:
        return current
    index = STEPS.index(current["step"])
    if index + 1 >= len(STEPS):
        return {**current, "done": True}
    return {**current, "step": STEPS[index + 1], "done": False}


def back_record(record: dict[str, Any]) -> dict[str, Any]:
    """Move to the previous step. The first step stays put."""
    current = _plain(record)
    if current["done"]:
        return {**current, "done": False, "step": STEPS[-1]}
    index = STEPS.index(current["step"])
    if index == 0:
        return current
    return {**current, "step": STEPS[index - 1], "done": False}


def restart_record(record: dict[str, Any]) -> dict[str, Any]:
    """Clear the done flag and return to the first step."""
    current = _plain(record)
    return fresh_record(current["user"])


def apply_action(record: dict[str, Any], action: str) -> dict[str, Any]:
    if action == "advance":
        return advance_record(record)
    if action == "back":
        return back_record(record)
    if action == "restart":
        return restart_record(record)
    raise OnboardingError("The action is not valid.")


def public_view(record: dict[str, Any], *, ambiguous: bool = False) -> dict[str, Any]:
    if ambiguous:
        return {
            "ok": True,
            "done": False,
            "step": "intro",
            "user": "",
            "steps": list(STEPS),
            "ambiguous": True,
        }
    plain = _plain(record)
    return {
        "ok": True,
        "done": plain["done"],
        "step": plain["step"],
        "user": plain["user"],
        "steps": list(STEPS),
        "ambiguous": False,
    }


def read_progress(*, workspace: str = "", user: str = "") -> dict[str, Any]:
    """The stored progress. An empty host store adopts a workspace mirror."""
    host = _host()
    _check_workspace(host, workspace)
    user_id = resolve_user(host, user)
    direct = _read_user(host, user_id)
    if direct is not None:
        return public_view(direct)
    if user_id == "local":
        found = _scan_known(host)
        if len(found) > 1:
            return public_view(fresh_record("local"), ambiguous=True)
        if len(found) == 1:
            adopted = next(iter(found.values()))
            _save(host, adopted)
            return public_view(adopted)
    return public_view(fresh_record(user_id))


def apply_progress(action: str, *, workspace: str = "", user: str = "") -> dict[str, Any]:
    """Apply one action and store the result on the host and its mirrors."""
    if action not in ("advance", "back", "restart"):
        raise OnboardingError("The action is not valid.")
    host = _host()
    _check_workspace(host, workspace)
    current = read_progress(workspace=workspace, user=user)
    if current.get("ambiguous"):
        raise OnboardingError("Name the user.")
    nxt = apply_action(current, action)
    _save(host, nxt)
    return public_view(nxt)


def resolve_user(host, explicit: str) -> str:
    """Explicit id, else the only user on the host, else ``local``."""
    raw = (explicit or "").strip()
    if raw:
        return _check_user(raw)
    names = listed_users(host)
    if len(names) > 1:
        raise OnboardingError("Name the user.")
    if len(names) == 1:
        return names[0]
    return "local"


def listed_users(host) -> list[str]:
    path = host.users_file()
    if not path.is_file():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise OnboardingError("The user record is not valid.") from exc
    users = data.get("users") if isinstance(data, dict) else None
    if not isinstance(users, dict):
        return []
    out: list[str] = []
    for key in users:
        text = str(key or "").strip()
        if text:
            out.append(_check_user(text))
    return out


def _plain(record: dict[str, Any]) -> dict[str, Any]:
    user_id = _check_user(str(record.get("user") or ""))
    step = record.get("step")
    done = record.get("done")
    if step not in STEPS or not isinstance(done, bool):
        raise OnboardingError("The start record is not valid.")
    return {"v": 1, "done": done, "step": step, "user": user_id}


def _check_user(user_id: str) -> str:
    if not _USER_ID.match(user_id or ""):
        raise OnboardingError("The user id is not valid.")
    return user_id


def _check_workspace(host, workspace: str) -> None:
    name = (workspace or "").strip()
    if not name:
        return
    try:
        ws = host.workspace(name)
    except ValueError as exc:
        raise OnboardingError("The workspace is not on this host.") from exc
    if not Path(ws.dir).is_dir():
        raise OnboardingError("The workspace is not on this host.")


def _host():
    from agents_workspace import Host

    return Host.from_env()


def _host_file(host) -> Path:
    return Path(host.dir) / "store.db"


def _mirror_files(host) -> list[Path]:
    root = Path(host.workspaces_dir)
    if not root.is_dir():
        return []
    return [child / "store.db" for child in sorted(root.iterdir()) if child.is_dir()]


def _connect(path: Path, create: bool):
    if not create and not path.is_file():
        return None
    if create:
        path.parent.mkdir(parents=True, exist_ok=True)
    from agents_store.db import connect

    from .store_domains import ensure_domains

    conn = connect(path)
    ensure_domains(conn)
    return conn


def _read_user(host, user_id: str) -> dict[str, Any] | None:
    """Host copy first. A workspace-only value is copied up and kept."""
    host_rec = _read_one(_host_file(host), user_id)
    if host_rec is not None:
        return host_rec
    for path in _mirror_files(host):
        mirrored = _read_one(path, user_id)
        if mirrored is not None:
            _write_raw(_host_file(host), mirrored)
            return mirrored
    return None


def _scan_known(host) -> dict[str, dict[str, Any]]:
    found: dict[str, dict[str, Any]] = {}
    paths = [_host_file(host), *_mirror_files(host)]
    for path in paths:
        for user_id, record in _scan(path):
            found.setdefault(user_id, record)
    return found


def _scan(path: Path) -> list[tuple[str, dict[str, Any]]]:
    conn = _connect(path, create=False)
    if conn is None:
        return []
    try:
        rows = conn.execute(
            "SELECT e, v FROM v_current WHERE a = ?",
            (ONBOARDING_ATTR,),
        ).fetchall()
    finally:
        conn.close()
    out: list[tuple[str, dict[str, Any]]] = []
    for eid, raw in rows:
        if not isinstance(eid, str) or not eid.startswith("user:"):
            continue
        user_id = eid[len("user:") :]
        out.append((user_id, _parse_stored(raw, user_id)))
    return out


def _read_one(path: Path, user_id: str) -> dict[str, Any] | None:
    conn = _connect(path, create=False)
    if conn is None:
        return None
    try:
        from agents_store.store import Store

        raw = Store(conn, "onboarding").view(f"user:{user_id}").get(ONBOARDING_ATTR)
    finally:
        conn.close()
    if raw in (None, ""):
        return None
    return _parse_stored(raw, user_id)


def _parse_stored(raw: Any, user_id: str) -> dict[str, Any]:
    if not isinstance(raw, str) or not raw:
        raise OnboardingError("The start record is not valid.")
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise OnboardingError("The start record is not valid.") from exc
    if not isinstance(data, dict):
        raise OnboardingError("The start record is not valid.")
    if data.get("user") != user_id:
        raise OnboardingError("The start record is not valid.")
    return _plain(data)


def _save(host, record: dict[str, Any]) -> None:
    plain = _plain(record)
    _write_raw(_host_file(host), plain)
    for path in _mirror_files(host):
        _write_raw(path, plain)


def _write_raw(path: Path, record: dict[str, Any]) -> None:
    plain = _plain(record)
    conn = _connect(path, create=True)
    if conn is None:
        raise OnboardingError("The start record store is not available.")
    try:
        from agents_store.contracts import Change
        from agents_store.store import Store

        store = Store(conn, "onboarding")
        eid = f"user:{plain['user']}"
        if not _entity_exists(conn, eid):
            minted = store.transact(
                [Change(e=None, a=USER_ID_ATTR, v=plain["user"])],
                wrapper="store",
                entity=eid,
                note="user record",
            )
            if minted.refusals:
                raise OnboardingError("The start record store did not accept the record.")
        payload = json.dumps(plain, sort_keys=True, separators=(",", ":"))
        current = store.view(eid).get(ONBOARDING_ATTR)
        if payload == current:
            return
        saved = store.transact(
            [Change(e=eid, a=ONBOARDING_ATTR, v=payload)],
            wrapper="store",
            note="user onboarding",
        )
        if saved.refusals:
            raise OnboardingError("The start record store did not accept the record.")
    finally:
        conn.close()


def _entity_exists(conn, eid: str) -> bool:
    row = conn.execute("SELECT 1 FROM entity WHERE id = ? LIMIT 1", (eid,)).fetchone()
    return row is not None

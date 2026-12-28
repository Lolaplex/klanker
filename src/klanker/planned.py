"""Everything that runs by itself, in one list: reminders, routines, watches.

Reading, changing and deleting work from every computer of the owner, not only
from the one an entry was made on.
"""

from __future__ import annotations

import json
import logging
import shlex
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

log = logging.getLogger(__name__)

_CHANGEABLE = ("text", "prompt", "watch", "at", "cron", "timezone", "paused", "provider", "model")


class _Plane:
    """One schedules folder: a workspace, or the personal one."""

    def __init__(self, owner: Any, scope: str) -> None:
        self.owner, self.scope = owner, scope
        self.root = Path(owner.schedules)
        self.workspace = "" if scope == "user" else str(owner.id)
        self.label = "" if scope == "user" else str(owner.label or owner.id)


def _planes() -> list[_Plane]:
    from agents_workspace import Workspace

    from .routine import _user_schedule_owner

    out = [_Plane(ws, "workspace") for ws in Workspace.list_all()]
    personal = _user_schedule_owner()
    if personal is not None:
        out.append(_Plane(personal, "user"))
    return out


def _entries(plane: _Plane) -> list[tuple[dict[str, Any], str]]:
    from agents_workspace.fileoverlay import effective_entries

    rows = []
    if not plane.root.is_dir():
        return rows
    for rel, entry in effective_entries(plane.root).items():
        if "/" in rel or rel.startswith(".") or not rel.endswith(".json") or rel == "tick-state.json":
            continue
        try:
            data = json.loads(entry.path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            continue
        if isinstance(data, dict) and (data.get("at") or data.get("cron")):
            rows.append((data, rel))
    return rows


def next_run(job: dict[str, Any], now: datetime | None = None) -> str:
    """The next time this entry is due, or "" when it is paused or unreadable."""
    from runner.schedule import match_cron_field, parse_due_time

    from .routine import _zone, configured_timezone_name

    if job.get("paused"):
        return ""
    now = now or datetime.now(timezone.utc)
    try:
        if job.get("at"):
            return parse_due_time(str(job["at"])).isoformat()
        minute, hour, day, month, weekday = str(job.get("cron") or "").split()
        zone = _zone(str(job.get("timezone") or configured_timezone_name()))
        start = now.astimezone(zone).replace(second=0, microsecond=0) + timedelta(minutes=1)
        hours = [h for h in range(24) if match_cron_field(hour, h)]
        minutes = [m for m in range(60) if match_cron_field(minute, m)]
        for offset in range(367):
            date = start.date() + timedelta(days=offset)
            if not match_cron_field(month, date.month):
                continue
            noon = datetime(date.year, date.month, date.day, 12, tzinfo=zone)
            if not _day_matches(day, weekday, noon):
                continue
            for h in hours:
                for m in minutes:
                    due = datetime(date.year, date.month, date.day, h, m, tzinfo=zone)
                    if due >= start:
                        return due.isoformat()
    except (TypeError, ValueError):
        pass
    return ""


def _day_matches(day: str, weekday: str, noon: datetime) -> bool:
    from runner.schedule import is_cron_due

    return is_cron_due(f"* * {day} * {weekday}", noon)


def _device_names() -> dict[str, str]:
    from agents_workspace import Host

    from .ownership import read_user_devices_with_machines

    names: dict[str, str] = {}
    try:
        host = Host.from_env()
        uid = str(host.owner_user_id(create=False) or "")
        for row in read_user_devices_with_machines(host, uid) if uid else []:
            label = str(row.get("display_name") or row.get("label") or "").strip()
            ids = [row.get("host_id"), row.get("device_id"), *(row.get("credential_ids") or [])]
            names.update({str(i): label for i in ids if i and label})
    except Exception:  # noqa: BLE001 - a missing name must not hide the list
        log.debug("device names unavailable", exc_info=True)
    return names


def _runs_on(plane: _Plane, names: dict[str, str]) -> dict[str, Any]:
    from .routine import (
        _execution_owner_label,
        _user_routine_execution_workspace,
        execution_owner_allows,
        user_execution_owner_allows,
    )

    ws = _user_routine_execution_workspace() if plane.scope == "user" else plane.owner
    here = user_execution_owner_allows() if plane.scope == "user" else execution_owner_allows(ws)
    owner = _execution_owner_label(ws)
    return {"runs_here": bool(here), "runs_on": names.get(owner, "")}


def _runs(plane: _Plane, name: str) -> list[dict[str, Any]]:
    from .routine import list_schedule_runs

    store = Path(plane.owner.store_db)
    if not store.is_file():
        return []
    try:
        if plane.scope != "user":
            return list_schedule_runs(plane.owner, name=name, limit=5)
        from agents_store.db import connect

        conn = connect(store)
        try:
            return list_schedule_runs(conn, name=name, limit=5)
        finally:
            conn.close()
    except Exception:  # noqa: BLE001 - a missing replica reads as never run
        return []


def _row(plane: _Plane, job: dict[str, Any], rel: str, place: dict[str, Any]) -> dict[str, Any]:
    name = rel[: -len(".json")]
    routine = job.get("kind") == "routine"
    runs = _runs(plane, name)
    return {
        "name": name,
        "type": "watch" if job.get("watch") else "routine" if routine else "reminder",
        "text": str(job.get("prompt") if routine else job.get("text") or ""),
        "scope": plane.scope,
        "workspace": plane.workspace,
        "workspace_label": plane.label,
        **{key: str(job.get(key) or "") for key in ("at", "cron", "timezone", "watch", "provider", "model")},
        "paused": bool(job.get("paused")),
        "next_run": next_run(job),
        "last_run": runs[0] if runs else None,
        "recent_runs": runs,
        **place,
    }


def rows() -> list[dict[str, Any]]:
    """Every planned entry of every workspace and the person, the next one first."""
    names, out = _device_names(), []
    for plane in _planes():
        entries = _entries(plane)
        place = _runs_on(plane, names) if entries else {}
        out.extend(_row(plane, job, rel, place) for job, rel in entries)
    return sorted(out, key=lambda row: (not row["next_run"], _instant(row["next_run"]), row["name"]))


def _instant(value: str) -> float:
    return datetime.fromisoformat(value).timestamp() if value else 0.0


def _find(name: str, workspace: str, scope: str) -> tuple[_Plane, dict[str, Any], str]:
    from .routine import slugify

    # Reminders keep the case of their name, routines do not.
    wanted = {f"{name}.json", f"{slugify(name)}.json"}
    hits = [
        (plane, job, rel)
        for plane in _planes()
        if (not scope or plane.scope == scope) and (not workspace or plane.workspace == workspace)
        for job, rel in _entries(plane)
        if rel in wanted
    ]
    if not hits:
        raise FileNotFoundError(f"nothing planned is called {name!r}")
    if len(hits) > 1:
        places = ", ".join(plane.label or "personal" for plane, _job, _rel in hits)
        raise ValueError(f"{name!r} exists more than once ({places}); name the workspace")
    return hits[0]


def _may_change(plane: _Plane) -> None:
    from .routine import execution_owner_allows

    if plane.scope != "user" and plane.owner.is_shared() and not execution_owner_allows(plane.owner):
        raise PermissionError("this workspace is shared; only its owner changes what is planned there")


def change(name: str, fields: dict[str, Any], *, workspace: str = "", scope: str = "") -> dict[str, Any]:
    """Change some fields of an entry and keep all others."""
    from runner.schedule import parse_due_time

    from .routine import _write_job, configured_timezone_name

    unknown = set(fields) - set(_CHANGEABLE)
    if unknown:
        raise ValueError(f"cannot change {', '.join(sorted(unknown))}")
    plane, job, rel = _find(name, workspace, scope)
    _may_change(plane)
    routine = job.get("kind") == "routine"
    new = {key: value.strip() if isinstance(value, str) else value for key, value in fields.items() if value is not None}
    if "text" in new and routine:
        new["prompt"] = new.pop("text")
    if "prompt" in new and not routine:
        raise ValueError("a reminder has a fixed text and no prompt")
    if new.get("at") and new.get("cron"):
        raise ValueError("pass either at or cron")
    for key in ("text", "prompt"):
        if key in new and not new[key]:
            raise ValueError("the text must not be empty")
    if "watch" in new and not job.get("watch"):
        raise ValueError("only a watch has an address to watch")
    if new.get("timezone"):
        from zoneinfo import ZoneInfo

        ZoneInfo(new["timezone"])
    zone = str(new.get("timezone") or job.get("timezone") or configured_timezone_name())
    if new.get("cron"):
        _check_cron(new["cron"])
        if job.pop("at", None):
            job["one_shot"], job["cadence"] = False, "cron"
    elif new.get("at"):
        if job.get("watch"):
            raise ValueError("a watch looks regularly")
        new["at"] = parse_due_time(new["at"], timezone_name=zone).isoformat()
        job.pop("cron", None)
        job["one_shot"], job["cadence"] = True, "one_shot"
    if "text" in new:
        job["verb"] = _with_body(str(job.get("verb") or ""), new["text"])
    job.update({key: value for key, value in new.items() if value != "" or key in ("provider", "model")})
    if job.get("watch") and "watch" in new:
        from . import watch

        watch.forget(name, plane.owner)
    plane.root.mkdir(parents=True, exist_ok=True)
    _write_job(plane.root / rel, job)
    return _row(plane, job, rel, _runs_on(plane, _device_names()))


def add(body: dict[str, Any]) -> dict[str, Any]:
    """New entry from the interface: ``remind`` says a text, ``do`` lets an
    agent work, ``watch`` does so after a change."""
    from agents_workspace import Host

    from .remind import add_reminder
    from .routine import add_routine

    value = {key: str(body.get(key) or "").strip() for key in ("type", "name", "text", "watch", "at", "cron", "timezone", "workspace")}
    kind, workspace = value["type"], value["workspace"]
    if kind not in ("remind", "do", "watch"):
        raise ValueError("type must be remind, do or watch")
    if value["cron"]:
        _check_cron(value["cron"])
    host = Host.from_env()
    home = workspace or host.home_workspace_id()
    # A second entry of the same name would silently replace the first.
    name = _free_name(value["name"] or " ".join(value["text"].split()[:5]) or value["watch"])
    if kind == "remind":
        job = add_reminder(
            at=value["at"] or None, cron=value["cron"], text=value["text"], user="web", name=name,
            timezone_name=value["timezone"], channel="web", workspace=home)
        scope = "workspace"
    else:
        # A watch belongs to a workspace, work without one is personal.
        scope = "workspace" if workspace or kind == "watch" else "user"
        if kind == "watch" and not value["watch"]:
            raise ValueError("name what to watch")
        job = add_routine(
            name=name, prompt=value["text"], user="web", channel="web", scope=scope,
            at=value["at"] or None, cron=value["cron"] or None, timezone_name=value["timezone"],
            watch=value["watch"] if kind == "watch" else "",
            ws=host.workspace(home) if scope == "workspace" else None)
    plane, saved, rel = _find(str(job["name"]), home if scope == "workspace" else "", scope)
    return _row(plane, saved, rel, _runs_on(plane, _device_names()))


def _free_name(wish: str) -> str:
    from .routine import slugify

    base = slugify(wish)[:40].strip("-_") or "entry"
    taken = {rel[: -len(".json")] for plane in _planes() for _job, rel in _entries(plane)}
    name, number = base, 2
    while name in taken:
        name, number = f"{base}-{number}", number + 1
    return name


def _check_cron(cron: str) -> None:
    fields = cron.split()
    if len(fields) != 5:
        raise ValueError("cron needs five fields: minute hour day month weekday")
    if not next_run({"cron": cron, "timezone": "UTC"}):
        raise ValueError(f"cron never fires: {cron}")


def _with_body(verb: str, text: str) -> str:
    """The command of a reminder carries its text; put the new one in."""
    argv = shlex.split(verb)
    for flag in ("--body", "--message", "--text"):
        if flag in argv[:-1]:
            argv[argv.index(flag) + 1] = text
            return " ".join(shlex.quote(part) for part in argv)
    raise ValueError("this entry runs a command and has no text")


def remove(name: str, *, workspace: str = "", scope: str = "") -> dict[str, Any]:
    """Delete an entry on every computer. Returns what was deleted."""
    plane, job, rel = _find(name, workspace, scope)
    _may_change(plane)
    path = plane.root / rel
    _delete_everywhere(plane, rel)
    for leftover in (path, path.with_suffix(".lock"), path.with_suffix(path.suffix + ".last")):
        leftover.unlink(missing_ok=True)
    if job.get("watch"):
        from . import watch

        watch.forget(rel[: -len(".json")], plane.owner)
    return _row(plane, job, rel, {})


def _delete_everywhere(plane: _Plane, rel: str) -> None:
    """Record the deletion for the other computers.

    Without it the entry would come back from the one it was made on.
    """
    store = Path(plane.owner.store_db)
    if not store.is_file():
        return
    from agents_store.db import connect

    from .ufilesync import (
        delete_replicated_schedule,
        render_user_ufiles,
        render_workspace_ufiles,
    )

    conn = connect(store)
    try:
        if delete_replicated_schedule(conn, rel):
            render = render_user_ufiles if plane.scope == "user" else render_workspace_ufiles
            render(conn, Path(plane.owner.dir))
    finally:
        conn.close()


def main(argv: list[str]) -> int:
    """``klanker remind list|change|remove``: the same for a chat."""
    import argparse
    import sys

    parser = argparse.ArgumentParser(prog="klanker remind")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list", help="Everything that is planned, the next one first")
    change_p = sub.add_parser("change", help="Change time, text or model of an entry, pause or resume it")
    remove_p = sub.add_parser("remove", help="Delete an entry on every computer")
    for one in (change_p, remove_p):
        one.add_argument("name")
        one.add_argument("--workspace", default="", help="Only needed when a name exists more than once")
        one.add_argument("--scope", default="", choices=("", "workspace", "user"))
    for field in _CHANGEABLE:
        change_p.add_argument(f"--{field}", default=None)
    args = parser.parse_args(argv)
    try:
        if args.cmd == "list":
            result: Any = [{k: v for k, v in row.items() if k != "recent_runs" and v not in ("", None)} for row in rows()]
        elif args.cmd == "remove":
            result = {"removed": remove(args.name, workspace=args.workspace, scope=args.scope)}
        else:
            fields = {key: getattr(args, key) for key in _CHANGEABLE if getattr(args, key) is not None}
            if "paused" in fields:
                fields["paused"] = fields["paused"].strip().lower() in ("1", "true", "yes", "on")
            if not fields:
                raise ValueError("name what to change")
            result = change(args.name, fields, workspace=args.workspace, scope=args.scope)
    except (OSError, ValueError, KeyError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0

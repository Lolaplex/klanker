"""Klanker reminder add: canonical notification delivery via relay."""

from __future__ import annotations

import argparse
import json
import os
import shlex
import sys
from typing import Any


def _argv_command(argv: list[str]) -> str:
    return " ".join(shlex.quote(str(part)) for part in argv)


def _workspace_ref(explicit: str = "") -> str:
    chosen = str(explicit or "").strip()
    if chosen:
        return chosen
    chosen = os.environ.get("AGENTS_WORKSPACE", "").strip()
    if chosen:
        return chosen
    try:
        from agents_workspace import Workspace

        return str(Workspace.from_env().id or "").strip()
    except Exception:  # noqa: BLE001 - no resolvable workspace context
        return ""


def build_send_verb(
    user: str,
    text: str,
    channel: str = "",
    chat_target: str = "",
    workspace: str = "",
) -> str:
    """One canonical notification command.

    A target is attached only when the caller supplied a canonical chat
    target, or when this is the legacy Telegram shape: explicit telegram
    channel plus a numeric user id. Local/http users never become Telegram
    DMs by accident.
    """
    from .routine import explicit_routine_target

    target = explicit_routine_target(chat_target)
    ch = str(channel or "").strip()
    if not target and ch == "telegram":
        try:
            target = f"telegram:dm:{int(str(user).strip())}"
        except (TypeError, ValueError):
            target = ""
    argv = [
        "python",
        "-m",
        "agents_relay",
        "notify",
        "--type",
        "reminder",
        "--title",
        "Reminder",
        "--body",
        str(text),
    ]
    ws_ref = _workspace_ref(workspace)
    if ws_ref:
        argv.extend(["--workspace", ws_ref])
    if target:
        argv.extend(["--target", target])
    return _argv_command(argv)


def add_reminder(
    *,
    at: str | None = None,
    text: str = "",
    user: str = "local",
    name: str = "",
    cron: str = "",
    timezone_name: str = "",
    one_shot: bool | None = None,
    channel: str = "",
    chat_target: str = "",
    workspace: str = "",
) -> dict[str, Any]:
    if not (text or "").strip():
        raise ValueError("text is required")
    user = str(user or "").strip() or "local"
    from .routine import resolve_channel
    from runner.schedule import add_schedule

    ch = resolve_channel(channel)
    shot = True if at and one_shot is None else bool(one_shot)
    ws_ref = _workspace_ref(workspace)
    ws_obj = None
    if ws_ref:
        try:
            from agents_workspace import Host

            host = Host.from_env()
            if host.workspace_exists(ws_ref):
                ws_obj = host.workspace(ws_ref)
        except Exception:  # noqa: BLE001 - env default remains valid
            ws_obj = None
    kwargs: dict[str, Any] = {}
    if ws_obj is not None:
        kwargs["workspace"] = ws_obj
    return add_schedule(
        name=name or None,
        at=at,
        cron=cron or None,
        text=text,
        channel=ch,
        user=user,
        timezone_name=timezone_name,
        verb=build_send_verb(
            user,
            text,
            channel=channel,
            chat_target=chat_target,
            workspace=ws_ref,
        ),
        one_shot=shot,
        **kwargs,
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="klanker remind")
    sub = parser.add_subparsers(dest="remind_cmd")
    add_p = sub.add_parser("add", help="Add a one-shot or cron reminder")
    add_p.add_argument("--at", default="", help="Due time ISO or relative (+10m)")
    add_p.add_argument("--text", default="", help="Message body")
    add_p.add_argument("--user", default="", help="Target user on the channel")
    add_p.add_argument("--channel", default="", help="Target channel (http, telegram, local, …)")
    add_p.add_argument("--chat-target", default="", help="Canonical chat target platform:space:channel[:thread]")
    add_p.add_argument("--workspace", default="", help="Workspace id for the canonical notification")
    add_p.add_argument("--name", default="", help="Optional slug")
    add_p.add_argument("--cron", default="", help="Optional 5-part cron")
    add_p.add_argument("--timezone", default="", dest="timezone_name")
    add_p.add_argument("--prompt", default="", help="Routine prompt (full LLM turn) instead of fixed text")
    add_p.add_argument("--watch", default="", help="Web address, file or folder to watch. The prompt runs only after a change")
    add_p.add_argument("--timeout", type=int, default=None, dest="timeout_sec", help="Routine job timeout in seconds (default: approval wait + 330s)")
    add_p.add_argument("--one-shot", action="store_true")
    return parser


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv and argv[0] in ("list", "change", "remove"):
        from . import planned

        return planned.main(argv)
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.remind_cmd != "add":
        parser.print_help()
        return 2
    try:
        if (args.prompt or "").strip() or args.watch.strip():
            if (args.text or "").strip():
                print("Error: pass either --text or --prompt", file=sys.stderr)
                return 2
            from .routine import add_routine

            row = add_routine(
                name=args.name,
                prompt=args.prompt,
                user=args.user,
                at=args.at or None,
                cron=args.cron or None,
                timezone_name=args.timezone_name,
                timeout_sec=args.timeout_sec,
                channel=args.channel,
                chat_target=args.chat_target,
                watch=args.watch,
                provider=os.environ.get("LLM_PROVIDER", ""),
                model=os.environ.get("LLM_MODEL", ""),
                # A watch answers in the chat that asked for it.
                session=os.environ.get("AGENTS_SESSION_ID", "") if args.watch.strip() else "",
            )
        else:
            row = add_reminder(
                at=args.at or None,
                text=args.text,
                user=args.user,
                name=args.name,
                cron=args.cron,
                timezone_name=args.timezone_name,
                one_shot=True if args.one_shot else None,
                channel=args.channel,
                chat_target=args.chat_target,
                workspace=args.workspace,
            )
    except Exception as exc:
        print(f"Error adding reminder: {exc}", file=sys.stderr)
        return 1
    if _runs_elsewhere(args.workspace):
        row = {**row, "note": "Tell the person: schedules of this workspace run on another of their computers, "
                              "only while that one is on."}
    print(json.dumps(row, indent=2, ensure_ascii=False))
    return 0


def _runs_elsewhere(workspace: str) -> bool:
    from agents_workspace import Host

    from .routine import execution_owner_allows

    try:
        ws = Host.from_env().workspace(_workspace_ref(workspace))
        return not execution_owner_allows(ws)
    except Exception:  # noqa: BLE001 - a missing hint must not undo a schedule that was added
        return False

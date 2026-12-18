"""``klanker persona`` operator commands for the signed A2A lane."""
from __future__ import annotations

import json
import sys

from agents_store.db import connect

from .a2a_ops import (
    A2AOperationError,
    conversation_pause_state,
    create_a2a_message,
    list_a2a_failures,
    list_a2a_threads,
    retry_a2a_message,
    set_a2a_pause,
)
from .store_domains import ensure_domains


def _text(value) -> str:
    if isinstance(value, (list, tuple)):
        return " ".join(str(part) for part in value).strip()
    return str(value or "").strip()


def _connect(ws):
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(conn)
    return conn


def _print_error(exc: A2AOperationError) -> int:
    print(f"Error: {exc.message}", file=sys.stderr)
    return 2


def run_persona_a2a(ws, args) -> int:
    """Run one signed-A2A persona subcommand against the local ws store."""
    cmd = str(getattr(args, "persona_cmd", "") or "")
    conn = None
    try:
        conn = _connect(ws)
        if cmd == "send":
            out = create_a2a_message(
                conn,
                ws,
                to_persona=str(getattr(args, "to_persona", "") or ""),
                body=_text(getattr(args, "body", "")),
                from_persona=str(getattr(args, "from_persona", "") or ""),
                conversation_id=str(getattr(args, "conversation", "") or ""),
            )
            print(f"a2a {out['message_id']} -> {getattr(args, 'to_persona', '')} [{out['conversation_id']}]")
            return 0

        if cmd == "reply":
            out = create_a2a_message(
                conn,
                ws,
                body=_text(getattr(args, "body", "")),
                from_persona=str(getattr(args, "from_persona", "") or ""),
                parent_message_id=str(getattr(args, "message_id", "") or ""),
            )
            print(f"a2a {out['message_id']} reply-to {getattr(args, 'message_id', '')} [{out['conversation_id']}]")
            return 0

        if cmd == "threads":
            rows = list_a2a_threads(conn)
            if getattr(args, "json", False):
                print(json.dumps(rows, ensure_ascii=False))
            else:
                for row in rows:
                    count = len(row.get("messages") or [])
                    paused = " paused" if row.get("paused") else ""
                    print(
                        f"{row.get('conversation_id')}  {row.get('status')}{paused}  "
                        f"{row.get('from_persona')} -> {row.get('to_persona')}  "
                        f"{row.get('subject') or '(no subject)'}  ({count} msg)"
                    )
            return 0

        if cmd == "dlq":
            retry_id = str(getattr(args, "retry", "") or "")
            if retry_id:
                out = retry_a2a_message(conn, ws, retry_id)
                print(f"a2a {out['message_id']} retry-of {retry_id} [{out['conversation_id']}]")
                return 0
            rows = list_a2a_failures(conn)
            if getattr(args, "json", False):
                print(json.dumps(rows, ensure_ascii=False))
            else:
                for row in rows:
                    error = f" — {row.get('error')}" if row.get("error") else ""
                    print(
                        f"{row.get('message_id')}  {row.get('state')}  "
                        f"{row.get('from_persona')} -> {row.get('to_persona')}  "
                        f"{row.get('subject') or '(no subject)'}{error}"
                    )
            return 0

        if cmd == "pause":
            conversation_id = str(getattr(args, "conversation", "") or "").strip()
            scope = conversation_id or "workspace"
            if getattr(args, "on", False) or getattr(args, "off", False):
                paused = bool(getattr(args, "on", False))
                set_a2a_pause(conn, paused=paused, conversation_id=conversation_id)
                print(f"a2a {scope} {'paused' if paused else 'resumed'}")
                return 0
            paused = conversation_pause_state(conn, conversation_id or "*")
            print(f"a2a {scope} {'paused' if paused else 'active'}")
            return 0

        print(f"Error: unknown persona a2a command: {cmd}", file=sys.stderr)
        return 2
    except A2AOperationError as exc:
        return _print_error(exc)
    except (ValueError, TypeError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2
    finally:
        if conn is not None:
            conn.close()

"""Klanker CLI."""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys
import uuid
import threading
from pathlib import Path


log = logging.getLogger("klanker")


def __getattr__(name: str):
    """Lazy re-exports: keep ``import klanker.__main__`` cheap while test and
    embedding code can still patch ``klanker.__main__.Nucleus``."""
    if name == "Nucleus":
        from .nucleus import Nucleus

        return Nucleus
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def note_custom_loop_cmd() -> None:
    """A pre-set LOOP_CMD skips Klanker's prompt file and ``klanker.turn`` shims."""
    custom = os.environ.get("LOOP_CMD", "").strip()
    if not custom:
        return
    log.warning(
        "LOOP_CMD=%s bypasses Klanker's system prompt and argv shims (klanker.turn)",
        custom,
    )


def _cli_chat_turn(
    nucleus,
    *,
    message: str,
    user: str,
    provider: str | None = None,
    seal: bool = False,
    workdir: str = "",
    persona: str = "",
    session: str = "",
    detached: bool = False,
) -> int:
    """Route one operator chat turn to its execution fabric.

    Default: the in-process abi/v1 kernel projection — a ``cli``-class caller
    submits ``turn.submit``, the turn rides the kernel registry and the
    (workspace, session) lease fabric exactly like HTTP turns, and rendering
    is a bus subscription (``klanker.cli_turns``).  ``KLANKER_ABI_TURNS=0``
    escapes to the legacy direct-subprocess executor, which remains the
    contract ``bg`` sessions and other ``Nucleus.run_turn`` callers use.
    """
    from .legacy_turns import abi_turns_enabled

    if abi_turns_enabled():
        from .cli_turns import run_kernel_chat_turn

        return run_kernel_chat_turn(
            message=message,
            user=user,
            provider=provider,
            seal=seal,
            workdir=workdir,
            persona=persona,
            session=session,
            detached=detached,
        )
    actor = {}
    try:
        from agents_workspace import Workspace

        from .actorplane import owner_actor

        actor = owner_actor(Workspace.from_env())
    except Exception:  # noqa: BLE001 - no provable operator owner is planeless
        actor = {}
    return nucleus.run_turn(
        message=message,
        user=user,
        provider=provider,
        seal=seal,
        workdir=workdir,
        persona=persona,
        session=session or None,
        detached=detached,
        actor=actor,
    )


def _clean_web_token(raw: str) -> str:
    """Match agents-relay's environment token normalization exactly."""
    return raw.strip().strip("'\"").strip()


def _maybe_generate_web_token(no_auth: bool) -> str:
    """Secure-by-default web token: mint once per host, print URL, else "".

    An explicit ``RELAY_WEB_TOKEN`` always wins. ``--no-auth`` or
    ``RELAY_NO_AUTH=1`` is the only way to serve unprotected. Otherwise the
    token is stored in the host secret vault (``RELAY_WEB_TOKEN``,
    ``scope="host"``) with a one-release read-only fallback to legacy
    ``~/.klanker/relay-secret``.
    """
    no_auth = no_auth or os.environ.get("RELAY_NO_AUTH", "").strip().lower() in (
        "1", "true", "yes", "on")
    if _clean_web_token(os.environ.get("RELAY_WEB_TOKEN", "")):
        return ""
    if no_auth:
        os.environ["RELAY_NO_AUTH"] = "1"
        return ""
    import secrets

    from agents_workspace import Host, resolve_secret, write_secret

    host_obj = Host.from_env()
    token = _clean_web_token(resolve_secret("RELAY_WEB_TOKEN", host=host_obj, scope="host"))
    need_persist = False
    if not token:
        pin = Path.home() / ".klanker" / "relay-secret"
        try:
            token = _clean_web_token(pin.read_text("utf-8"))
        except OSError:
            token = ""
        if token:
            need_persist = True
    if not token:
        token = secrets.token_urlsafe(24)
        need_persist = True
    if need_persist:
        try:
            write_secret("RELAY_WEB_TOKEN", token, host=host_obj, scope="host")
        except OSError as exc:
            log.warning("failed to persist RELAY_WEB_TOKEN to host vault: %s", exc)
    os.environ["RELAY_WEB_TOKEN"] = token
    os.environ.setdefault("RELAY_SECRET", token)
    bind_host = os.environ.get("RELAY_HOST", "127.0.0.1")
    port = os.environ.get("RELAY_PORT", "8787")
    display_host = "localhost" if bind_host == "127.0.0.1" else bind_host
    return f"http://{display_host}:{port}/?token={token}"


def apply_workdir(raw: str | None) -> int | None:
    """Point this process and its spawned turns at a working directory.

    ``--workdir`` is the session cwd/jail (``AGENTS_WORKDIR``). Returns an
    exit code when the path is unusable, otherwise ``None``.
    """
    text = (raw or "").strip()
    if not text:
        return None
    try:
        resolved = Path(text).expanduser().resolve(strict=True)
    except (OSError, RuntimeError):
        print(f"Error: workdir does not exist: {text}", file=sys.stderr)
        return 2
    if not resolved.is_dir():
        print(f"Error: workdir is not a directory: {text}", file=sys.stderr)
        return 2
    os.environ["AGENTS_WORKDIR"] = str(resolved)
    os.environ["AGENTS_WORKDIR_LOCK"] = "1"
    return None


def apply_workspace(raw: str | None) -> int | None:
    """Select the data workspace by id (``AGENTS_WORKSPACE=<id>``).

    An existing directory is accepted one release as the old workdir meaning
    (``--workdir`` now), with a deprecation warning.
    """
    text = (raw or "").strip()
    if not text:
        return None
    import warnings

    from agents_workspace import Host

    host = Host.from_env()
    if host.workspace_exists(text):
        os.environ["AGENTS_WORKSPACE"] = text
        return None
    candidate = Path(text).expanduser()
    if candidate.is_dir():
        warnings.warn(
            "--workspace <dir> is deprecated as a workdir; "
            "use --workdir for a directory and --workspace <id> for a "
            "data workspace (alias removed after one release)",
            DeprecationWarning,
        )
        os.environ["AGENTS_WORKDIR"] = str(candidate.resolve())
        os.environ["AGENTS_WORKDIR_LOCK"] = "1"
        return None
    print(f"Error: unknown workspace id: {text}", file=sys.stderr)
    return 2


def _non_negative_int(raw: str) -> int:
    try:
        val = int(raw)
    except ValueError:
        val = -1
    if val < 0:
        raise argparse.ArgumentTypeError(
            f"must be an integer >= 0 (0 = no limit): {raw!r}")
    return val


def _persona_closed_error(ws, persona: str) -> str:
    # User-facing peer-policy refusal for direct persona contact.
    from agents_workspace.inbox import persona_meta

    meta = persona_meta(ws, persona)
    if meta.get("accepts_messages") is False:
        return f"persona {persona} does not accept messages"
    return ""


def _wake_persona_task(ws, task: dict, *, timeout_sec: int = 900) -> dict:
    # Run one handed-off task synchronously and persist its terminal state.
    # agents_relay.wake is daemon-threaded; a one-shot CLI must not exit first.
    from agents_relay import wake as relay_wake
    from agents_relay.loop_client import run_loop_turn

    task_id = str(task.get("id") or "")
    owner = str(task.get("owner") or task.get("to_persona") or "")
    relay_wake._write_status(ws, task_id, "running", note="wake spawned")
    status, result, summary = "failed", "", ""
    try:
        res = run_loop_turn(
            channel="handoff",
            user=str(task.get("user") or task.get("from_persona") or "handoff"),
            message=relay_wake._prompt(task),
            persona=owner,
            workspace=ws.id,
            session=f"routine:handoff:{task_id}",
            timeout_sec=timeout_sec,
            extra_env={
                "AGENTS_PERSONA": owner,
                "AGENTS_PERSONA_HOP": str(int(task.get("hop") or 0)),
                "AGENTS_THREAD_ID": str(task.get("thread_id") or ""),
            },
        )
        rc = int(getattr(res, "returncode", 1) or 0)
        reply = str(getattr(res, "reply", "") or "").strip()
        status = "done" if rc == 0 else "failed"
        result = reply or f"turn exit {rc}"
        summary = reply
    except Exception as exc:  # wake failure is task state, not a traceback wall
        result = str(exc)
    relay_wake._finish(ws, task_id, status, result, summary)
    task["status"] = status
    task["result"] = result
    task["reply_summary"] = summary
    return task


def _persona_ask_command(ws, args) -> int:
    import json as _json

    from agents_relay.loop_client import run_loop_turn
    from agents_workspace.inbox import create_task

    refusal = _persona_closed_error(ws, args.to)
    if refusal:
        print(f"Error: {refusal}", file=sys.stderr)
        return 2
    session = f"routine:ask:{uuid.uuid4().hex[:12]}"
    try:
        task = create_task(
            ws, args.to, args.question,
            user=getattr(args, "user", "") or "user",
            mode="ask",
            status="running",
        )
    except ValueError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2
    try:
        res = run_loop_turn(
            channel="persona.ask",
            user=getattr(args, "user", "") or "user",
            message=args.question,
            persona=args.to,
            workspace=ws.id,
            session=session,
            timeout_sec=int(getattr(args, "timeout", 120) or 120),
            extra_env={"AGENTS_THREAD_ID": str(task.get("thread_id") or "")},
        )
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2
    rc = int(getattr(res, "returncode", 1) or 0)
    reply = str(getattr(res, "reply", "") or "").strip()
    from agents_relay import wake as relay_wake

    relay_wake._finish(ws, str(task.get("id") or ""), "done" if rc == 0 else "failed", reply or f"turn exit {rc}", reply)
    if getattr(args, "json", False):
        print(_json.dumps({"ok": rc == 0, "to": args.to, "reply": reply, "session": session}, ensure_ascii=False))
    elif reply:
        print(reply)
    if rc != 0:
        err = str(getattr(res, "stderr", "") or "").strip()
        if err:
            print(err, file=sys.stderr)
        return rc or 1
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="klanker",
        description="Klanker — Adaptive Agent Shell",
    )
    parser.add_argument("--user", type=str, default="user", help="User alias")
    parser.add_argument("--provider", type=str, default=None, help="LLM provider")
    parser.add_argument("--seal", action="store_true", help="Cryptographically seal tool trace records")
    parser.add_argument(
        "--workspace",
        default=None,
        help="Data workspace id (AGENTS_WORKSPACE); a directory is accepted once as deprecated --workdir alias",
    )
    parser.add_argument(
        "--workdir",
        default=None,
        help="Working directory for this session and spawned turns (AGENTS_WORKDIR)",
    )
    parser.add_argument(
        "--remote",
        default="",
        help="Registered remote id (<host>/clients/remotes.json); connects instead of the local daemon",
    )

    sub = parser.add_subparsers(dest="command")

    # 1. Sense host capabilities
    sense_p = sub.add_parser("sense", help="Probe host environment and available feelers")
    sense_p.add_argument("--json", action="store_true", help="Output JSON format")

    # 1c. Workspace surface validation
    surface_p = sub.add_parser("surface", help="Inspect and validate declarative workspace surface")
    surface_sub = surface_p.add_subparsers(dest="surface_cmd")
    surface_check_p = surface_sub.add_parser("check", help="Validate workspace surface files and boundaries")
    surface_check_p.add_argument("--workspace", default="", help="Workspace id (default: selected workspace)")
    surface_check_p.add_argument("--json", action="store_true", help="Output JSON format")

    # 1b. Dump system prompt
    prompt_p = sub.add_parser("prompt", help="Print the dynamic Klanker system prompt")
    prompt_p.add_argument(
        "--workspace",
        default=None,
        help="Data workspace id (AGENTS_WORKSPACE)",
    )

    # 1b2. Health check
    doctor_p = sub.add_parser("doctor", help="Check config, keys, MCP health, tokens, disk and suite versions")
    doctor_p.add_argument("--json", action="store_true", help="Output JSON format")
    doctor_p.add_argument("--desktop", action="store_true", help="Cross-OS desktop readiness report (readiness.json)")
    doctor_p.add_argument("--output", default="readiness.json", help="readiness.json output filename for --desktop")

    # 1b3. Pull suite packages to latest refs/releases
    update_p = sub.add_parser("update", help="Update all suite packages (git checkouts pull, installs upgrade)")

    drift_p = sub.add_parser("drift", help="Read-only suite drift check vs remote ref")
    drift_p.add_argument("--ref", default="", help="Suite ref to compare (default: SUITE_REF or dev)")
    update_p.add_argument("--check", action="store_true", help="Show the update plan without running it")

    # 1b4. Detached background runner
    bg_p = sub.add_parser("bg", help="Spawn a detached background turn (klanker ps/logs/kill)")
    bg_p.add_argument("task", type=str, help="Task for the background turn")
    bg_p.add_argument("--workspace", default=argparse.SUPPRESS, help="Data workspace id (AGENTS_WORKSPACE)")
    bg_p.add_argument("--workdir", default=argparse.SUPPRESS, help="Working directory (AGENTS_WORKDIR)")
    ps_p = sub.add_parser("ps", help="List background sessions")
    ps_p.add_argument("--workspace", default=argparse.SUPPRESS, help="Filter by workspace id")
    logs_p = sub.add_parser("logs", help="Print a background session's log")
    logs_p.add_argument("id", type=str, help="bg_<id> session id")
    logs_p.add_argument("-f", "--follow", action="store_true", help="Follow the log until the child exits")
    logs_p.add_argument("-n", "--lines", type=int, default=0, help="Only the last N lines")
    kill_p = sub.add_parser("kill", help="Kill a running background session")
    kill_p.add_argument("id", type=str, help="bg_<id> session id")
    bgrun_p = sub.add_parser("_bg-run", help=argparse.SUPPRESS)
    bgrun_p.add_argument("id", type=str)

    # 1c. Audit trace integrity & replay
    audit_p = sub.add_parser("audit", help="Audit trace integrity and replay verification via agents-traces")
    audit_p.add_argument("target", type=str, nargs="?", default="", help="Session ID, trace file path, or empty for all")
    audit_p.add_argument("--json", action="store_true", help="Output JSON format")

    # 2. Interactive or one-turn chat (alias)
    chat_p = sub.add_parser("chat", help="Chat with Klanker (spawns harness turn)")
    chat_p.add_argument("message", type=str, nargs="?", default="", help="Message content")
    chat_p.add_argument("--user", type=str, default="user", help="User alias")
    chat_p.add_argument("--provider", type=str, default=None, help="LLM provider")
    chat_p.add_argument("--seal", action="store_true", help="Cryptographically seal tool trace records")
    chat_p.add_argument(
        "--workspace",
        default=None,
        help="Data workspace id (AGENTS_WORKSPACE)",
    )
    chat_p.add_argument(
        "--workdir",
        default=None,
        help="Working directory for the spawned turn (AGENTS_WORKDIR)",
    )
    chat_p.add_argument(
        "--persona",
        default="",
        help="Persona id for this turn (<ws>/personas/<id> or package; default: AGENTS_PERSONA or ws default_persona)",
    )
    chat_p.add_argument(
        "--resume",
        default="",
        help="Resume an existing session id (ses_…)",
    )
    chat_p.add_argument(
        "--fork",
        action="store_true",
        help="With --resume: branch that session's history into a new session instead of continuing it",
    )

    # 3. Serve gateway
    serve_p = sub.add_parser("serve", help="Start I/O Gateway (HTTP /v1/turn & Telegram)")
    serve_p.add_argument("--no-telegram", action="store_true", help="Disable Telegram polling")
    serve_p.add_argument(
        "--no-auth",
        action="store_true",
        help="Run the web surface without a token (explicit opt-out; RELAY_NO_AUTH=1 works too)",
    )

    # 3b. Interactive agent shell (client of a running relay)
    shell_p = sub.add_parser("shell", help="Interactive shell — builtins, exec, agent tier via relay")
    shell_p.add_argument("--plain", action="store_true", help="Force line-based UI (no TUI)")
    shell_p.add_argument("--stream", action="store_true", help="Stream agent replies (SSE /v1/stream)")
    shell_p.add_argument("--url", default="http://127.0.0.1:8787", help="Relay base URL")
    shell_p.add_argument("--secret", default="", help="Relay secret (X-Gateway-Secret)")
    shell_p.add_argument("--user", type=str, default="local", help="User alias")
    shell_p.add_argument("--project", type=str, default="", help="Project name")
    shell_p.add_argument("--provider", type=str, default="", help="LLM provider")
    shell_p.add_argument("--persona", type=str, default="default", help="Persona")
    shell_p.add_argument("--session", type=str, default="", help="Resume session id")
    shell_p.add_argument("--workspace", type=str, default="", help="Data workspace id (AGENTS_WORKSPACE)")
    shell_p.add_argument("--no-gateway", action="store_true", help="Builtins/exec only, no agent tier")

    # 3c. Stop the local daemon
    sub.add_parser("stop", help="Stop the local klanker daemon (pid file)")

    # 3d. Personas (equal, workspace-scoped)
    persona_p = sub.add_parser("persona", help="List or add personas in a workspace")
    persona_sub = persona_p.add_subparsers(dest="persona_cmd")
    persona_list = persona_sub.add_parser("list", help="List personas in the workspace")
    persona_list.add_argument("--workspace", default="", help="Data workspace id")
    persona_list.add_argument("--json", action="store_true", help="Output JSON format")
    persona_add = persona_sub.add_parser("add", help="Add an equal persona")
    persona_add.add_argument("id", help="Persona id (ids only: no paths, no labels)")
    persona_add.add_argument("--workspace", default="", help="Data workspace id")
    persona_add.add_argument("--role", default="", help="Role description (text, not a layer)")
    persona_add.add_argument("--system-append", default="", dest="system_append", help="System prompt fragment")
    persona_inbox = persona_sub.add_parser("inbox", help="List tasks in a persona's inbox")
    persona_inbox.add_argument("id", help="Persona id")
    persona_inbox.add_argument("--workspace", default="", help="Data workspace id")
    persona_task = persona_sub.add_parser("task", help="Create a task owned by a persona")
    persona_task.add_argument("id", help="Persona id (task owner)")
    persona_task.add_argument("title", help="Task title")
    persona_task.add_argument("--note", default="", help="Free-form note")
    persona_task.add_argument("--user", default="", help="Creating user")
    persona_task.add_argument("--workspace", default="", help="Data workspace id")
    persona_hand = persona_sub.add_parser("handoff", help="Move a task or create+move a handoff to another persona")
    persona_hand.add_argument("target", help="Task id with --to, or target persona id in the positional form")
    persona_hand.add_argument("title", nargs="?", default="", help="Task title when using handoff <to> <title>")
    persona_hand.add_argument("--to", default="", help="Target persona id (legacy explicit form)")
    persona_hand.add_argument("--from", dest="from_persona", default="", help="Expected current owner (fails on mismatch)")
    persona_hand.add_argument("--note", default="", help="Handoff note")
    persona_hand.add_argument("--wake", action="store_true", help="Run the handed-off task immediately")
    persona_hand.add_argument("--timeout", type=int, default=900, help="Wake timeout in seconds")
    persona_hand.add_argument("--json", action="store_true", help="Output JSON format")
    persona_hand.add_argument("--workspace", default="", help="Data workspace id")
    persona_ask = persona_sub.add_parser("ask", help="Ask another persona one isolated question")
    persona_ask.add_argument("to", help="Target persona id")
    persona_ask.add_argument("question", help="Question text")
    persona_ask.add_argument("--timeout", type=int, default=120, help="Turn timeout in seconds")
    persona_ask.add_argument("--json", action="store_true", help="Output JSON format")
    persona_ask.add_argument("--workspace", default="", help="Data workspace id")
    persona_send = persona_sub.add_parser("send", help="Send a signed inter-persona A2A message")
    persona_send.add_argument("to_persona", help="Target persona id")
    persona_send.add_argument("body", nargs="+", help="Message body")
    persona_send.add_argument("--from", dest="from_persona", default="", help="Sender persona id")
    persona_send.add_argument("--conversation", default="", help="A2A conversation id")
    persona_send.add_argument("--workspace", default="", help="Data workspace id")
    persona_reply = persona_sub.add_parser("reply", help="Reply to a signed inter-persona A2A message")
    persona_reply.add_argument("message_id", help="Parent A2A message id")
    persona_reply.add_argument("body", nargs="+", help="Reply body")
    persona_reply.add_argument("--from", dest="from_persona", default="", help="Sender persona id")
    persona_reply.add_argument("--workspace", default="", help="Data workspace id")
    persona_threads = persona_sub.add_parser("threads", help="List signed inter-persona A2A threads")
    persona_threads.add_argument("--workspace", default="", help="Data workspace id")
    persona_threads.add_argument("--json", action="store_true", help="Output JSON format")
    persona_dlq = persona_sub.add_parser("dlq", help="List or retry failed/dead-letter A2A messages")
    persona_dlq.add_argument("--workspace", default="", help="Data workspace id")
    persona_dlq.add_argument("--retry", default="", help="Retry one failed/dead-letter message id")
    persona_dlq.add_argument("--json", action="store_true", help="Output JSON format")
    persona_pause = persona_sub.add_parser("pause", help="Read or toggle the A2A dispatch kill-switch")
    persona_pause_mode = persona_pause.add_mutually_exclusive_group()
    persona_pause_mode.add_argument("--on", action="store_true", help="Pause A2A dispatch")
    persona_pause_mode.add_argument("--off", action="store_true", help="Resume A2A dispatch")
    persona_pause_mode.add_argument("--status", action="store_true", help="Print pause status (default)")
    persona_pause.add_argument("--conversation", default="", help="Conversation id (default: workspace-wide)")
    persona_pause.add_argument("--workspace", default="", help="Data workspace id")

    # 3d2. Import agent assets from other CLIs
    import_p = sub.add_parser("import", help="Import ~/.claude, ~/.codex, ~/.cursor rules/skills/mcp into a workspace")
    import_p.add_argument("--from", dest="source", choices=["all", "claude", "codex", "cursor"], default="all")
    import_p.add_argument("--workspace", default="", help="Data workspace id")
    import_p.add_argument("--apply", action="store_true", help="Write the import (default: preview only)")

    # 3d3. Fold file domains into the workspace store.db
    migrate_p = sub.add_parser(
        "migrate", help="Migrate file domains into store.db datoms")
    migrate_p.add_argument(
        "--to-store", action="store_true",
        help="Import personas/memory into <ws>/store.db")
    migrate_p.add_argument(
        "--user-split", action="store_true",
        help="Move personal memory/rules/skills/calendar into the user plane"
             " and scrub their mem:* datoms from workspace stores"
             " (all workspaces unless --workspace is given)")
    migrate_p.add_argument(
        "--dry-run", action="store_true",
        help="With --user-split: print the plan (incl. mem entities that"
             " would be scrubbed) without touching anything")
    migrate_p.add_argument(
        "--force", action="store_true",
        help="With --user-split: deliberately move split-shaped files once"
             " even when that workspace's files leg is terminal")
    migrate_p.add_argument(
        "--workspace", default="", help="Data workspace id (default: env)")
    migrate_p.add_argument(
        "--archive", action="store_true",
        help="Move imported sources to <ws>/archive/pre-store/ (default: keep;"
             " the runtime still reads personas/config/memory from files)."
             " Only the store copy is scrubbed: source files, archived or"
             " not, keep any raw tokens")
    migrate_p.add_argument(
        "--memory-max-bytes", type=_non_negative_int, default=None,
        help="Skip (and warn about) memory notes larger than this"
             " (default 1048576, env KLANKER_MIGRATE_MEMORY_MAX_BYTES)")

    # 3e. Workspaces
    ws_p = sub.add_parser("workspace", help="Create or list workspaces")
    ws_sub = ws_p.add_subparsers(dest="ws_cmd")
    ws_create = ws_sub.add_parser(
        "create", help="Create a workspace with a minted unique id")
    ws_create.add_argument(
        "name", nargs="?", default="",
        help="Workspace label (free-form; the id is always minted, never chosen)")
    ws_create.add_argument(
        "--label", default="", help="Display label (same as the positional name)")
    ws_create.add_argument(
        "--isolation", choices=["local", "container"], default="",
        help="Isolation backend (default: AGENTS_WS_ISOLATION or local)")
    ws_create.add_argument("--image", default="", help="Container image (isolation=container)")
    ws_sub.add_parser("list", help="List workspaces")
    ws_set_home = ws_sub.add_parser(
        "set-home", help="Mark a workspace as the host home workspace")
    ws_set_home.add_argument("id", help="Workspace id")
    ws_set_persona = ws_sub.add_parser(
        "set-persona", help="Set the default persona for an existing workspace")
    ws_set_persona.add_argument("id", help="Workspace id")
    ws_set_persona.add_argument("persona", help="Persona id")
    ws_share = ws_sub.add_parser(
        "share", help="Share a workspace with a paired owner-fleet host device (klanker#145)")
    ws_share.add_argument("id", help="Workspace id")
    ws_share.add_argument(
        "--to", required=True,
        help="Target host-role channel device id (hub /v1/hub/devices); guests use workspace invite")
    ws_share.add_argument(
        "--hub", default="",
        help="Scope to one paired hub's own device id (hubs.json)")
    ws_unshare = ws_sub.add_parser(
        "unshare", help="Revoke a device's access to a workspace")
    ws_unshare.add_argument("id", help="Workspace id")
    ws_unshare.add_argument("--to", default="", help="Device id to revoke")
    ws_unshare.add_argument(
        "--hub", default="",
        help="Scope to one paired hub's own device id (hubs.json)")
    ws_members = ws_sub.add_parser(
        "members", help="Show ws sync policy, owner and member devices")
    ws_members.add_argument("id", help="Workspace id")
    ws_invite = ws_sub.add_parser(
        "invite", help="Mint a ws-scoped pair code/QR on the hub")
    ws_invite.add_argument("id", help="Workspace id")
    ws_invite.add_argument("--hub", default="", help="Hub id (hubs.json)")
    ws_invite.add_argument(
        "--json", action="store_true",
        help="Machine output — required on non-TTY stdout")
    ws_join = ws_sub.add_parser(
        "join", help="Redeem a ws invite (pairs device + grants ws)")
    ws_join.add_argument("invite", help="Invite code or pair URL")
    ws_join.add_argument("--label", default="", help="Device label")
    ws_privacy = ws_sub.add_parser(
        "privacy", help="Audit or manually repair legacy workspace privacy state")
    ws_privacy_sub = ws_privacy.add_subparsers(dest="privacy_cmd")
    ws_privacy_heal = ws_privacy_sub.add_parser(
        "heal",
        help="Repair pre-fix guest-carrying synced workspaces after explicit confirmation")
    ws_privacy_heal.add_argument(
        "--audit", action="store_true",
        help="List confirmed and unresolved legacy candidates without touching policy")
    ws_privacy_heal.add_argument(
        "--yes", action="store_true",
        help="Confirm healing every scan-confirmed workspace (never automatic)")
    ws_router = ws_sub.add_parser("router", help="Print the computed workspace router block")
    ws_router.add_argument(
        "--workspace", default="",
        help="Workspace id (defaults to active workspace)")
    ws_router.add_argument(
        "--json", action="store_true", help="Emit JSON payload")

    # 3f. Hub link operator repair commands
    hub_p = sub.add_parser("hub", help="Manage paired hub links")
    hub_sub = hub_p.add_subparsers(dest="hub_cmd")
    hub_mark = hub_sub.add_parser(
        "mark-owner",
        help="Assert an unmarked legacy hub link as an owner-fleet host pairing")
    hub_mark.add_argument("hub", help="Hub id from clients/hubs.json")

    plugin_p = sub.add_parser("plugin", help="Validate, list, install, enable plugins in a workspace")
    plugin_sub = plugin_p.add_subparsers(dest="plugin_cmd")
    for _sub, _help in (("new", "Start a plugin from a working example"), ("open", "Fetch an own plugin to change it"), ("save", "Put a finished plugin in the workbench")):
        sp = plugin_sub.add_parser(_sub, help=_help)
        sp.add_argument("--id", required=True)
        if _sub == "new":
            sp.add_argument("--name", default="", help="Name people see")
            sp.add_argument("--program", default="false", choices=("true", "false"), help="With a program for files, programs or the network")
    plugin_validate = plugin_sub.add_parser("validate", help="Validate a plugin dir (plugin.json + dist contract)")
    plugin_validate.add_argument("dir", help="Plugin directory containing plugin.json")
    plugin_sub.add_parser("list", help="List plugins in the workspace")
    plugin_install = plugin_sub.add_parser("install", help="Install a plugin dir into the workspace")
    plugin_install.add_argument("dir", help="Plugin directory containing plugin.json (+ dist/)")
    for _sub, _help in (("enable", "Enable an installed plugin"), ("disable", "Disable a plugin"), ("uninstall", "Remove a plugin"), ("reload", "Re-verify and reload an installed plugin")):
        sp = plugin_sub.add_parser(_sub, help=_help)
        sp.add_argument("plugin_id")
        if _sub == "enable":
            sp.add_argument("--yes", action="store_true", help="Agree to what the plugin runs without being asked")

    # 4. Run background cron / scheduled flows
    cron_p = sub.add_parser("cron", help="Run scheduled care flows via harness executor")
    cron_p.add_argument("op", nargs="?", default="", help="'add' synthesises a new flow manifest")
    cron_p.add_argument("--flow", type=str, default="", help="Run specific flow name")
    cron_p.add_argument("--name", default="", help="Flow name/slug")
    cron_p.add_argument("--verb", default="", help="Direct command to execute (e.g. 'python -m agents_traces audit')")
    cron_p.add_argument("--text", default="", help="Reminder text (turns into a runner.loop verb with --sched-user/--channel)")
    cron_p.add_argument("--prompt", default="", help="Routine prompt (full LLM turn) instead of a fixed verb")
    cron_p.add_argument("--channel", default="", help="Target channel for --text")
    cron_p.add_argument("--sched-user", dest="sched_user", default="", help="Target user for --text/--prompt")
    cron_p.add_argument("--at", default="", help="Due time ISO or relative (+10m)")
    cron_p.add_argument("--cron", default="", help="5-part cron expression")
    cron_p.add_argument("--natural", default="", help="Natural-language schedule ('every morning 8', 'weekdays 9', 'in 30 minutes')")
    cron_p.add_argument("--cadence", default="", help="Cadence name (hourly, daily, …)")
    cron_p.add_argument("--timezone", default="", dest="timezone_name")
    cron_p.add_argument("--timeout", type=int, default=None, dest="timeout_sec")
    cron_p.add_argument("--grace", type=int, default=None, dest="grace_min")
    cron_p.add_argument("--session", default="", help="Routine session id")
    cron_p.add_argument("--one-shot", action="store_true", help="Delete manifest after execution")
    cron_p.add_argument("--apply", action="store_true", help="Register the manifest live (default: dry-run validation only)")

    # 5. LLM routines (scheduled turns)
    routine_p = sub.add_parser("routine", help="Manage LLM routines (scheduled full turns)")
    routine_sub = routine_p.add_subparsers(dest="routine_cmd")
    routine_add = routine_sub.add_parser("add", help="Add a routine")
    routine_add.add_argument("--name", default="")
    routine_add.add_argument("--prompt", default="")
    routine_add.add_argument("--user", default="")
    routine_add.add_argument("--channel", default="", help="Originating channel (http, telegram, local, …)")
    routine_add.add_argument("--chat-target", default="", help="Canonical chat target platform:space:channel[:thread]")
    routine_add.add_argument("--at", default="")
    routine_add.add_argument("--cron", default="")
    routine_add.add_argument("--timezone", default="", dest="timezone_name")
    routine_add.add_argument("--timeout", type=int, default=None, dest="timeout_sec", help="Job timeout in seconds (default: approval wait + 330s)")
    routine_add.add_argument("--workspace", default="", help="Workspace id")
    routine_add.add_argument("--scope", choices=("workspace", "user"), default="workspace", help="Routine plane (default: workspace)")
    routine_add.add_argument("--mission-id", default="", help="Explicit mission id to attach fired jobs to")
    routine_add.add_argument("--specialist-id", default="", help="Specialist persona executing/owning fired jobs")
    routine_say = routine_sub.add_parser("say", help="Create a routine from one sentence plus --at or --cron")
    routine_say.add_argument("prompt", help="Prompt sentence")
    routine_say.add_argument("--name", default="")
    routine_say.add_argument("--user", default="", help="Target user (default: KLANKER_USER or local)")
    routine_say.add_argument("--channel", default="", help="Originating channel (http, telegram, local, …)")
    routine_say.add_argument("--chat-target", default="", help="Canonical chat target platform:space:channel[:thread]")
    routine_say.add_argument("--at", default="", help="Due time ISO or relative (+10m)")
    routine_say.add_argument("--cron", default="")
    routine_say.add_argument("--timezone", default="", dest="timezone_name")
    routine_say.add_argument("--timeout", type=int, default=None, dest="timeout_sec")
    routine_say.add_argument("--workspace", default="", help="Workspace id")
    routine_say.add_argument("--scope", choices=("workspace", "user"), default="workspace", help="Routine plane (default: workspace)")
    routine_say.add_argument("--mission-id", default="", help="Explicit mission id to attach fired jobs to")
    routine_say.add_argument("--specialist-id", default="", help="Specialist persona executing/owning fired jobs")
    routine_list = routine_sub.add_parser("list", help="List routines")
    routine_list.add_argument("--scope", choices=("all", "workspace", "user"), default="all", help="Routine plane filter")
    routine_pause = routine_sub.add_parser("pause", help="Keep a routine and stop it firing")
    routine_pause.add_argument("name")
    routine_pause.add_argument("--scope", choices=("workspace", "user"), default="workspace", help="Routine plane")
    routine_resume = routine_sub.add_parser("resume", help="Let a paused routine fire again")
    routine_resume.add_argument("name")
    routine_resume.add_argument("--scope", choices=("workspace", "user"), default="workspace", help="Routine plane")
    routine_rm = routine_sub.add_parser("remove", help="Remove a routine")
    routine_rm.add_argument("name")
    routine_rm.add_argument("--scope", choices=("workspace", "user"), default="workspace", help="Routine plane")
    routine_run = routine_sub.add_parser("run", help="Run a routine now")
    routine_run.add_argument("name")
    routine_run.add_argument("--scope", choices=("workspace", "user"), default="workspace", help="Routine plane")
    routine_run.add_argument("--scheduled", action="store_true", help="Respect same-minute dedupe (ticker path)")
    routine_run.add_argument("--force", action="store_true", help="Run even if this minute already ran")

    evidence_p = sub.add_parser(
        "evidence",
        help="List routine outputs and workspace files by day (read-only)",
    )
    evidence_p.add_argument("--from", dest="date_from", required=True, help="First day YYYY-MM-DD (inclusive)")
    evidence_p.add_argument("--to", dest="date_to", required=True, help="Last day YYYY-MM-DD (inclusive)")
    evidence_p.add_argument("--json", action="store_true", help="Print the coverage report as JSON")
    evidence_p.add_argument(
        "--root",
        action="append",
        default=[],
        help="Extra directory to scan (repeatable). Does not search memory or traces.",
    )

    remote_p = sub.add_parser("remote", help="Manage remote klanker hosts (list/add/rm)")
    remote_sub = remote_p.add_subparsers(dest="remote_cmd")
    remote_list = remote_sub.add_parser("list", help="List registered remotes")
    remote_list.add_argument("--json", action="store_true", help="Print JSON")
    remote_add = remote_sub.add_parser("add", help="Register a remote host")
    remote_add.add_argument("name", help="Display name (also the default id slug)")
    remote_add.add_argument("url", help="Remote base URL (http/https)")
    remote_add.add_argument("--id", default="", help="Explicit remote id slug")
    remote_add.add_argument("--token-stdin", action="store_true", help="Read token from stdin")
    remote_add.add_argument("--prompt", action="store_true", help="Ask for the token via getpass")
    remote_rm = remote_sub.add_parser("rm", help="Remove a remote and its vault token")
    remote_rm.add_argument("id", help="Remote id")
    remote_pair = remote_sub.add_parser("pair", help="Pair a remote host using a single-use code")
    remote_pair.add_argument("name", help="Display name (also default id slug)")
    remote_pair.add_argument("url", help="Remote base URL (http/https)")
    remote_pair.add_argument("code", nargs="?", default="", help="One-time pairing code")
    remote_pair.add_argument("--id", default="", help="Explicit remote id slug")

    gate_p = sub.add_parser("_session-gate", help=argparse.SUPPRESS)
    gate_p.add_argument("session", help="Session id")
    gate_p.add_argument("tool", nargs="?", default="", help="First host-local tool")

    ses_p = sub.add_parser(
        "session", help="Session host binding (klanker#148)")
    ses_sub = ses_p.add_subparsers(dest="session_cmd")
    ses_show = ses_sub.add_parser("show", help="Show session:host binding state")
    ses_show.add_argument("id", help="Session id")
    ses_sw = ses_sub.add_parser(
        "switch", help="Move a session to another host (checkpoint first)")
    ses_sw.add_argument("id", help="Session id")
    ses_sw.add_argument("host", help="Target channel device id")
    ses_sw.add_argument(
        "--force", action="store_true",
        help="Switch even with wip_unpushed on the old host")
    ses_rm = ses_sub.add_parser(
        "rm", help="Unbind a session and drop its session worktree")
    ses_rm.add_argument("id", help="Session id")
    ses_rm.add_argument(
        "--force", action="store_true",
        help="Remove the worktree even when dirty")


    # 3g. Owner-fleet devices
    dev_p = sub.add_parser("device", help="Manage owner-fleet devices and sync policy")
    dev_sub = dev_p.add_subparsers(dest="device_cmd")
    dev_pair = dev_sub.add_parser("pair", help="Mint an owner-fleet host-device pairing code")
    dev_pair.add_argument("--ttl", type=int, default=60, help="Validity window in seconds (15-120)")
    dev_list = dev_sub.add_parser("list", help="List replicated owner-fleet devices")
    dev_list.add_argument("--json", action="store_true", help="Machine output")
    dev_revoke = dev_sub.add_parser("revoke", help="Revoke one owner-fleet device")
    dev_revoke.add_argument("device_id", help="Channel device id")
    dev_cfg = dev_sub.add_parser("sync-config", help="Set one device's local sync policy")
    dev_cfg.add_argument("device_id", help="Channel device id")
    dev_cfg.add_argument("--sync-mode", choices=["full", "metadata-only", "excluded"], default="full")
    dev_cfg.add_argument("--exclude", default="", help="Comma-separated workspace ids to exclude")

    pair_p = sub.add_parser("pair", help="Create a single-use 60s pairing code/QR for Web or remote CLI")
    pair_p.add_argument("--remote", action="store_true", help="Mint a remote CLI pairing code")
    pair_p.add_argument(
        "--ws", default="",
        help="Shortcut: mint a workspace invite on the hub (klanker workspace invite)")
    pair_p.add_argument("--hub", default="", help="Hub id for --ws (hubs.json)")
    pair_p.add_argument("--ttl", type=int, default=60, help="Validity window in seconds (15-120)")

    return parser


KNOWN_SUBCOMMANDS = {
    "sense",
    "prompt",
    "surface",
    "serve",
    "shell",
    "stop",
    "cron",
    "chat",
    "remind",
    "mail",
    "image",
    "audit",
    "doctor",
    "update",
    "drift",
    "routine",
    "remote",
    "pair",
    "evidence",
    "persona",
    "plugin",
    "workspace",
    "device",
    "hub",
    "session",
    "_session-gate",
    "import",
    "migrate",
    "bg",
    "ps",
    "logs",
    "kill",
    "-h",
    "--help",
}


def parse_cli_args(argv: list[str] | None = None) -> tuple[argparse.Namespace, str]:
    """Parse CLI arguments allowing both subcommands and direct prompts."""
    raw_args = list(sys.argv[1:] if argv is None else argv)
    direct_prompt = ""

    # If first positional argument is not a known subcommand or flag, treat it as direct prompt
    if raw_args and not raw_args[0].startswith("-") and raw_args[0] not in KNOWN_SUBCOMMANDS:
        direct_prompt = raw_args.pop(0)

    parser = build_parser()
    parsed = parser.parse_args(raw_args)
    return parsed, direct_prompt


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    raw = list(sys.argv[1:] if argv is None else argv)
    if raw and raw[0] == "remind":
        from .overlay import install_overlay
        from . import remind
        install_overlay(generate=False)
        return remind.main(raw[1:])
    if raw and raw[0] == "mail":
        from . import mail
        return mail.main(raw[1:])
    if raw and raw[0] == "image":
        from .image_plugin.server import main as image_main
        return image_main(raw[1:])
    args, direct_prompt = parse_cli_args(argv)
    workspace_error = apply_workspace(getattr(args, "workspace", None))
    if workspace_error is not None:
        return workspace_error
    workdir_error = apply_workdir(getattr(args, "workdir", None))
    if workdir_error is not None:
        return workdir_error
    def _update_check() -> None:
        try:
            from . import __version__
            from .updates import check_for_updates
            check_for_updates("klanker", __version__)
        except Exception:
            pass

    if args.command == "serve":
        # PyPI/cache I/O must never hold the early /health bind hostage.
        threading.Thread(target=_update_check, name="klanker-update-check", daemon=True).start()
    else:
        _update_check()
    nucleus = None
    if args.command not in ("serve", "hub", "surface"):
        # Resolve through the module attribute so tests and embedders patching
        # ``klanker.__main__.Nucleus`` intercept the construction.
        nucleus = getattr(sys.modules[__name__], "Nucleus")()

    if args.command == "sense":
        summary = nucleus.sense()
        if args.json:
            print(json.dumps(summary, indent=2))
        else:
            print("Klanker Host Sensing:")
            for k, v in summary.items():
                print(f"  * {k}: {v}")
        return 0

    elif args.command == "surface":
        if getattr(args, "surface_cmd", "") != "check":
            print("Error: expected a surface subcommand (check)", file=sys.stderr)
            return 2
        from agents_workspace import Host

        from .surface import WORKSPACE_SURFACE, check_surface

        host = Host.from_env()
        ws_ref = getattr(args, "workspace", "") or ""
        if ws_ref and not host.workspace_exists(ws_ref):
            print(f"Error: unknown workspace: {ws_ref}", file=sys.stderr)
            return 2
        try:
            ws = host.workspace(ws_ref) if ws_ref else host.select_workspace()
        except (KeyError, ValueError, RuntimeError) as exc:
            print(f"Error: {exc}", file=sys.stderr)
            return 2
        report = check_surface(ws.dir, WORKSPACE_SURFACE)
        if getattr(args, "json", False):
            print(json.dumps(report, indent=2))
        else:
            state = "ok" if report.get("ok") else "failed"
            print(
                f"Surface {ws.id}: {state} "
                f"({report.get('entry_count', 0)} entries, "
                f"{report.get('error_count', 0)} errors, "
                f"{report.get('warning_count', 0)} warnings)"
            )
            for issue in report.get("issues", []):
                if isinstance(issue, dict):
                    print(
                        f"  [{issue.get('severity', '?')}] "
                        f"{issue.get('code', '?')} {issue.get('path', '')}: "
                        f"{issue.get('message', '')}"
                    )
                else:
                    print(f"  {issue}")
        return 0 if report.get("ok") else 1

    elif args.command == "prompt":
        from .prompt import build_system_prompt
        print(build_system_prompt(nucleus.caps))
        return 0

    elif args.command == "persona":
        from agents_workspace import Host
        from agents_relay.workspaces import create_persona, list_personas

        host = Host.from_env()
        ws_ref = getattr(args, "workspace", "") or ""
        if ws_ref and not host.workspace_exists(ws_ref):
            print(f"Error: unknown workspace: {ws_ref}", file=sys.stderr)
            return 2
        try:
            ws = host.workspace(ws_ref) if ws_ref else host.select_workspace()
        except (KeyError, ValueError, RuntimeError) as exc:
            print(f"Error: {exc}", file=sys.stderr)
            return 2
        cmd = getattr(args, "persona_cmd", "")
        if cmd in ("send", "reply", "threads", "dlq", "pause"):
            from .a2a_cli import run_persona_a2a

            return run_persona_a2a(ws, args)
        if cmd in ("inbox", "task", "handoff"):
            from agents_workspace.inbox import create_task, handoff, list_inbox
            if cmd == "inbox":
                rows = list_inbox(ws, args.id)
                for row in rows:
                    note = row.get("note") or ""
                    suffix = f" — {note}" if note else ""
                    print(f"{row['id']}  {row.get('title','')}{suffix}")
                return 0
            if cmd == "task":
                try:
                    task = create_task(
                        ws, args.id, args.title,
                        note=getattr(args, "note", "") or "",
                        user=getattr(args, "user", "") or "",
                    )
                except ValueError as exc:
                    print(f"Error: {exc}", file=sys.stderr)
                    return 2
                print(f"task {task['id']} -> {task['owner']}: {task.get('title','')}")
                return 0
            try:
                if getattr(args, "to", ""):
                    task = handoff(
                        ws, args.target, args.to,
                        from_persona=getattr(args, "from_persona", "") or "",
                        note=getattr(args, "note", "") or "",
                    )
                elif args.title:
                    task = create_task(
                        ws, args.target, args.title,
                        note=getattr(args, "note", "") or "",
                        user=getattr(args, "user", "") or "user",
                        mode="handoff",
                        wake=bool(getattr(args, "wake", False)),
                    )
                else:
                    print("Error: handoff needs <task> --to <persona> or <persona> <title>", file=sys.stderr)
                    return 2
                if getattr(args, "wake", False):
                    task = _wake_persona_task(ws, task, timeout_sec=int(getattr(args, "timeout", 900) or 900))
            except ValueError as exc:
                print(f"Error: {exc}", file=sys.stderr)
                return 2
            if getattr(args, "json", False):
                import json as _json
                print(_json.dumps({"ok": task.get("status") != "failed", "task": task}, ensure_ascii=False))
            else:
                status = f" [{task.get('status')}]" if task.get("status") else ""
                print(f"task {task['id']} -> {task['owner']}{status}")
            return 0 if task.get("status") != "failed" else 1
        if cmd == "add":
            pid = args.id.strip()
            from agents_relay.turn import valid_id
            if not valid_id(pid):
                print(f"Error: invalid persona id: {pid!r}", file=sys.stderr)
                return 2
            row = create_persona(ws, pid, {
                "role": getattr(args, "role", "") or "",
                "system_append": getattr(args, "system_append", "") or "",
            })
            print(f"persona {pid} added to workspace {ws.id}")
            return 0
        if cmd == "ask":
            return _persona_ask_command(ws, args)
        rows = list_personas(ws)
        if getattr(args, "json", False):
            import json as _json

            from agents_workspace.inbox import persona_meta

            rows = [
                {
                    "id": row.get("id", ""),
                    "name": row.get("name") or row.get("id", ""),
                    "role": row.get("role") or "",
                    **row,
                    "accepts_messages": persona_meta(ws, str(row.get("id") or "")).get("accepts_messages", True),
                    "allow_peers": persona_meta(ws, str(row.get("id") or "")).get("allow_peers", []),
                }
                for row in rows
            ]
            print(_json.dumps(rows, ensure_ascii=False))
        else:
            for row in rows:
                rid = row.get("id", "?")
                role = row.get("role") or ""
                suffix = f" — {role}" if role else ""
                print(f"{rid}{suffix}")
        return 0

    elif args.command == "import":
        from .importer import run as import_run

        return import_run(
            source=getattr(args, "source", "all") or "all",
            workspace=getattr(args, "workspace", "") or "",
            apply=bool(getattr(args, "apply", False)),
        )

    elif args.command == "migrate":
        if getattr(args, "user_split", False):
            from .usermigrate import run_auto_user_split

            stats = run_auto_user_split(
                workspace=getattr(args, "workspace", "") or "",
                dry_run=bool(getattr(args, "dry_run", False)),
                force=bool(getattr(args, "force", False)),
            )
            if stats.get("_locked"):
                print(f"user-split: skipped (migration lock held: {stats['_locked']})")
                return 0
            if stats.get("_error"):
                print(f"Error: {stats['_error']}", file=sys.stderr)
                return 2
            verb = "would scrub" if args.dry_run else "scrubbed"
            for ws_id, st in stats.items():
                line = (f"{ws_id}: {st.get('status')}"
                        f" files_moved={st.get('files_moved', 0)}"
                        f" entities_{verb}={st.get('entities_scrubbed', 0)}")
                if args.dry_run:
                    line += f" (files_pending={st.get('files_pending', 0)}"
                    line += f" entities_pending={st.get('entities_pending', 0)})"
                print(line)
                if args.dry_run:
                    for ent in st.get("entities") or []:
                        print(f"  {verb} mem entity: {ent}")
                if st.get("error") or st.get("scrub_error"):
                    print(f"  error: {st.get('error') or st.get('scrub_error')}",
                          file=sys.stderr)
            return 0
        if not getattr(args, "to_store", False):
            print("Error: migrate requires --to-store or --user-split",
                  file=sys.stderr)
            return 2
        from agents_workspace import Workspace

        from .migrate import migrate_to_store

        ws_id = getattr(args, "workspace", "") or ""
        ws_dir = None
        if ws_id:
            cand = Path(ws_id).expanduser()
            if cand.is_dir():
                # explicit dir: treat it as the workspace dir itself
                ws_dir = cand.resolve()
            else:
                from agents_workspace import Host

                try:
                    ws_dir = Host.from_env().workspace(ws_id).dir
                except (ValueError, OSError) as exc:
                    print(f"Error: unknown workspace: {ws_id} ({exc})",
                          file=sys.stderr)
                    return 2
        else:
            ws_dir = Workspace.from_env().dir
        try:
            stats = migrate_to_store(
                ws_dir, archive=bool(args.archive),
                memory_max_bytes=getattr(args, "memory_max_bytes", None))
        except ValueError as exc:
            print(f"Error: {exc}", file=sys.stderr)
            return 2
        warnings_ = stats.pop("warnings", [])
        for domain, s in stats.items():
            line = ", ".join(f"{k}={v}" for k, v in s.items())
            print(f"{domain}: {line}")
        for w in warnings_:
            print(f"warning: {w}", file=sys.stderr)
        print("note: secrets were scrubbed in store.db only; the source"
              " files on disk still hold any raw tokens"
              + (" (originals moved to <ws>/archive/pre-store/)"
                 if args.archive else "")
              + " -- rotate or delete them if they contain credentials",
              file=sys.stderr)
        return 0

    elif args.command == "hub":
        if getattr(args, "hub_cmd", "") == "mark-owner":
            from .mgmt import hub_mark_owner

            out = hub_mark_owner(args.hub)
            if not out.get("ok"):
                print(f"Error: {out.get('error') or 'hub mark-owner failed'}", file=sys.stderr)
                return 2
            device = str(out.get("device_id") or "")
            suffix = f" for device {device}" if device else ""
            state = "already marked" if not out.get("changed") else "marked"
            print(f"hub {out.get('hub_id')}: owner_link=true {state}{suffix}")
            if out.get("changed"):
                print("this device is now eligible for user-sync host selection; "
                      "the next owner reconcile will also consider it")
            return 0
        print("Error: missing hub subcommand (expected mark-owner)", file=sys.stderr)
        return 2


    elif args.command == "device":
        from . import devices_cli

        cmd = getattr(args, "device_cmd", "") or ""
        handlers = {
            "pair": devices_cli.cmd_device_pair,
            "list": devices_cli.cmd_device_list,
            "revoke": devices_cli.cmd_device_revoke,
            "sync-config": devices_cli.cmd_device_sync_config,
        }
        if cmd in handlers:
            return handlers[cmd](args)
        print("Error: missing device subcommand", file=sys.stderr)
        return 2

    elif args.command == "workspace":
        from agents_workspace import Host

        host = Host.from_env()
        cmd = getattr(args, "ws_cmd", "") or ""
        if cmd == "create":
            # Universal minting (board #263): the positional is the LABEL,
            # never the id — Host.create("") mints a collision-free
            # ws_<12hex>. Ids are immutable; labels are free-form.
            name = (getattr(args, "name", "") or "").strip()
            flag = (getattr(args, "label", "") or "").strip()
            if name and flag and name != flag:
                print(
                    "Error: label given twice: positional and --label disagree",
                    file=sys.stderr,
                )
                return 2
            ws = host.create(
                "",
                label=flag or name,
                isolation=getattr(args, "isolation", "") or "",
                image=getattr(args, "image", "") or "",
            )
            print(f"workspace {ws.id} created (label: {ws.label})")
            return 0
        if cmd == "set-home":
            if not host.workspace_exists(args.id):
                print(f"Error: unknown workspace id: {args.id!r}", file=sys.stderr)
                return 2
            try:
                ws = host.set_home_workspace(args.id)
            except (KeyError, ValueError) as exc:
                print(f"Error: {exc}", file=sys.stderr)
                return 2
            print(f"workspace {ws.id} is now home")
            return 0
        if cmd == "set-persona":
            from .wssync import _write_default_persona

            if not host.workspace_exists(args.id):
                print(f"Error: unknown workspace id: {args.id!r}", file=sys.stderr)
                return 2
            try:
                ws = _write_default_persona(host, args.id, args.persona)
            except (FileNotFoundError, KeyError, ValueError) as exc:
                print(f"Error: {exc}", file=sys.stderr)
                return 2
            print(f"workspace {ws.id} default_persona={ws.default_persona}")
            return 0
        if cmd in ("share", "unshare", "members", "invite", "join"):
            from . import wshare

            return {
                "share": wshare.cmd_ws_share,
                "unshare": wshare.cmd_ws_unshare,
                "members": wshare.cmd_ws_members,
                "invite": wshare.cmd_ws_invite,
                "join": wshare.cmd_ws_join,
            }[cmd](args)
        if cmd == "router":
            from .router import router_payload

            ws_ref = getattr(args, "workspace", "") or ""
            if ws_ref and not host.workspace_exists(ws_ref):
                print(f"Error: unknown workspace id: {ws_ref!r}", file=sys.stderr)
                return 2
            ws = host.workspace(ws_ref) if ws_ref else host.select_workspace()
            payload = router_payload(ws)
            if getattr(args, "json", False):
                print(json.dumps(payload, indent=2))
            else:
                print(payload["block"] or "(empty workspace router)")
            return 0
        if cmd == "privacy":
            from . import wshare

            if getattr(args, "privacy_cmd", "") == "heal":
                return wshare.cmd_ws_privacy_heal(args)
            print("Error: workspace privacy requires the heal subcommand",
                  file=sys.stderr)
            return 2
        home_id = ""
        try:
            home_id = str(host.home_workspace_id() or "")
        except Exception:  # noqa: BLE001 - older agents-workspace fallback
            home_id = ""
        for w in host.list_workspaces():
            iso = getattr(w, "isolation", "") or "local"
            is_home = bool(getattr(w, "is_home", False)) or (home_id and w.id == home_id)
            marker = "  (home)" if is_home else ""
            print(f"{w.id}  {w.label or ''}  isolation={iso}{marker}")
        return 0

    elif args.command == "plugin":
        from . import plugincli

        return plugincli.main(args)

    elif args.command == "_session-gate":
        from .session import cmd_session_gate

        return cmd_session_gate(args)

    elif args.command == "session":
        from .session import cmd_session

        return cmd_session(args)

    elif args.command == "doctor":
        from .doctor import run as doctor_run

        if getattr(args, "desktop", False):
            from .doctor import run_desktop

            return run_desktop(as_json=bool(getattr(args, "json", False)),
                               output=str(getattr(args, "output", "readiness.json")))
        return doctor_run(as_json=bool(getattr(args, "json", False)))

    elif args.command == "update":
        from .suite_update import run as update_run

        return update_run(check=bool(getattr(args, "check", False)))

    elif args.command == "drift":
        from .drift import main as drift_main

        drift_argv = []
        if getattr(args, "ref", ""):
            drift_argv += ["--ref", args.ref]
        return drift_main(drift_argv)

    elif args.command == "audit":
        if not nucleus.caps.has_traces:
            print("Error: agents-traces is not installed. Install via pip install agents-traces", file=sys.stderr)
            return 1
        from agents_traces.__main__ import main as traces_main
        sub_argv = ["audit"]
        if getattr(args, "target", ""):
            sub_argv.append(args.target)
        if getattr(args, "json", False):
            sub_argv.append("--json")
        return traces_main(sub_argv)

    elif args.command == "serve":
        try:
            from .onboarding import apply_setup_env, read_progress

            apply_setup_env(read_progress())
        except Exception as exc:  # noqa: BLE001 - onboarding defaults are additive; serve must still boot
            log.warning("onboarding provider defaults unavailable: %s: %s", type(exc).__name__, exc)
        from .serve_boot import serve_command

        return serve_command(
            no_telegram=bool(getattr(args, "no_telegram", False)),
            no_auth=bool(getattr(args, "no_auth", False)),
        )

    elif args.command == "routine":
        from .routine import dispatch

        return dispatch(args)

    elif args.command == "remote":
        from .remotes_cli import cmd_remote

        return cmd_remote(args)

    elif args.command == "pair":
        from .remotes_cli import cmd_pair

        return cmd_pair(args)

    elif args.command == "evidence":
        from .evidence import run_evidence

        return run_evidence(args)

    elif args.command == "stop":
        from . import daemon as _daemon

        return _daemon.stop_daemon()

    elif args.command == "shell":
        from . import daemon as _daemon
        from .shell.repl.loop import run_interactive_shell

        url = getattr(args, "url", "http://127.0.0.1:8787") or "http://127.0.0.1:8787"
        remote_id = (getattr(args, "remote", "") or "").strip()
        if remote_id:
            from .remotes_cli import resolve_remote

            row = resolve_remote(remote_id)
            if row is None:
                print(f"Error: unknown remote: {remote_id}", file=sys.stderr)
                return 2
            url = row["base_url"]
        elif not getattr(args, "no_gateway", False) and _daemon._is_loopback(url):
            live = _daemon.discover_live_serve()
            if live:
                url = live
            elif not _daemon.relay_health(url):
                started = _daemon.ensure_daemon(url)
                if started:
                    url = started
                    print(f"klanker daemon started at {url}")
                else:
                    print(
                        f"warning: no relay at {url} — agent tier unavailable",
                        file=sys.stderr,
                    )
        return run_interactive_shell(
            plain=bool(getattr(args, "plain", False)),
            stream=bool(getattr(args, "stream", False)),
            url=url,
            secret=getattr(args, "secret", "") or "",
            user=getattr(args, "user", "local") or "local",
            project=getattr(args, "project", "") or "",
            provider=getattr(args, "provider", "") or "",
            persona=getattr(args, "persona", "default") or "default",
            session=getattr(args, "session", "") or "",
            workspace=getattr(args, "workspace", "") or "",
            workdir=os.environ.get("AGENTS_WORKDIR", "") or "",
            remote_id=remote_id,
            no_gateway=bool(getattr(args, "no_gateway", False)),
        )

    elif args.command in ("bg", "ps", "logs", "kill", "_bg-run"):
        from .bg import dispatch as bg_dispatch

        return bg_dispatch(args)

    elif args.command == "cron":
        if not nucleus.caps.has_harness:
            print("Error: agents-harness is not installed. Install via pip install agents-harness", file=sys.stderr)
            return 1
        if getattr(args, "op", "") == "add":
            from . import flows

            return flows.dispatch(args)
        if args.op:
            print(f"Error: unknown cron op: {args.op}", file=sys.stderr)
            return 2
        from runner.executor import main as executor_main
        if args.flow:
            return executor_main(["--run", args.flow])
        return executor_main(["--all"])

    else:
        # Chat mode: either explicit 'chat', direct prompt argument, stdin pipe, or interactive REPL
        msg = direct_prompt or getattr(args, "message", None) or ""
        user = getattr(args, "user", "user")
        provider = getattr(args, "provider", None)
        seal = getattr(args, "seal", False)

        if msg:
            from .overlay import ensure_default_overlay

            ensure_default_overlay()
            cli_workdir = os.environ.get("AGENTS_WORKDIR", "") or os.getcwd()
            session = getattr(args, "resume", "") or ""
            detached = False
            if getattr(args, "fork", False):
                if not session:
                    print("Error: --fork needs --resume <session-id>", file=sys.stderr)
                    return 2
                if not nucleus.caps.has_traces:
                    print("Error: agents-traces is required for --fork", file=sys.stderr)
                    return 1
                try:
                    from .fork import fork_session

                    session = fork_session(session)
                except ValueError as exc:
                    print(f"Error: {exc}", file=sys.stderr)
                    return 2
                print(f"forked session -> {session}")
                detached = True
            return _cli_chat_turn(
                nucleus,
                message=msg, user=user, provider=provider, seal=seal,
                workdir=cli_workdir,
                persona=getattr(args, "persona", "") or "",
                session=session,
                detached=detached,
            )

        # If piped input via stdin (e.g. echo "hi" | klanker)
        if not sys.stdin.isatty():
            piped_msg = sys.stdin.read().strip()
            if piped_msg:
                from .overlay import ensure_default_overlay

                ensure_default_overlay()
                cli_workdir = os.environ.get("AGENTS_WORKDIR", "") or os.getcwd()
                return _cli_chat_turn(
                    nucleus,
                    message=piped_msg, user=user, provider=provider, seal=seal,
                    workdir=cli_workdir,
                )
            return 0

        # Interactive shell: ensure local daemon, then agent shell client
        from . import daemon as _daemon
        from .overlay import ensure_default_overlay
        from .shell.repl.loop import run_interactive_shell

        ensure_default_overlay()
        remote_id = (getattr(args, "remote", "") or "").strip()
        if remote_id:
            from .remotes_cli import resolve_remote

            row = resolve_remote(remote_id)
            if row is None:
                print(f"Error: unknown remote: {remote_id}", file=sys.stderr)
                return 2
            url = row["base_url"]
        else:
            url = _daemon.discover_live_serve() or _daemon.DEFAULT_RELAY_URL
        if not remote_id and not _daemon.relay_health(url):
            started = _daemon.ensure_daemon(url)
            if started:
                url = started
                print(f"klanker daemon started at {url}")
            else:
                print(
                    f"warning: no relay at {url} — agent tier unavailable",
                    file=sys.stderr,
                )
        rc = run_interactive_shell(
            user=user,
            provider=provider or "",
            workspace=getattr(args, "workspace", "") or "",
            workdir=os.environ.get("AGENTS_WORKDIR", "") or "",
            remote_id=remote_id,
        )
        if not remote_id and _daemon.relay_health(url):
            print(f"\ndaemon still running at {url} — `klanker stop` to halt")
        return rc


if __name__ == "__main__":
    raise SystemExit(main())

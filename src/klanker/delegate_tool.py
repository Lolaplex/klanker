"""Canonical specialist-dispatch command for the harness tool seam.

``python -m klanker.delegate_tool SPECIALIST TASK_BRIEF`` mints the mission
refs and signed A2A brief synchronously, spawns one durable detached
supervisor, prints exactly one JSON receipt, and exits. Execution belongs to
the supervisor/claim fence, never to this short-lived tool process.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

from agents_store.db import connect
from agents_workspace import Host, Workspace

from .delegation import DelegationError, delegate_task, privacy_safe_env
from .job_results import forget_origin
from .jobs import finish_job
from .store_domains import ensure_domains


class _JsonArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:  # argparse's default writes non-JSON text
        raise DelegationError(400, message)


def _json_error(message: str) -> int:
    print(json.dumps({"ok": False, "error": str(message)}, ensure_ascii=False), file=sys.stderr)
    return 1


def _resolve_workspace(workspace_id: str):
    clean = str(workspace_id or "").strip()
    if not clean:
        return Workspace.from_env()
    host = Host.from_env()
    if not host.workspace_exists(clean):
        raise DelegationError(404, f"unknown workspace: {clean}")
    return host.workspace(clean)


def _origin_workspace(target):
    """The workspace of the chat that gives the order; the job may run elsewhere."""
    try:
        return Workspace.from_env()
    except Exception:  # noqa: BLE001 - an explicit target without an ambient workspace
        return target


def _supervisor_log_path(ws) -> Path:
    root = Path(getattr(ws, "relay_state", "") or (Path(ws.dir) / "relay"))
    root.mkdir(parents=True, exist_ok=True)
    return root / "delegation-supervisor.log"


def spawn_delegate_supervisor(ws, message_id: str) -> subprocess.Popen:
    """Spawn the durable planeless supervisor without shell interpolation."""
    cmd = [sys.executable, "-m", "klanker.delegate_supervisor",
           str(getattr(ws, "id", "") or ""), str(message_id or "")]
    env = privacy_safe_env()
    env["KLANKER_DELEGATION_SUPERVISOR"] = "1"
    # Delegated specialists inherit the parent's explicit execution-policy
    # mode (ask/plan/bypass) instead of silently downgrading to auto. The
    # routing defaults auto/fast need no propagation — they are the default.
    parent_mode = os.environ.get("KLANKER_TURN_MODE", "").strip().lower()
    if parent_mode in ("ask", "plan", "bypass"):
        env["KLANKER_TURN_MODE"] = parent_mode
    devnull = open(os.devnull, "rb")
    log = _supervisor_log_path(ws).open("ab")
    try:
        kwargs: dict = {
            "stdin": devnull,
            "stdout": subprocess.DEVNULL,
            "stderr": log,
            "env": env,
            "close_fds": True,
        }
        if os.name == "nt":
            kwargs["creationflags"] = (
                getattr(subprocess, "DETACHED_PROCESS", 0x00000008)
                | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
                | getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
            )
        else:
            kwargs["start_new_session"] = True
        return subprocess.Popen(cmd, **kwargs)
    finally:
        devnull.close()
        log.close()


def _parser() -> argparse.ArgumentParser:
    parser = _JsonArgumentParser(prog="klanker.delegate_tool")
    parser.add_argument("specialist")
    parser.add_argument("task_brief")
    parser.add_argument("--workspace-id", dest="workspace_id", default="")
    parser.add_argument("--mode", default="background")
    parser.add_argument("--mission-id", dest="mission_id", default="")
    parser.add_argument("--title", default="")
    parser.add_argument("--provider", default="")
    parser.add_argument("--model", default="")
    parser.add_argument("--reasoning", default="",
                        choices=["", "low", "medium", "high", "xhigh", "max"])
    parser.add_argument("--continue-task", dest="continue_task", default="")
    return parser


def main(argv: list[str] | None = None) -> int:
    try:
        args = _parser().parse_args(argv)
        mode = str(args.mode or "background").strip().lower()
        if mode != "background":
            raise DelegationError(400, f"unsupported mode {mode!r}: only 'background' is implemented")
        if os.environ.get("AGENTS_JOB_TASK_ID", "").strip():
            raise DelegationError(
                403, "a specialist does not hand out work; report what is missing, the lead decides")
        ws = _resolve_workspace(args.workspace_id)
        conn = connect(ws.dir / "store.db", check_same_thread=False)
        try:
            ensure_domains(conn)
            parent_mode = os.environ.get("KLANKER_TURN_MODE", "").strip().lower()
            receipt = delegate_task(
                ws,
                conn,
                specialist=str(args.specialist or ""),
                task_brief=str(args.task_brief or ""),
                supervise=False,
                mission_id=args.mission_id.strip(),
                title=args.title.strip(),
                provider=args.provider.strip(),
                model=args.model.strip(),
                reasoning=args.reasoning,
                continue_task=args.continue_task.strip(),
                turn_mode=parent_mode if parent_mode in ("ask", "plan", "bypass") else "",
                origin_session=os.environ.get("AGENTS_PARENT_SESSION", "").strip(),
                origin_ws=_origin_workspace(ws),
            )
        finally:
            conn.close()
        try:
            proc = spawn_delegate_supervisor(ws, receipt["message_id"])
        except Exception as exc:  # noqa: BLE001 - process-spawn failure is one loud tool error
            forget_origin(ws, receipt["task_id"])
            finish_job(ws, receipt["task_id"], status="failed", error=str(exc), exit_code=1)
            raise DelegationError(500, f"delegation supervisor spawn failed: {exc}") from exc
        out = {
            "ok": True,
            "mode": "background",
            "specialist": receipt["specialist"],
            "workspace": receipt["workspace"],
            "delegate": f"a2a:{receipt['message_id']}",
            "session": f"delegation:{receipt['task_id']}",
            "state": "running",
            "round": receipt.get("round") or 1,
            "note": "The result comes back into this chat by itself. End your turn.",
            "mission_id": receipt["mission_id"],
            "task_id": receipt["task_id"],
            "message_id": receipt["message_id"],
            "job_id": receipt.get("job_id") or receipt["task_id"],
            "supervisor_pid": int(proc.pid or 0),
        }
        print(json.dumps(out, ensure_ascii=False, separators=(",", ":")))
        return 0
    except DelegationError as exc:
        return _json_error(exc.message)
    except Exception as exc:  # noqa: BLE001 - the seam requires one JSON object on every failure
        return _json_error(str(exc))


if __name__ == "__main__":
    raise SystemExit(main())

"""Durable detached supervisor for one canonical specialist delegation.

The short-lived harness dispatcher exits after minting the signed A2A brief.
This process owns the blocking work: one fenced ``dispatch_one`` attempt with
the production loop-turn executor, claim watching when the race is lost or
the conversation is paused, and the shared terminal finalization.
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import signal
import sys
import threading

from agents_store.db import connect
from agents_workspace import Host

from .a2a_dispatch import make_loop_turn_executor
from .a2a_ops import _msg_envelope
from .delegation import JobWatch, _claimer_identity, supervise_delegation
from .jobs import supervisor_for
from .store_domains import ensure_domains

log = logging.getLogger("klanker.delegate_supervisor")


def _timeout_sec() -> int:
    try:
        return max(30, int(float(os.environ.get("KLANKER_DELEGATE_TIMEOUT_SEC", "3600") or 3600)))
    except (TypeError, ValueError):
        return 3600


def supervise_message(workspace_id: str, message_id: str) -> dict:
    """Execute/watch one stored delegation message and return its outcome."""
    ws_id = str(workspace_id or "").strip()
    mid = str(message_id or "").strip()
    if not ws_id:
        raise ValueError("workspace is required")
    if not mid:
        raise ValueError("message_id is required")
    host = Host.from_env()
    if not host.workspace_exists(ws_id):
        raise KeyError(f"unknown workspace: {ws_id}")
    ws = host.workspace(ws_id)

    conn = connect(ws.dir / "store.db", check_same_thread=False)
    try:
        ensure_domains(conn)
        envelope = _msg_envelope(conn, mid)
    finally:
        conn.close()
    if envelope is None:
        raise KeyError(f"a2a message not found: {mid}")
    payload = envelope.get("payload") if isinstance(envelope.get("payload"), dict) else {}
    metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
    mission_id = str(metadata.get("mission_id") or "").strip()
    task_id = str(metadata.get("task_id") or "").strip()
    if not mission_id or not task_id:
        raise KeyError(f"a2a message {mid} lacks delegation mission/task metadata")
    specialist = str((envelope.get("to") or {}).get("persona") or "").strip()
    if not specialist:
        raise KeyError(f"a2a message {mid} lacks a target specialist")

    identity = _claimer_identity()
    if not identity[0] or not identity[1]:
        raise RuntimeError("delegation supervisor cannot sign claims: device key unavailable")

    timeout = _timeout_sec()
    supervisor_for(ws).update_pid(task_id, os.getpid())
    watch = JobWatch(ws, task_id)
    if threading.current_thread() is threading.main_thread():
        signal.signal(signal.SIGTERM, lambda *_args: watch.cancel())
    executor = make_loop_turn_executor(workspace=ws_id, timeout_sec=timeout, watch=watch)
    return supervise_delegation(
        ws,
        message_id=mid,
        mission_id=mission_id,
        task_id=task_id,
        specialist=specialist,
        envelope=envelope,
        executor=executor,
        timeout_sec=timeout,
        claimer_identity=identity,
        watch=watch,
    )


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    parser = argparse.ArgumentParser(prog="klanker.delegate_supervisor")
    parser.add_argument("workspace")
    parser.add_argument("message_id")
    args = parser.parse_args(argv)
    try:
        outcome = supervise_message(args.workspace, args.message_id)
    except Exception as exc:  # noqa: BLE001 - detached failure must be loud in its log/exit code
        log.error("delegation supervision failed for %s/%s: %s",
                  args.workspace, args.message_id, exc)
        return 2
    print(json.dumps(outcome, ensure_ascii=False, separators=(",", ":")))
    if outcome.get("status") == "done":
        return 0
    log.error("delegation %s terminal state %s", args.message_id, outcome.get("claim_state"))
    return 1


if __name__ == "__main__":
    raise SystemExit(main())

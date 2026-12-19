"""Delegation dispatch bridge (klanker MAIN-2).

The main client delegates scoped task briefs to workspace specialists over
the canonical signed ``a2a_msg:*`` lane, then supervises the specialist's
background run and emits the delegation lifecycle:

- ``delegation.started`` — brief accepted, run dispatched
- ``delegation.blocked`` — specialist unknown/not a specialist/paused,
  or the privacy gate refused the dispatch (nothing was ever started)
- ``delegation.done`` / ``delegation.failed`` — terminal run state

Every event carries ``{mission_id, task_id, specialist, summary}``.

Strict privacy invariant: a specialist run in a shared workspace receives
only the explicit brief plus workspace context — the spawned environment
never carries ``AGENTS_USER``/``AGENTS_USER_DIR``, so zero User-Plane
memory is reachable. The strip is unconditional (shared check fails
closed), so a policy-resolution error can never leak the plane.
"""
from __future__ import annotations

import os
import subprocess
import sys
import threading
import time
import uuid
from typing import Any, Callable

from .a2a_ops import A2AOperationError, create_a2a_message
from .specialists import get_specialist, main_client_persona_id


class DelegationError(Exception):
    """One loud delegation failure with an HTTP-ish status."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = int(status)
        self.message = message


def _emit(kind: str, ws_id: str, *, mission_id: str, task_id: str,
          specialist: str, summary: str, **extra: Any) -> None:
    """Best-effort canonical delegation event; never blocks the write path."""
    try:
        from agents_relay import events as relay_events

        relay_events.emit_delegation_event(
            kind,
            {"mission_id": str(mission_id), "task_id": str(task_id),
             "specialist": str(specialist), "summary": str(summary), **extra},
            workspace=str(ws_id or ""),
        )
    except Exception:  # noqa: BLE001 - SSE is fan-out, never dispatch-gating
        pass


def scoped_brief_text(task_brief: str, *, mission_id: str = "", task_id: str = "") -> str:
    """The exact self-contained brief text a specialist receives.

    The brief is the contract: everything the specialist may know about
    the task lives inside it. Context headers carry ids only — never
    user-plane content.
    """
    lines = ["[task-brief]"]
    if mission_id:
        lines.append(f"mission: {mission_id}")
    if task_id:
        lines.append(f"task: {task_id}")
    lines.append("")
    lines.append(str(task_brief or "").strip())
    return "\n".join(lines)


def privacy_safe_env(base: dict | None = None) -> dict:
    """Delegation run environment with the User-Plane boundary stripped.

    User-plane memory never reaches a specialist run: the explicit brief
    plus workspace context is the entire input. Infra secrets are dropped
    by the suite env resolver downstream; here we sever the plane itself.
    """
    env = dict(os.environ if base is None else base)
    for key in ("AGENTS_USER", "AGENTS_USER_DIR"):
        env.pop(key, None)
    return env


def _default_run_turn(*, message: str, workspace: str, persona: str,
                      workdir: str = "", timeout_sec: int = 3600) -> dict:
    """Subprocess fallback runner: one ``klanker chat`` turn, planeless env."""
    cmd = [sys.executable, "-m", "klanker", "chat", message,
           "--workspace", workspace]
    if persona:
        cmd += ["--persona", persona]
    if workdir:
        cmd += ["--workdir", workdir]
    proc = subprocess.run(
        cmd, capture_output=True, text=True, timeout=max(30, int(timeout_sec)),
        env=privacy_safe_env())
    return {"reply": (proc.stdout or "")[-4000:], "returncode": proc.returncode,
            "error": (proc.stderr or "")[-1000:]}


def _coerce_result(res: Any) -> tuple[str, int]:
    reply = str(getattr(res, "reply", "") or (res.get("reply") if isinstance(res, dict) else "") or "")
    rc = getattr(res, "returncode", None)
    if rc is None and isinstance(res, dict):
        rc = res.get("returncode")
    try:
        rc = int(rc) if rc is not None else (0 if reply else 1)
    except (TypeError, ValueError):
        rc = 1
    return reply, rc


def delegate_task(
    ws,
    conn,
    *,
    specialist: str,
    task_brief: str,
    mission_id: str = "",
    task_id: str = "",
    run_turn: Callable | None = None,
    workdir: str = "",
    timeout_sec: int = 3600,
    now: float | None = None,
    supervise: bool = True,
) -> dict:
    """Dispatch one scoped delegation; returns the dispatch receipt.

    ``run_turn`` is the execution seam — serve wires the relay/kernel turn
    hook, tests inject a fake, and the subprocess fallback keeps CLI use
    working. With ``supervise=False`` the caller owns execution and only
    the brief+a2a lane is written (``delegation.started`` still emits).
    """
    from agents_store import mission_store

    from . import mission_distiller, mission_router

    ws_id = str(getattr(ws, "id", "") or "")
    specialist = str(specialist or "").strip()
    brief = str(task_brief or "").strip()
    task_id = str(task_id or "").strip() or f"task-{uuid.uuid4().hex[:16]}"
    if not brief:
        raise DelegationError(400, "task_brief is required")
    if not specialist:
        raise DelegationError(400, "specialist is required")

    # Mission grouping comes first so even a blocked delegation event
    # carries a real mission context (the contract requires non-empty ids).
    # Explicit id wins; otherwise deterministic routing auto-creates one
    # for the background task (never a throwaway).
    if mission_id:
        mission = mission_store.get_mission(conn, mission_id)
        if mission is None:
            raise DelegationError(404, f"mission not found: {mission_id}")
    else:
        routed = mission_router.route_event(
            conn, ws, text=brief, task_ref=task_id, delegation=True, now=now)
        mission_id = str(routed.get("mission_id") or "")
        if not mission_id:
            raise DelegationError(500, "mission routing failed for delegation")

    row = get_specialist(ws, specialist)
    if row is None:
        _emit("delegation.blocked", ws_id, mission_id=mission_id,
              task_id=task_id, specialist=specialist,
              summary=f"unknown specialist: {specialist}")
        raise DelegationError(404, f"unknown specialist: {specialist}")
    if row.get("accepts_messages") is False or str(row.get("status") or "") == "paused":
        _emit("delegation.blocked", ws_id, mission_id=mission_id,
              task_id=task_id, specialist=specialist,
              summary=f"specialist {specialist} is paused")
        raise DelegationError(409, f"specialist {specialist} is paused")
    mission_router.attach_ref(conn, mission_id, task_id, kind="task")
    mission_store.add_participant(conn, mission_id, specialist, actor="delegation")

    # Scoped brief over the canonical signed a2a_msg lane. The payload
    # metadata carries the scoping ids; the body is the entire brief.
    try:
        msg = create_a2a_message(
            conn, ws,
            to_persona=specialist,
            from_persona=main_client_persona_id(ws),
            body=scoped_brief_text(brief, mission_id=mission_id, task_id=task_id),
            kind="request",
            root_task_id=task_id,
            payload_metadata={
                "delegation": True,
                "mission_id": mission_id,
                "task_id": task_id,
                "privacy": "brief-only",
            },
            now=now,
        )
    except A2AOperationError as exc:
        _emit("delegation.blocked", ws_id, mission_id=mission_id, task_id=task_id,
              specialist=specialist, summary=f"a2a dispatch refused: {exc.message}")
        raise DelegationError(exc.status, exc.message) from exc

    receipt = {
        "ok": True,
        "mission_id": mission_id,
        "task_id": task_id,
        "specialist": specialist,
        "message_id": str(msg.get("message_id") or ""),
        "workspace": ws_id,
    }
    _emit("delegation.started", ws_id, mission_id=mission_id, task_id=task_id,
          specialist=specialist, summary=brief[:200], message_id=receipt["message_id"])

    if not supervise:
        return receipt

    def _run() -> None:
        runner = run_turn
        try:
            if runner is not None:
                res = runner(message=brief, user="delegation", channel="delegation",
                             session=task_id, workspace=ws_id, persona=specialist,
                             workdir=workdir, timeout_sec=timeout_sec)
            else:
                res = _default_run_turn(message=scoped_brief_text(
                    brief, mission_id=mission_id, task_id=task_id),
                    workspace=ws_id, persona=specialist, workdir=workdir,
                    timeout_sec=timeout_sec)
            reply, rc = _coerce_result(res)
            status = "done" if rc == 0 else "failed"
        except Exception as exc:  # noqa: BLE001 - supervision must not kill the relay
            reply, status = str(exc)[:500], "failed"
        summary = (reply or status)[:200]
        kind = "delegation.done" if status == "done" else "delegation.failed"
        _emit(kind, ws_id, mission_id=mission_id, task_id=task_id,
              specialist=specialist, summary=summary)
        # Distillation is incremental best-effort and runs on its own
        # connection — sqlite handles must never be shared across threads.
        thread_conn = None
        try:
            from agents_store.db import connect as _connect

            from .store_domains import ensure_domains as _ensure

            thread_conn = _connect(ws.dir / "store.db", check_same_thread=False)
            _ensure(thread_conn)
            mission_distiller.distill_task_transition(
                thread_conn, ws, mission_id=mission_id, task_id=task_id,
                status=status, summary=summary, actor="delegation")
        except Exception:  # noqa: BLE001 - distillation never fails the run
            pass
        finally:
            if thread_conn is not None:
                try:
                    thread_conn.close()
                except Exception:  # noqa: BLE001
                    pass

    threading.Thread(target=_run, daemon=True, name=f"delegation-{task_id}").start()
    return receipt


def delegate_route(h: Any, method: str, path: str, query: dict[str, str]) -> bool:
    """``POST /v1/workspaces/<ws>/delegations`` — harness-tool/operator bridge.

    Body: ``{specialist, task_brief, mission_id?, task_id?, wait?}``.
    Auth is the shared operator edge; device tokens never reach it.
    """
    parts = path.rstrip("/").split("/")
    if len(parts) != 5 or parts[1] != "v1" or parts[2] != "workspaces" or parts[4] != "delegations":
        return False
    import urllib.parse

    from agents_store.db import connect

    from .store_domains import ensure_domains

    ws_id = urllib.parse.unquote(parts[3])
    from .mgmt import _operator_edge_allowed

    if not _operator_edge_allowed(h, query, "delegation"):
        return True
    if method != "POST":
        h.send_error(405, "method not allowed")
        return True
    try:
        from agents_workspace import Host

        host = Host.from_env()
        if not host.workspace_exists(ws_id):
            h.send_error(404, "unknown workspace")
            return True
        ws = host.workspace(ws_id)
    except Exception:  # noqa: BLE001
        h.send_error(404, "unknown workspace")
        return True
    body = h._read_json()
    if body is None:
        return True
    if not isinstance(body, dict):
        h.send_error(400, "JSON object body is required")
        return True
    conn = None
    try:
        conn = connect(ws.dir / "store.db", check_same_thread=False)
        ensure_domains(conn)
        receipt = delegate_task(
            ws, conn,
            specialist=str(body.get("specialist") or ""),
            task_brief=str(body.get("task_brief") or body.get("brief") or ""),
            mission_id=str(body.get("mission_id") or ""),
            task_id=str(body.get("task_id") or ""),
            workdir=str(body.get("workdir") or ""),
        )
    except DelegationError as exc:
        h.send_error(exc.status, exc.message)
        return True
    finally:
        if conn is not None:
            conn.close()
    h._write_json(receipt, 201)
    return True

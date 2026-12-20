"""Detached background runner: `klanker bg`, `ps`, `logs`, `kill`.

Each `klanker bg "<task>"` spawns a detached `klanker _bg-run` child that runs
one non-interactive harness turn. Session bookkeeping is two flat files under
``<host>/run/bg-sessions/`` — ``<id>.json`` (pid, task, status) and ``<id>.log``
(merged child output). No daemon, no broker: subprocess + file descriptors.
"""

from __future__ import annotations

import json
import os
import secrets
import signal
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

def _dir() -> Path:
    from agents_workspace import Host
    d = Host.from_env().run / "bg-sessions"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _meta_path(bid: str) -> Path:
    return _dir() / f"{bid}.json"


def _log_path(bid: str) -> Path:
    return _dir() / f"{bid}.log"


def _read_meta(bid: str) -> dict[str, Any]:
    try:
        data = json.loads(_meta_path(bid).read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_meta(meta: dict[str, Any]) -> None:
    path = _meta_path(str(meta.get("id") or ""))
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(meta, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    tmp.replace(path)


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        try:
            out = subprocess.run(
                ["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"],
                capture_output=True, text=True, errors="replace", timeout=5,
            )
        except (OSError, subprocess.SubprocessError):
            return False
        return f'"{pid}"' in (out.stdout or "")
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _kill_tree(pid: int) -> None:
    """Kill `pid` and its children. Never signals our own process group."""
    if pid <= 0:
        return
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/F", "/T", "/PID", str(pid)],
            capture_output=True, check=False,
        )
        return
    try:
        pgid = os.getpgid(pid)
    except ProcessLookupError:
        return
    if pgid == os.getpgrp():
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            return
        time.sleep(0.3)
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        return
    try:
        os.killpg(pgid, signal.SIGTERM)
    except ProcessLookupError:
        return
    deadline = time.monotonic() + 0.5
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return
        time.sleep(0.05)
    try:
        os.killpg(pgid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def _status(meta: dict[str, Any]) -> str:
    state = str(meta.get("status") or "")
    if state in ("running", "spawned"):
        return "running" if _pid_alive(int(meta.get("pid") or 0)) else "exited"
    return state or "exited"


def _resolve_bg_context(
    workspace: str = "", workdir: str = ""
) -> tuple[str, str, Any]:
    """Resolve (workspace_id, workdir, Workspace | None) without failing when no ws exists."""
    from agents_workspace import Host, Workspace
    from agents_workspace.compat import read_alias

    ws_id = (workspace or "").strip() or os.environ.get("AGENTS_WORKSPACE", "").strip()
    wd = (workdir or "").strip() or read_alias(
        None, "AGENTS_WORKDIR", "AGENTS_WORKSPACE_DIR"
    )
    ws_obj = None
    if ws_id:
        host = Host.from_env()
        if not host.workspace_exists(ws_id):
            raise ValueError(f"unknown workspace: {ws_id}")
        ws_obj = host.workspace(ws_id)
    else:
        try:
            ws_obj = Workspace.from_env()
            ws_id = ws_obj.id
        except Exception:
            ws_obj = None
    if not wd and ws_obj is not None:
        wd = str(ws_obj.workdir)
    return ws_id, wd, ws_obj


def spawn(
    task: str,
    *,
    user: str = "user",
    provider: str = "",
    workspace: str = "",
    workdir: str = "",
    actor: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Detach one background turn. Returns the session row."""
    task = (task or "").strip()
    if not task:
        raise ValueError("task is required")
    ws_id, wd, ws_obj = _resolve_bg_context(workspace=workspace, workdir=workdir)
    if actor is None and ws_obj is not None:
        try:
            from .actorplane import owner_actor

            actor = owner_actor(ws_obj)
        except Exception:  # noqa: BLE001 - unproven operator identity is planeless
            actor = {}
    actor = dict(actor or {})
    bid = "bg_" + secrets.token_hex(4)
    meta: dict[str, Any] = {
        "id": bid,
        "session": f"ses_{bid}",
        "task": task,
        "user": user,
        "actor": actor,
        "provider": provider or "",
        "workspace": ws_id,
        "workdir": wd,
        "pid": 0,
        "started": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "status": "spawned",
        "log": str(_log_path(bid)),
    }
    cmd = [sys.executable, "-m", "klanker", "_bg-run", bid]
    if user:
        cmd += ["--user", user]
    if provider:
        cmd += ["--provider", provider]
    log_fh = open(meta["log"], "ab")  # noqa: SIM115 — handed to the child
    kwargs: dict[str, Any] = {
        "stdout": log_fh,
        "stderr": subprocess.STDOUT,
        "stdin": subprocess.DEVNULL,
        "close_fds": True,
    }
    if ws_obj is not None:
        from .userplane import hardened_workspace_env

        kwargs["env"] = (
            hardened_workspace_env(ws_obj, workdir=wd, actor=actor)
            if wd else hardened_workspace_env(ws_obj, actor=actor)
        )
    if os.name == "nt":
        kwargs["creationflags"] = (
            subprocess.CREATE_NO_WINDOW
            | subprocess.CREATE_NEW_PROCESS_GROUP
            | getattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0)
        )
    else:
        kwargs["start_new_session"] = True
    proc = subprocess.Popen(cmd, **kwargs)
    log_fh.close()
    meta["pid"] = proc.pid
    _write_meta(meta)
    if ws_obj is not None:
        meta["mission_id"] = _mission_route_start(ws_obj, bid, task)
        meta["job_id"] = bid
        try:
            from .jobs import job_title, register_job

            register_job(
                ws_obj, bid, mission_id=str(meta.get("mission_id") or ""),
                title=job_title(task, fallback=f"background {bid}"),
                session_id=str(meta.get("session") or ""),
                mode="background", status="queued", pid=int(proc.pid or 0))
        except Exception:  # noqa: BLE001 - visibility never changes spawn semantics
            pass
        _write_meta(meta)
    return meta


def _mission_conn(ws_obj):
    """Store connection for mission wiring, or None when unavailable."""
    try:
        from agents_store.db import connect

        from .store_domains import ensure_domains

        conn = connect(Path(ws_obj.dir) / "store.db", check_same_thread=False)
        ensure_domains(conn)
        return conn
    except Exception:  # noqa: BLE001 - mission wiring is best-effort
        return None


def _mission_route_start(ws_obj, bid: str, task: str) -> str:
    """Best-effort mission grouping for one spawned background task."""
    conn = None
    try:
        from . import mission_router

        conn = _mission_conn(ws_obj)
        if conn is None:
            return ""
        routed = mission_router.route_event(conn, ws_obj, text=task, task_ref=bid)
        return str(routed.get("mission_id") or "")
    except Exception:  # noqa: BLE001 - routing never breaks bg spawn
        return ""
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass


def _mission_distill_finish(ws_obj, bid: str, task: str, rc: int) -> None:
    """Best-effort terminal distillation of one background task."""
    conn = None
    try:
        from . import mission_distiller, mission_router

        conn = _mission_conn(ws_obj)
        if conn is None:
            return
        mission = mission_router.mission_for_ref(
            conn, bid, kind="task",
            workspace_id=str(getattr(ws_obj, "id", "") or ""))
        if mission is None:
            return
        mission_distiller.distill_task_transition(
            conn, ws_obj, mission_id=str(mission["mission_id"]), task_id=bid,
            status="done" if rc == 0 else "failed",
            summary=f"bg {bid} {'finished' if rc == 0 else f'exit {rc}'}: {task[:120]}",
            actor="bg")
    except Exception:  # noqa: BLE001 - distillation never breaks bg finish
        pass
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass


def list_sessions(*, workspace: str = "") -> list[dict[str, Any]]:
    rows = []
    ws_filter = (workspace or "").strip()
    for path in sorted(_dir().glob("bg_*.json")):
        meta = _read_meta(path.stem)
        if not meta:
            continue
        meta.setdefault("workspace", "")
        meta.setdefault("workdir", "")
        if ws_filter and meta.get("workspace") != ws_filter:
            continue
        meta["status"] = _status(meta)
        rows.append(meta)
    rows.sort(key=lambda m: str(m.get("started") or ""), reverse=True)
    return rows


def find(bid: str) -> dict[str, Any]:
    meta = _read_meta(bid)
    if meta:
        meta.setdefault("workspace", "")
        meta.setdefault("workdir", "")
        meta["status"] = _status(meta)
    return meta


def restart(bid: str) -> dict[str, Any]:
    """Restart an existing background job preserving its workspace and workdir."""
    meta = _read_meta(bid)
    if not meta:
        raise ValueError(f"unknown session: {bid}")
    return spawn(
        str(meta.get("task") or ""),
        user=str(meta.get("user") or "user"),
        provider=str(meta.get("provider") or ""),
        workspace=str(meta.get("workspace") or ""),
        workdir=str(meta.get("workdir") or ""),
        actor=dict(meta.get("actor") or {}) if isinstance(meta.get("actor"), dict) else None,
    )


def kill(bid: str) -> dict[str, Any]:
    meta = _read_meta(bid)
    if not meta:
        raise ValueError(f"unknown session: {bid}")
    if _status(meta) == "running":
        _kill_tree(int(meta.get("pid") or 0))
        meta["status"] = "killed"
        meta["finished"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        _write_meta(meta)
        ws_ref = str(meta.get("workspace") or "").strip()
        if ws_ref:
            try:
                from agents_workspace import Host

                from .jobs import finish_job

                host = Host.from_env()
                ws_obj = host.workspace(ws_ref) if host.workspace_exists(ws_ref) else None
                if ws_obj is not None:
                    finish_job(
                        ws_obj, bid, status="canceled", exit_code=None,
                        step_summary=f"background task killed: {str(meta.get('task') or '')[:120]}",
                        error="killed")
            except Exception:  # noqa: BLE001 - kill already happened; visibility is best-effort
                pass
    return meta


def log_tail(bid: str, lines: int = 0) -> str:
    try:
        text = _log_path(bid).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    if lines and lines > 0:
        return "\n".join(text.splitlines()[-lines:])
    return text


def follow(bid: str, interval: float = 0.5) -> None:
    """Print new log lines until the child exits or Ctrl-C."""
    path = _log_path(bid)
    try:
        fh = path.open("r", encoding="utf-8", errors="replace")
    except OSError:
        return
    with fh:
        while True:
            chunk = fh.read()
            if chunk:
                print(chunk, end="", flush=True)
                continue
            if _status(find(bid)) != "running":
                break
            time.sleep(interval)


def _fmt_rows(rows: list[dict[str, Any]]) -> str:
    if not rows:
        return "No background sessions."
    lines = [f"{'id':<12} {'pid':<8} {'status':<8} {'started':<21} task"]
    for m in rows:
        preview = str(m.get("task") or "")[:60]
        lines.append(
            f"{m.get('id',''):<12} {m.get('pid',''):<8} {m.get('status',''):<8} "
            f"{str(m.get('started') or ''):<21} {preview}"
        )
    return "\n".join(lines)


def run_child(bid: str, *, user: str, provider: str) -> int:
    """Entry point of the detached child: run the task, then record the rc."""
    os.environ["KLANKER_RUN_MODE"] = "background"
    meta = _read_meta(bid)
    if not meta:
        print(f"unknown bg session: {bid}", file=sys.stderr)
        return 2
    meta["status"] = "running"
    _write_meta(meta)
    ws_ref = str(meta.get("workspace") or "").strip()
    try:
        if ws_ref:
            from agents_workspace import Host

            from .jobs import progress_job

            host = Host.from_env()
            ws_job = host.workspace(ws_ref) if host.workspace_exists(ws_ref) else None
            if ws_job is not None:
                progress_job(
                    ws_job, bid, status="running",
                    step_summary=f"background turn running: {str(meta.get('task') or '')[:120]}")
    except Exception:  # noqa: BLE001 - visibility never changes execution
        pass
    try:
        from agents_workspace import Host
        from .nucleus import Nucleus

        wd = str(meta.get("workdir") or "").strip()
        ws_obj = None
        if ws_ref:
            host = Host.from_env()
            if not host.workspace_exists(ws_ref):
                raise ValueError(f"unknown workspace: {ws_ref}")
            ws_obj = host.workspace(ws_ref)
        eff_provider = provider or str(meta.get("provider") or "").strip() or None
        rc = Nucleus().run_turn(
            message=str(meta.get("task") or ""),
            user=user or str(meta.get("user") or "user"),
            session=str(meta.get("session") or f"ses_{bid}"),
            channel="bg",
            provider=eff_provider,
            workspace=ws_obj,
            workdir=wd,
            actor=dict(meta.get("actor") or {}) if isinstance(meta.get("actor"), dict) else {},
        )
    except Exception as exc:  # child must always write its end state
        print(f"bg run failed: {exc}", file=sys.stderr)
        rc = 1
    meta = _read_meta(bid) or meta
    if meta.get("status") != "killed":
        meta["status"] = "exited"
        meta["rc"] = rc
        meta["finished"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        _write_meta(meta)
        if ws_obj is not None:
            try:
                from .jobs import finish_job

                finish_job(
                    ws_obj, bid, status="done" if rc == 0 else "failed",
                    exit_code=rc,
                    step_summary=f"background task {'finished' if rc == 0 else 'failed'}: {str(meta.get('task') or '')[:120]}",
                    error="" if rc == 0 else f"exit {rc}",
                    turn_entry={
                        "session": str(meta.get("session") or ""),
                        "status": "done" if rc == 0 else "failed",
                        "exit_code": rc,
                    })
            except Exception:  # noqa: BLE001 - visibility never changes rc
                pass
            _mission_distill_finish(ws_obj, bid, str(meta.get("task") or ""), rc)
        try:
            from .notifsync import emit_klanker_notification

            task = str(meta.get("task") or "")
            session = str(meta.get("session") or "")
            emit_klanker_notification(
                type="bg_job" if rc == 0 else "failure",
                title=f"Background task {'finished' if rc == 0 else 'failed'}: {task[:80]}",
                body=log_tail(bid, lines=20) or f"exit {rc}",
                workspace=ws_ref,
                session=session,
                source=f"bg:{bid}",
                ref_id=bid,
                url=f"/?workspace={ws_ref}&session={session}" if ws_ref else "/",
            )
        except Exception:  # noqa: BLE001 - notification must never change rc
            pass
    return rc


def dispatch(args) -> int:
    """CLI dispatch for bg / ps / logs / kill / _bg-run."""
    command = args.command
    if command == "bg":
        try:
            meta = spawn(
                getattr(args, "task", "") or "",
                user=getattr(args, "user", "user") or "user",
                provider=getattr(args, "provider", "") or "",
                workspace=getattr(args, "workspace", "") or "",
                workdir=getattr(args, "workdir", "") or "",
            )
        except ValueError as exc:
            print(f"Error: {exc}", file=sys.stderr)
            return 2
        print(f"{meta['id']} pid {meta['pid']} — logs: klanker logs {meta['id']}")
        return 0
    if command == "ps":
        print(_fmt_rows(list_sessions(workspace=getattr(args, "workspace", "") or "")))
        return 0
    if command == "logs":
        bid = getattr(args, "id", "") or ""
        meta = _read_meta(bid)
        if not meta:
            print(f"Error: unknown session: {bid}", file=sys.stderr)
            return 2
        if getattr(args, "follow", False):
            print(log_tail(bid), end="", flush=True)
            try:
                follow(bid)
            except KeyboardInterrupt:
                pass
        else:
            print(log_tail(bid, lines=int(getattr(args, "lines", 0) or 0)), end="")
            print()
        return 0
    if command == "kill":
        bid = getattr(args, "id", "") or ""
        try:
            meta = kill(bid)
        except ValueError as exc:
            print(f"Error: {exc}", file=sys.stderr)
            return 2
        print(f"{meta['id']} {meta['status']}")
        return 0
    if command == "_bg-run":
        return run_child(
            getattr(args, "id", "") or "",
            user=getattr(args, "user", "user") or "user",
            provider=getattr(args, "provider", "") or "",
        )
    return 2

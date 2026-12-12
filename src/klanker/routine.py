"""Klanker routines: LLM turns on a schedule, plus the serve ticker.

Job files live in the workspace ``schedules/`` dir (``AGENTS_SCHEDULES_DIR``) and use
``kind=routine``. The verb is ``python -m klanker routine run <name> --scheduled``
so a harness ``tick()`` that only knows verbs still runs them.

Same-minute duplicates share ``<job>.json.last``.

A harness that exposes ``register_routine_handler`` locks ``<schedules>/tick.lock``
inside ``tick()`` (blocking flock). This process must not flock that file: a
second fd in the same process deadlocks. The ticker calls ``tick()`` directly.

Older harness builds have no handler. The ticker then takes a non-blocking lock
on ``<schedules>/.tick.lock`` (a different file) so two Klanker processes do not
overlap. An external scheduler (``python -m runner.schedule tick``) does not
share that file. Remove it, or run it as the same user as ``klanker serve``.

When the harness callback exists, this module registers it via
``register_routine_handler`` (or ``tick(run_routine=...)`` /
``tick(routine_handler=...)`` / ``set_routine_handler`` / ``set_run_routine``).
"""

from __future__ import annotations

import argparse
import contextlib
import inspect
import json
import logging
import os
import re
import subprocess
import sys
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterator
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from agents_workspace import Host, Workspace

log = logging.getLogger("klanker.routine")

TICK_INTERVAL_SEC = 60
TICK_LOCK_NAME = ".tick.lock"
TRAILER = "---agents-loop-trailer---"
# Finish the turn before the harness job timeout so that timeout wins the race.
TURN_TIMEOUT_SLACK_SEC = 30
# Turn time a routine gets on top of one full approval wait.
ROUTINE_WORK_SEC = 300
_HANDLER_READY = False
_FAILURE_HANDLER_READY = False

TurnFn = Callable[[dict[str, Any]], tuple[int, str]]
DeliverFn = Callable[[str, str], None]


def _ws_or_env(ws: "Workspace | None") -> "Workspace":
    return ws if ws is not None else Workspace.from_env()


def schedules_path(ws: "Workspace | None" = None) -> Path:
    """Schedule job directory for ``ws`` (env workspace when None). No mkdir."""
    return _ws_or_env(ws).schedules


def schedules_dir(ws: "Workspace | None" = None) -> Path:
    path = schedules_path(ws)
    path.mkdir(parents=True, exist_ok=True)
    return path


def tick_lock_path() -> Path:
    return schedules_dir() / TICK_LOCK_NAME


def ticker_enabled() -> bool:
    return os.environ.get("KLANKER_TICK", "1").strip().lower() not in ("0", "false", "no", "off")


def slugify(name: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9_\-\.]", "_", (name or "").strip())
    if not slug or slug in (".", ".."):
        raise ValueError("name is required")
    return slug


def is_no_update(text: str) -> bool:
    body = (text or "").strip()
    return body == "NO_UPDATE" or body.startswith("NO_UPDATE")


def extract_reply(stdout: str) -> str:
    text = stdout or ""
    if TRAILER in text:
        text = text.split(TRAILER, 1)[0]
    return text.strip()


def _zone(name: str):
    cleaned = (name or "").strip() or "UTC"
    try:
        return ZoneInfo(cleaned)
    except (ZoneInfoNotFoundError, ValueError, OSError, KeyError):
        return timezone.utc


def minute_key(job: dict[str, Any], now: datetime | None = None) -> str:
    tz = _zone(str(job.get("timezone") or os.environ.get("TZ") or "UTC"))
    current = now.astimezone(tz) if now else datetime.now(tz)
    return current.strftime("%Y-%m-%dT%H:%M")


def _lock_nb(fh: Any) -> bool:
    try:
        import fcntl
    except ImportError:
        fcntl = None  # type: ignore[assignment]
    if fcntl is not None:
        try:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except BlockingIOError:
            return False
    import msvcrt

    try:
        fh.seek(0)
        if fh.read(1) == b"":
            fh.write(b"\0")
            fh.flush()
        fh.seek(0)
        msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
        return True
    except OSError:
        return False


def _lock_ex(fh: Any) -> None:
    try:
        import fcntl
    except ImportError:
        fcntl = None  # type: ignore[assignment]
    if fcntl is not None:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        return
    import msvcrt

    fh.seek(0)
    if fh.read(1) == b"":
        fh.write(b"\0")
        fh.flush()
    fh.seek(0)
    msvcrt.locking(fh.fileno(), msvcrt.LK_LOCK, 1)


def _unlock(fh: Any) -> None:
    try:
        import fcntl
    except ImportError:
        fcntl = None  # type: ignore[assignment]
    if fcntl is not None:
        fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
        return
    import msvcrt

    try:
        fh.seek(0)
        msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
    except OSError:
        pass


@contextlib.contextmanager
def tick_lock() -> Iterator[bool]:
    """Yield True when this process holds ``.tick.lock``, else False."""
    path = tick_lock_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    fh = open(path, "a+b")
    owned = False
    try:
        owned = _lock_nb(fh)
        yield owned
    finally:
        if owned:
            _unlock(fh)
        fh.close()


@contextlib.contextmanager
def _job_lock(path: Path) -> Iterator[None]:
    lock_path = path.with_suffix(".lock")
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    fh = open(lock_path, "a+b")
    try:
        _lock_ex(fh)
        yield
    finally:
        _unlock(fh)
        fh.close()


def _stamp_path(path: Path) -> Path:
    return path.with_name(path.name + ".last")


def claim_minute(path: Path, minute: str, *, force: bool) -> bool:
    """Return True if this caller should run the routine for ``minute``."""
    stamp = _stamp_path(path)
    with _job_lock(path):
        current = stamp.read_text(encoding="utf-8").strip() if stamp.is_file() else ""
        if not force and current == minute:
            return False
        stamp.write_text(minute + "\n", encoding="utf-8")
        return True


def release_minute(path: Path, minute: str) -> None:
    stamp = _stamp_path(path)
    with _job_lock(path):
        if stamp.is_file() and stamp.read_text(encoding="utf-8").strip() == minute:
            stamp.unlink()


def _normalize_at(at: str, timezone_name: str) -> str:
    try:
        from runner.schedule import parse_due_time

        return parse_due_time(at, timezone_name=timezone_name).isoformat()
    except Exception:
        return at.strip()


def resolve_channel(explicit: str = "") -> str:
    """Channel for a new job: explicit arg, then the turn/serve env, else local."""
    chosen = str(explicit or "").strip()
    if chosen:
        return chosen
    env = os.environ.get("KLANKER_CHANNEL", "").strip()
    return env or "local"


def default_routine_user(explicit: str = "") -> str:
    """User for a one-sentence routine: explicit arg, then ``KLANKER_USER``, else local."""
    chosen = str(explicit or "").strip()
    if chosen:
        return chosen
    env = os.environ.get("KLANKER_USER", "").strip()
    return env or "local"


def explicit_routine_target(explicit: str = "") -> str:
    """Canonical ChatTarget from an explicit value only; ambient env never applies."""
    chosen = str(explicit or "").strip()
    if not chosen:
        return ""
    try:
        from agents_relay.chat_types import ChatTarget

        return ChatTarget.parse(chosen).key
    except Exception:
        return ""


def default_routine_target(explicit: str = "") -> str:
    """Canonical ChatTarget for a new routine: explicit arg, then ``KLANKER_CHAT_TARGET``."""
    target = explicit_routine_target(explicit)
    if target:
        return target
    return explicit_routine_target(os.environ.get("KLANKER_CHAT_TARGET", ""))


def relay_can_deliver(channel: str, user: str, chat_target: str = "") -> bool:
    """Whether a routine reply can go through relay chat delivery.

    A canonical `platform:space:channel[:thread]` target wins. Bare numeric
    ids remain the legacy Telegram-only shape for old routines.
    """
    target = explicit_routine_target(chat_target)
    if target:
        try:
            from agents_relay.chat_types import ChatTarget

            return ChatTarget.parse(target).platform in {"telegram", "discord"}
        except Exception:
            return False
    text = str(user or "").strip()
    if not text:
        return False
    try:
        int(text)
    except (TypeError, ValueError):
        return False
    return str(channel or "").strip().lower() == "telegram"


def loop_supports_detached_session() -> bool:
    """True when this harness ``runner.loop`` accepts ``--detached-session``."""
    try:
        import runner.loop as loop
    except ImportError:
        return False
    try:
        source = inspect.getsource(loop)
    except OSError:
        return False
    return "--detached-session" in source


def configured_timezone_name() -> str:
    """Job zone: harness ``configured_timezone()``, else ``AGENTS_TIMEZONE`` / ``TZ`` / UTC."""
    try:
        from runner.schedule import configured_timezone

        zone = str(configured_timezone() or "").strip()
        if zone:
            return zone
    except Exception:
        pass
    named = os.environ.get("AGENTS_TIMEZONE", "").strip()
    if named:
        return named
    return os.environ.get("TZ", "").strip() or "UTC"


def default_routine_timeout_sec() -> int:
    """Default job timeout: the turn budget outlasts the approval wait.

    A routine that hits an approval prompt must not be killed before the
    harness gives up on the approver, so the turn budget (job timeout minus
    ``TURN_TIMEOUT_SLACK_SEC``) covers one full approval wait plus
    ``ROUTINE_WORK_SEC`` of model and tool time.
    """
    from .gating import approval_wait_sec

    return approval_wait_sec() + ROUTINE_WORK_SEC + TURN_TIMEOUT_SLACK_SEC


def turn_timeout_sec(job: dict[str, Any]) -> int:
    """Subprocess budget strictly under the job's ``timeout_sec`` when that is > 1."""
    raw = job.get("timeout_sec")
    try:
        job_timeout = int(default_routine_timeout_sec() if raw in (None, "") else raw)
    except (TypeError, ValueError):
        job_timeout = default_routine_timeout_sec()
    job_timeout = max(1, job_timeout)
    if job_timeout <= 1:
        return 1
    margin = TURN_TIMEOUT_SLACK_SEC if job_timeout > TURN_TIMEOUT_SLACK_SEC else 1
    return job_timeout - margin


def harness_owns_tick_lock() -> bool:
    """True when ``tick()`` takes ``tick.lock`` itself (do not flock it here)."""
    try:
        from runner import schedule as sched
    except ImportError:
        return False
    return callable(getattr(sched, "register_routine_handler", None))


def add_routine(
    *,
    name: str = "",
    prompt: str = "",
    user: str = "",
    at: str | None = None,
    cron: str | None = None,
    timezone_name: str = "",
    timeout_sec: int | None = None,
    channel: str = "",
    workspace: str = "",
    chat_target: str = "",
    ws: "Workspace | None" = None,
) -> dict[str, Any]:
    if not (prompt or "").strip():
        raise ValueError("prompt is required")
    if not (user or "").strip():
        raise ValueError("user is required")
    if not (at or cron):
        raise ValueError("at or cron is required")
    if at and cron:
        raise ValueError("pass either at or cron")
    slug = slugify(name) if (name or "").strip() else slugify(f"routine_{int(datetime.now(timezone.utc).timestamp())}")
    session = f"routine:{slug}"
    zone = (timezone_name or "").strip() or configured_timezone_name()
    manifest: dict[str, Any] = {
        "name": slug,
        "kind": "routine",
        "prompt": prompt.strip(),
        "user": str(user).strip(),
        "session": session,
        "verb": f"python -m klanker routine run {slug} --scheduled",
        "cadence": "one_shot" if at else "cron",
        "rests_on": f"Klanker routine {slug}",
        "expected_exit": 0,
        "timeout_sec": int(timeout_sec or default_routine_timeout_sec()),
        "one_shot": bool(at) and not bool(cron),
        "paused": False,
        "channel": resolve_channel(channel),
        "timezone": zone,
    }
    if ws is not None:
        manifest["workspace"] = ws.id
    elif (workspace or "").strip():
        manifest["workspace"] = workspace.strip()
    target = default_routine_target(chat_target)
    if target:
        manifest["chat_target"] = target
    if at:
        manifest["at"] = _normalize_at(at, zone)
        manifest["cadence"] = "one_shot"
        manifest["one_shot"] = True
    if cron:
        manifest["cron"] = cron.strip()
        manifest["cadence"] = "cron"
        manifest["one_shot"] = False
    if ws is not None:
        target = ws.schedules
        target.mkdir(parents=True, exist_ok=True)
    else:
        if (workspace or "").strip():
            host = Host.from_env()
            resolved = host.workspace(workspace) if host.workspace_exists(workspace) else None
            if resolved is None:
                raise ValueError(f"unknown workspace: {workspace}")
            target = resolved.schedules
            target.mkdir(parents=True, exist_ok=True)
        else:
            target = schedules_dir()
    path = target / f"{slug}.json"
    path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    manifest["_file"] = str(path)
    return manifest


def _routine_dirs() -> list[tuple[str, Path]]:
    """Every workspace schedules dir, labelled for listing."""
    from agents_workspace import Workspace

    rows: list[tuple[str, Path]] = []
    seen: set[str] = set()
    for ws in Workspace.list_all():
        path = ws.schedules
        key = str(path)
        if key in seen:
            continue
        seen.add(key)
        rows.append((ws.label or ws.id or ws.dir.name, path))
    return rows


def list_routines(ws: "Workspace | None" = None) -> list[dict[str, Any]]:
    """All workspaces' routines, or only ``ws``'s when given."""
    rows: list[dict[str, Any]] = []
    dirs = (
        [(ws.label or ws.id or ws.dir.name, ws.schedules)]
        if ws is not None
        else _routine_dirs()
    )
    for label, root in dirs:
        if not root.is_dir():
            continue
        for path in sorted(root.glob("*.json")):
            if path.name.startswith("."):
                continue
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            if isinstance(data, dict) and data.get("kind") == "routine":
                data["paused"] = bool(data.get("paused"))
                data["workspace"] = label
                data["_file"] = str(path)
                rows.append(data)
    return rows


def job_path(name: str, ws: "Workspace | None" = None) -> Path:
    slug = slugify(name)
    if ws is not None:
        return ws.schedules / f"{slug}.json"
    for _label, root in _routine_dirs():
        candidate = root / f"{slug}.json"
        if candidate.is_file():
            return candidate
    return schedules_dir() / f"{slug}.json"


def load_routine(name: str, ws: "Workspace | None" = None) -> dict[str, Any]:
    path = job_path(name, ws)
    if not path.is_file():
        raise FileNotFoundError(name)
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("kind") != "routine":
        raise ValueError(f"{name} is not a routine")
    data["_file"] = str(path)
    return data


def _write_job(path: Path, data: dict[str, Any]) -> None:
    body = {key: value for key, value in data.items() if key != "_file"}
    path.write_text(json.dumps(body, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def set_paused(
    name: str, paused: bool, ws: "Workspace | None" = None
) -> dict[str, Any]:
    """Keep the job file. ``paused`` stops the ticker from running a turn."""
    path = job_path(name, ws)
    job = load_routine(name, ws)
    job["paused"] = bool(paused)
    _write_job(path, job)
    job["_file"] = str(path)
    return job


def pause_routine(name: str, ws: "Workspace | None" = None) -> dict[str, Any]:
    return set_paused(name, True, ws)


def resume_routine(name: str, ws: "Workspace | None" = None) -> dict[str, Any]:
    return set_paused(name, False, ws)


def remove_routine(name: str, ws: "Workspace | None" = None) -> bool:
    path = job_path(name, ws)
    if not path.is_file():
        return False
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("kind") != "routine":
        raise ValueError(f"{name} is not a routine")
    path.unlink()
    _unlink_quiet(_stamp_path(path))
    _unlink_quiet(path.with_suffix(".lock"))
    return True


def default_turn(
    job: dict[str, Any], workspace: "Workspace | None" = None
) -> tuple[int, str]:
    from .prompt import save_system_prompt
    from .sensing import probe_host

    prompt_file = save_system_prompt(probe_host(), workspace=workspace)
    user = str(job.get("user") or "").strip() or "routine"
    channel = resolve_channel(str(job.get("channel") or ""))
    session = str(job.get("session") or f"routine:{job.get('name')}")
    message = str(job.get("prompt") or "")
    provider = os.environ.get("LOOP_PROVIDER", "openai.default") or "openai.default"
    timeout = turn_timeout_sec(job)
    cmd = [
        sys.executable,
        "-m",
        "klanker.turn",
        "--channel",
        channel,
        "--user",
        user,
        "--session",
        session,
        "--message",
        message,
        "--system",
        str(prompt_file),
        "--complete",
        "--provider",
        provider,
        "--deliver",
        "buffered",
    ]
    if loop_supports_detached_session():
        cmd.append("--detached-session")
    target = explicit_routine_target(str(job.get("chat_target") or ""))
    if target:
        cmd.extend(["--chat-target", target])
    ws = workspace or _job_workspace(job)
    if ws is not None:
        from agents_workspace.runtime import (
            isolation_of,
            run as ws_run,
            to_container_argv,
            to_container_env,
        )
        from .nucleus import _provider_key_env
        from .userplane import hardened_workspace_env

        isolation = isolation_of(ws)
        role = "container" if isolation == "container" else "turn"
        key_env = _provider_key_env(provider)
        env = hardened_workspace_env(ws, role=role, provider_key_env=key_env)
        if isolation == "container":
            cmd = to_container_argv(ws, cmd)
            env = to_container_env(ws, env)
        proc = ws_run(ws, cmd, env, capture=True, timeout=timeout)
    else:
        hidden: dict[str, Any] = {"stdin": subprocess.DEVNULL}
        if sys.platform == "win32":
            hidden["creationflags"] = subprocess.CREATE_NO_WINDOW
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
            env=None,
            **hidden,
        )
    return int(proc.returncode), extract_reply(proc.stdout or "")


def deliver_reply(user: str, text: str, channel: str = "", chat_target: str = "") -> None:
    """Send via relay when that channel can, else print the reply locally."""
    target = explicit_routine_target(chat_target)
    ch = resolve_channel(channel)
    if not relay_can_deliver(ch, user, chat_target=target):
        log.info("routine reply kept local (channel=%s user=%s)", ch, user or "-")
        print(text)
        return
    if not target and ch == "telegram":
        target = f"telegram:dm:{int(str(user).strip())}"
    try:
        from agents_relay.chat_dispatch import send_text
        from agents_relay.config import RelayConfig
    except ImportError:
        hidden: dict[str, Any] = {"stdin": subprocess.DEVNULL}
        if sys.platform == "win32":
            hidden["creationflags"] = subprocess.CREATE_NO_WINDOW
        proc = subprocess.run(
            [
                sys.executable,
                "-m",
                "agents_relay",
                "chat",
                "send",
                "--target",
                target,
                "--text",
                text,
            ],
            capture_output=True,
            text=True,
            check=False,
            **hidden,
        )
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "send failed").strip()
            raise RuntimeError(detail)
        return
    send_text(target, text, RelayConfig.from_env())


def _send_to_user(send_to_user: Callable[..., Any], cfg: Any, chat_id: int, text: str) -> None:
    """Pass ``allow_anyone`` when this relay build accepts it."""
    kwargs: dict[str, Any] = {
        "token": cfg.telegram_bot_token,
        "chat_id": chat_id,
        "text": text,
        "allowed": cfg.telegram_allowed_chat_ids,
    }
    try:
        accepted = inspect.signature(send_to_user).parameters
    except (TypeError, ValueError):
        accepted = {}
    if "allow_anyone" in accepted:
        kwargs["allow_anyone"] = cfg.allow_anyone
    send_to_user(**kwargs)


def _record_run(
    job: dict[str, Any],
    minute: str,
    status: str,
    reply: str,
    workspace: "Workspace | None" = None,
) -> str:
    """Persist the reply. A recording failure must not hide the turn result."""
    try:
        from .evidence import record_routine_run

        row = record_routine_run(
            job, minute=minute, status=status, reply=reply, workspace=workspace
        )
    except Exception:
        log.warning("could not record routine run %s (%s)", job.get("name"), status, exc_info=True)
        return ""
    return str(row.get("path") or "")


def _job_workspace(job: dict[str, Any]) -> "Workspace | None":
    """The workspace this routine belongs to: handler object > ref > env."""
    ws = job.get("workspace_obj")
    if ws is not None:
        return ws
    ref = str(job.get("workspace") or "").strip()
    if ref:
        try:
            host = Host.from_env()
            resolved = host.workspace(ref) if host.workspace_exists(ref) else None
        except Exception:
            resolved = None
        if resolved is not None:
            return resolved
    try:
        return Workspace.from_env()
    except ValueError:
        return None


def _legacy_telegram_target(channel: str, user: str) -> str:
    if resolve_channel(channel) != "telegram":
        return ""
    try:
        return f"telegram:dm:{int(str(user).strip())}"
    except (TypeError, ValueError):
        return ""


def _routine_notification_target(channel: str, user: str, target: str) -> str:
    return explicit_routine_target(target) or _legacy_telegram_target(channel, user)


def _delivery_row_succeeded(row: Any) -> bool:
    if not isinstance(row, dict):
        return False
    status = str(row.get("status") or "")
    if status in ("sent", "deduped"):
        try:
            if "count" in row and int(row.get("count") or 0) <= 0:
                return False
        except (TypeError, ValueError):
            pass
        return True
    return any(
        _delivery_row_succeeded(extra)
        for extra in row.get("additional") or []
    )


def _external_delivery_succeeded(record: Any) -> bool:
    if not isinstance(record, dict):
        return False
    deliveries = record.get("deliveries")
    if not isinstance(deliveries, dict):
        return False
    return any(_delivery_row_succeeded(row) for row in deliveries.values())


def _emit_routine_failure(
    job: dict[str, Any],
    reply: str,
    code: int,
    minute: str,
    ws: "Workspace | None",
) -> None:
    from .notifsync import emit_klanker_notification

    name = str(job.get("name") or "")
    emit_klanker_notification(
        type="failure",
        title=f"Routine failed: {job.get('name')}",
        body=(reply or f"exit {code}")[:1000],
        workspace=ws.id if ws else "",
        session=str(job.get("session") or ""),
        source=f"routine:{job.get('name')}",
        ref_id=name,
        dedupe_key=f"routine-fail:{name}:{minute}",
    )


def _schedule_failure_notification(
    schedule: dict[str, Any],
    result: dict[str, Any],
    ws: "Workspace | None" = None,
) -> None:
    """Harness schedule failure hook: one canonical failure notification."""
    if str(schedule.get("kind") or "") == "routine":
        return  # perform_routine already emitted the routine-scoped failure
    from .notifsync import emit_klanker_notification

    name = str(schedule.get("name") or "")
    minute = minute_key(schedule)
    body = str(
        result.get("stderr_tail")
        or result.get("stdout_tail")
        or result.get("reply")
        or f"exit {result.get('exit_code')}"
    )[:1000]
    emit_klanker_notification(
        type="failure",
        title=f"Scheduled job failed: {name}",
        body=body,
        workspace=str(getattr(ws, "id", "") or schedule.get("workspace") or ""),
        session=str(schedule.get("session") or ""),
        source=f"schedule:{name}",
        ref_id=name,
        dedupe_key=f"schedule-fail:{name}:{minute}",
    )


def _register_failure_handler_once(sched: Any) -> None:
    global _FAILURE_HANDLER_READY
    if _FAILURE_HANDLER_READY:
        return
    fn = getattr(sched, "register_failure_handler", None)
    if callable(fn):
        fn(_schedule_failure_notification)
        _FAILURE_HANDLER_READY = True


def perform_routine(
    job: dict[str, Any],
    *,
    force: bool = False,
    turn: TurnFn | None = None,
    deliver: DeliverFn | None = None,
    under_harness: bool = False,
    workspace: "Workspace | None" = None,
) -> dict[str, Any]:
    """Run one routine turn. Drop ``NO_UPDATE``. Otherwise deliver via relay.

    Every finished run, including ``NO_UPDATE`` and failures, is written under
    the routine-runs directory so a later turn can find it outside memory.
    ``under_harness`` is the in-process handler. Harness already records the
    attempt, so clearing the minute stamp on failure does not schedule a retry.
    The verb path (``--scheduled``) still releases the stamp so a failed run
    can be tried again in that minute.

    A paused job returns ``SKIPPED`` before any turn. The harness keeps the
    file and does not treat that as a finished one-shot.
    """
    if job.get("paused"):
        return {
            "status": "SKIPPED",
            "reply": "",
            "name": job.get("name"),
            "exit_code": 0,
            "stdout_tail": "",
            "stderr_tail": "paused",
        }
    path = Path(str(job.get("_file") or job_path(str(job.get("name") or ""))))
    minute = minute_key(job)
    if not claim_minute(path, minute, force=force):
        return {"status": "skipped", "reply": "", "name": job.get("name")}
    ws = workspace or _job_workspace(job)
    if turn is None:
        runner = lambda j: default_turn(j, ws)
    else:
        runner = turn
    sender = deliver or deliver_reply

    def _release() -> None:
        if under_harness:
            return
        release_minute(path, minute)

    try:
        code, reply = runner(job)
    except Exception:
        _release()
        raise
    if code != 0:
        artifact = _record_run(job, minute, "failed", reply, workspace=ws)
        _emit_routine_failure(job, reply, code, minute, ws)
        _release()
        return {"status": "failed", "reply": reply, "name": job.get("name"), "artifact": artifact}
    if is_no_update(reply) or not reply.strip():
        quiet = "no_update" if reply.strip() else "empty"
        artifact = _record_run(job, minute, quiet, reply, workspace=ws)
        _consume_one_shot(job, path)
        return {"status": quiet, "reply": reply, "name": job.get("name"), "artifact": artifact}
    user = str(job.get("user") or "").strip()
    channel = resolve_channel(str(job.get("channel") or ""))
    target = explicit_routine_target(str(job.get("chat_target") or ""))
    try:
        if deliver is None:
            from .notifsync import emit_klanker_notification

            name = str(job.get("name") or "")
            notification_target = _routine_notification_target(channel, user, target)
            record = emit_klanker_notification(
                type="routine",
                title=f"Routine: {job.get('name')}",
                body=reply,
                workspace=ws.id if ws else "",
                session=str(job.get("session") or ""),
                source=f"routine:{job.get('name')}",
                ref_id=name,
                target=notification_target,
            )
            if _external_delivery_succeeded(record):
                status = "delivered"
            else:
                if user:
                    log.info(
                        "routine %s reply kept local (channel=%s user=%s)",
                        job.get("name"),
                        channel,
                        user,
                    )
                print(reply)
                status = "local"
        elif user:
            sender(user, reply)
            status = "delivered"
        else:
            print(reply)
            status = "local"
    except Exception:
        _record_run(job, minute, "undelivered", reply, workspace=ws)
        _release()
        raise
    artifact = _record_run(job, minute, status, reply, workspace=ws)
    _consume_one_shot(job, path)
    return {
        "status": status,
        "reply": reply,
        "name": job.get("name"),
        "artifact": artifact,
    }


def _unlink_quiet(path: Path) -> None:
    if not path.is_file():
        return
    try:
        path.unlink()
    except OSError:
        log.warning("could not remove %s", path)


def _consume_one_shot(job: dict[str, Any], path: Path) -> None:
    if not job.get("one_shot"):
        return
    _unlink_quiet(path)
    _unlink_quiet(_stamp_path(path))
    _unlink_quiet(path.with_suffix(".lock"))


def routine_handler(job: dict[str, Any]) -> dict[str, Any]:
    return perform_routine(job, force=False, under_harness=True)


def _register_once(sched: Any, handler: Callable[[dict[str, Any]], dict[str, Any]]) -> None:
    global _HANDLER_READY
    if _HANDLER_READY:
        return
    for name in ("register_routine_handler", "set_routine_handler", "set_run_routine"):
        fn = getattr(sched, name, None)
        if callable(fn):
            fn(handler)
            _HANDLER_READY = True
            return


def default_tick() -> None:
    """Tick every workspace on this host with an explicit ``Workspace``.

    The process env is never mutated: each workspace reaches the scheduler
    as ``tick(workspace=ws)`` and child turns get ``ws.env()``.
    """
    try:
        from runner import schedule as sched
    except ImportError:
        log.warning("agents-harness not installed; schedule tick skipped")
        return
    handler = routine_handler
    tick = sched.tick
    kwargs: dict[str, Any] = {}
    try:
        params = inspect.signature(tick).parameters
    except (TypeError, ValueError):
        params = {}
    if "run_routine" in params:
        kwargs["run_routine"] = handler
    elif "routine_handler" in params:
        kwargs["routine_handler"] = handler
    else:
        _register_once(sched, handler)

    if "workspace" not in params:
        tick(**kwargs)
        return
    for ws in Workspace.list_all():
        tick(workspace=ws, **kwargs)


def run_due_schedules(tick_fn: Callable[[], None] | None = None) -> bool:
    """Run one tick.

    New harness locks ``tick.lock`` inside ``tick()``. Skip the outer
    ``.tick.lock`` in that case. Older harness still uses the outer lock.
    Return False only when that older lock is already held.
    """
    if harness_owns_tick_lock():
        (tick_fn or default_tick)()
        return True
    with tick_lock() as owned:
        if not owned:
            log.info("schedule tick skipped; %s is held", tick_lock_path())
            return False
        (tick_fn or default_tick)()
        return True


def start_ticker() -> threading.Event | None:
    """Every 60s, start ``tick()`` on its own daemon thread.

    ``tick()`` waits for claimed jobs (up to the job timeout). Running it on
    the scheduler thread would push later cron slots past the grace window.
    Overlapping ticks are safe: the harness claims each job, and older
    harness builds skip when ``.tick.lock`` is held. ``KLANKER_TICK=0`` disables.
    """
    try:
        from runner import schedule as sched

        _register_failure_handler_once(sched)
    except ImportError:
        pass
    if not ticker_enabled():
        log.info("schedule ticker disabled (KLANKER_TICK=0)")
        return None
    stop = threading.Event()

    def _tick_once() -> None:
        try:
            run_due_schedules()
        except Exception:
            log.exception("schedule tick failed")

    def _loop() -> None:
        while not stop.is_set():
            threading.Thread(target=_tick_once, name="klanker-tick-run", daemon=True).start()
            if stop.wait(TICK_INTERVAL_SEC):
                return

    threading.Thread(target=_loop, name="klanker-tick", daemon=True).start()
    return stop


def dispatch(args: argparse.Namespace) -> int:
    cmd = getattr(args, "routine_cmd", None)
    try:
        if cmd in ("add", "say"):
            user = args.user
            if cmd == "say":
                user = default_routine_user(user)
            row = add_routine(
                name=args.name,
                prompt=args.prompt,
                user=user,
                at=args.at or None,
                cron=args.cron or None,
                timezone_name=args.timezone_name,
                timeout_sec=args.timeout_sec,
                channel=getattr(args, "channel", "") or "",
                workspace=getattr(args, "workspace", "") or "",
                chat_target=getattr(args, "chat_target", "") or "",
            )
            print(json.dumps(row, indent=2, ensure_ascii=False))
            return 0
        if cmd == "list":
            print(json.dumps(list_routines(), indent=2, ensure_ascii=False))
            return 0
        if cmd == "pause":
            print(json.dumps(pause_routine(args.name), indent=2, ensure_ascii=False))
            return 0
        if cmd == "resume":
            print(json.dumps(resume_routine(args.name), indent=2, ensure_ascii=False))
            return 0
        if cmd == "remove":
            ok = remove_routine(args.name)
            if not ok:
                print(f"Routine '{args.name}' not found", file=sys.stderr)
                return 1
            print(f"Removed routine '{args.name}'")
            return 0
        if cmd == "run":
            job = load_routine(args.name)
            force = bool(args.force or not args.scheduled)
            result = perform_routine(job, force=force)
            status = result["status"]
            if status in ("skipped", "SKIPPED"):
                print("paused" if job.get("paused") else "skipped")
                return 0
            if status == "no_update":
                print("NO_UPDATE")
                return 0
            if status == "failed":
                print(result.get("reply") or "routine failed", file=sys.stderr)
                return 1
            if status == "delivered":
                print(result.get("reply") or "")
            return 0
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    print("usage: klanker routine add|say|list|pause|resume|remove|run", file=sys.stderr)
    return 2

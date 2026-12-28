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
import hashlib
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


def owner_schedules_dir(create: bool = True) -> Path | None:
    """User-plane schedule root for owner/personal routines."""
    try:
        host = Host.from_env()
        user = host.ensure_owner_user() if create else (
            host.user(host.owner_user_id(create=False))
            if host.owner_user_id(create=False) and host.user_exists(host.owner_user_id(create=False))
            else None
        )
        if user is None:
            return None
        path = Path(user.dir) / "schedules"
        if create:
            path.mkdir(parents=True, exist_ok=True)
        return path
    except Exception:  # noqa: BLE001 - user plane is additive in old hosts
        log.debug("owner schedules dir unavailable", exc_info=True)
        return None


def _routine_scope(job: dict[str, Any]) -> str:
    return "user" if str((job or {}).get("scope") or "").strip().lower() == "user" else "workspace"


def _routine_notification_scope(job: dict[str, Any]) -> str:
    return _routine_scope(job)


def _routine_notification_workspace(job: dict[str, Any], ws: "Workspace | None") -> str:
    """Wire workspace for routine alerts; Home is only the execution room."""
    if _routine_scope(job) == "user":
        return ""
    return str(getattr(ws, "id", "") or "") if ws is not None else ""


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
    scope: str = "workspace",
    mission_id: str = "",
    specialist_id: str = "",
    watch: str = "",
    session: str = "",
    provider: str = "",
    model: str = "",
) -> dict[str, Any]:
    watch = (watch or "").strip()
    if watch:
        from .watch import DEFAULT_CRON, DEFAULT_TASK

        prompt = (prompt or "").strip() or DEFAULT_TASK
        cron = cron or DEFAULT_CRON
        if at or scope != "workspace":
            raise ValueError("a watch looks regularly and belongs to a workspace")
    if not (prompt or "").strip():
        raise ValueError("prompt is required")
    scope = str(scope or "workspace").strip().lower()
    if scope not in ("workspace", "user"):
        raise ValueError("scope must be workspace or user")
    if scope == "user" and (ws is not None or (workspace or "").strip()):
        raise ValueError("personal routines do not take a workspace")
    if scope == "workspace" and not (user or "").strip():
        raise ValueError("user is required")
    if not (at or cron):
        raise ValueError("at or cron is required")
    if at and cron:
        raise ValueError("pass either at or cron")
    slug = slugify(name) if (name or "").strip() else slugify(f"routine_{int(datetime.now(timezone.utc).timestamp())}")
    session = (session or "").strip() or f"routine:{slug}"
    zone = (timezone_name or "").strip() or configured_timezone_name()
    manifest: dict[str, Any] = {
        "name": slug,
        "kind": "routine",
        "prompt": prompt.strip(),
        "user": str(user).strip(),
        "session": session,
        "verb": f"python -m klanker routine run {slug} --scheduled" + (" --scope user" if scope == "user" else ""),
        "cadence": "one_shot" if at else "cron",
        "rests_on": f"Klanker routine {slug}",
        "expected_exit": 0,
        "timeout_sec": int(timeout_sec or default_routine_timeout_sec()),
        "one_shot": bool(at) and not bool(cron),
        "paused": False,
        "channel": resolve_channel(channel),
        "timezone": zone,
        "scope": scope,
    }
    if ws is not None:
        manifest["workspace"] = ws.id
    elif (workspace or "").strip():
        manifest["workspace"] = workspace.strip()
    if (mission_id or "").strip():
        manifest["mission_id"] = str(mission_id).strip()
    if (specialist_id or "").strip():
        manifest["specialist_id"] = str(specialist_id).strip()
    for key, value in (("provider", provider), ("model", model)):
        if (value or "").strip():
            manifest[key] = value.strip()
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
    if scope == "user":
        target = owner_schedules_dir(create=True)
        if target is None:
            raise ValueError("owner user plane is unavailable")
    elif ws is not None:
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
    if watch:
        from .watch import forget, look

        manifest["watch"] = watch
        # Look now: a wrong address fails here, and later changes are
        # compared with this moment.
        home = _ws_or_env(resolved if ws is None and (workspace or "").strip() else ws)
        if "://" not in watch and not execution_owner_allows(home):
            raise ValueError(
                f"schedules of this workspace run on {_execution_owner_label(home)}, which does not see this file; "
                "a web address can be watched")
        forget(slug, home)
        look(slug, watch, home)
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
        rows.append((ws.id or ws.dir.name, path))
    return rows


def list_routines(
    ws: "Workspace | None" = None,
    *,
    scope: str = "all",
) -> list[dict[str, Any]]:
    """Workspace routines plus owner user-plane routines when requested."""
    rows: list[dict[str, Any]] = []
    scope = str(scope or "all").strip().lower()
    if scope not in ("all", "workspace", "user"):
        raise ValueError("scope must be all, workspace, or user")
    dirs = (
        [(ws.id or ws.dir.name, ws.schedules, "workspace")]
        if ws is not None
        else [(label, root, "workspace") for label, root in _routine_dirs()]
    )
    if ws is None and scope in ("all", "user"):
        user_root = owner_schedules_dir(create=False)
        if user_root is not None:
            dirs.append(("", user_root, "user"))
    if scope == "user":
        dirs = [row for row in dirs if row[2] == "user"]
    elif scope == "workspace":
        dirs = [row for row in dirs if row[2] == "workspace"]
    from agents_workspace.fileoverlay import effective_entries

    for label, root, plane in dirs:
        if not root.is_dir():
            continue
        for rel, effective in effective_entries(root).items():
            # Schedule replication is manifest-only: direct *.json files.
            # Nested trees, locks, tick state, and routine-run evidence stay
            # host-local even when they sit in the same schedules directory.
            lowered = rel.lower()
            if "/" in rel or not lowered.endswith(".json") or rel.startswith("."):
                continue
            path = effective.path
            try:
                raw = path.read_bytes()
                data = json.loads(raw.decode("utf-8"))
            except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                continue
            if isinstance(data, dict) and data.get("kind") == "routine":
                data["paused"] = bool(data.get("paused"))
                data["scope"] = plane
                data["workspace"] = "" if plane == "user" else label
                data["_file"] = str(path)
                if effective.origin == "projection":
                    data["_ufile_sha256"] = hashlib.sha256(raw).hexdigest()
                rows.append(data)
    return rows


def job_path(name: str, ws: "Workspace | None" = None, *, scope: str = "workspace") -> Path:
    slug = slugify(name)
    if str(scope or "").strip().lower() == "user":
        root = owner_schedules_dir(create=True)
        if root is None:
            raise FileNotFoundError(name)
        return root / f"{slug}.json"
    if ws is not None:
        return ws.schedules / f"{slug}.json"
    for _label, root in _routine_dirs():
        candidate = root / f"{slug}.json"
        if candidate.is_file():
            return candidate
    return schedules_dir() / f"{slug}.json"


def job_read_path(name: str, ws: "Workspace | None" = None, *, scope: str = "workspace") -> Path | None:
    """Read path for one manifest through the source+sync union.

    ``job_path`` remains the canonical write path. Reads may resolve to the
    generated projection copy; mutations that use ``load_routine`` still write
    back through ``job_path`` and thereby adopt the content as a local source
    write instead of editing generated state in place.
    """
    slug = slugify(name)
    rel = f"{slug}.json"
    from agents_workspace.fileoverlay import effective_file, read_projection_manifest

    if str(scope or "").strip().lower() == "user":
        root = owner_schedules_dir(create=False)
        if root is None:
            return None
        effective = effective_file(root, rel)
        if effective is not None:
            return effective
        if rel in read_projection_manifest(root):
            return None
        return root / rel

    def _read_in(root: Path) -> Path | None:
        effective = effective_file(root, rel)
        if effective is not None:
            return effective
        if rel in read_projection_manifest(root):
            return None
        return root / rel

    if ws is not None:
        return _read_in(ws.schedules)
    blocked: set[str] = set()
    for _label, root in _routine_dirs():
        effective = effective_file(root, rel)
        if effective is not None:
            return effective
        if rel in read_projection_manifest(root):
            blocked.add(str(root.resolve()))
    fallback_root = schedules_dir()
    try:
        fallback_key = str(fallback_root.resolve())
    except OSError:
        fallback_key = str(fallback_root)
    if fallback_key in blocked:
        return None
    return fallback_root / rel


def load_routine(name: str, ws: "Workspace | None" = None, *, scope: str = "workspace") -> dict[str, Any]:
    path = job_read_path(name, ws, scope=scope)
    if path is None or not path.is_file():
        raise FileNotFoundError(name)
    raw = path.read_bytes()
    data = json.loads(raw.decode("utf-8"))
    if not isinstance(data, dict) or data.get("kind") != "routine":
        raise ValueError(f"{name} is not a routine")
    data["_file"] = str(path)
    if path.parent.name == "projection":
        data["_ufile_sha256"] = hashlib.sha256(raw).hexdigest()
    return data


def _write_job(path: Path, data: dict[str, Any]) -> None:
    body = {
        key: value
        for key, value in data.items()
        if key not in ("_file", "_ufile_sha256")
    }
    path.write_text(json.dumps(body, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def set_paused(
    name: str, paused: bool, ws: "Workspace | None" = None, *, scope: str = "workspace"
) -> dict[str, Any]:
    """Keep the job file. ``paused`` stops the ticker from running a turn."""
    path = job_path(name, ws, scope=scope)
    job = load_routine(name, ws, scope=scope)
    job["paused"] = bool(paused)
    _write_job(path, job)
    job["_file"] = str(path)
    return job


def pause_routine(name: str, ws: "Workspace | None" = None, *, scope: str = "workspace") -> dict[str, Any]:
    return set_paused(name, True, ws, scope=scope)


def resume_routine(name: str, ws: "Workspace | None" = None, *, scope: str = "workspace") -> dict[str, Any]:
    return set_paused(name, False, ws, scope=scope)


def remove_routine(name: str, ws: "Workspace | None" = None, *, scope: str = "workspace") -> bool:
    user_plane = str(scope or "").strip().lower() == "user"
    path = job_path(name, ws, scope=scope)
    root = owner_schedules_dir(create=False) if user_plane else (Path(ws.schedules) if ws is not None else schedules_dir())
    if root is None:
        return False
    rel = f"{slugify(name)}.json"
    from agents_workspace.fileoverlay import effective_file_entry

    effective = effective_file_entry(root, rel)
    if effective is not None and effective.origin == "projection":
        raise PermissionError(
            "routine is a newer replicated projection; delete the source on its owning host"
        )
    if effective is None or not path.is_file():
        return False
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("kind") != "routine":
        raise ValueError(f"{name} is not a routine")
    path.unlink()
    _unlink_quiet(_stamp_path(path))
    _unlink_quiet(path.with_suffix(".lock"))
    if data.get("watch"):
        from .watch import forget

        forget(str(data.get("name") or name), _ws_or_env(ws))
    return True


def _turn_model(
    job: dict[str, Any], ws: "Workspace | None", session: str, specialist: str
) -> tuple[str, str]:
    """The model of the chat that asked, else the one a new chat would get."""
    provider, model = str(job.get("provider") or ""), str(job.get("model") or "")
    if provider:
        return provider, model
    try:
        from agents_relay.config import RelayConfig
        from agents_relay.turn import TurnParams, _resolve_provider_and_model

        # In a shared workspace the last choice of one person counts for nobody else.
        own = ws is not None and not ws.is_shared()
        params = TurnParams(
            user=str(job.get("user") or ""), session=session, model=model, persona=specialist,
            workspace=str(ws.id) if ws is not None else "",
            user_id=str(ws.host.ensure_owner_user().id) if own else "")
        return _resolve_provider_and_model(params, RelayConfig.from_env())
    except Exception:  # noqa: BLE001 - an older relay: the default of this computer
        log.debug("no chosen model for %s", job.get("name"), exc_info=True)
        return os.environ.get("LOOP_PROVIDER", "") or "openai.default", model


def _turn_outcome(code: int, reply: str, stderr: str | None) -> tuple[int, str]:
    if code and not reply.strip():
        # Without this a failed run says nothing but "exit 1".
        from agents_workspace.redact import redact_secrets

        lines = (stderr or "").strip().splitlines()
        reply = redact_secrets(lines[-1].strip()).text[:300] if lines else ""
    return int(code), reply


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
    ws = workspace or _job_workspace(job)
    specialist_id = str(job.get("specialist_id") or job.get("specialist") or "").strip()
    target = explicit_routine_target(str(job.get("chat_target") or ""))
    provider, model = _turn_model(job, ws, session, specialist_id)
    timeout = turn_timeout_sec(job)
    if provider.startswith("acp."):
        # runner.loop cannot drive an external agent, the relay can.
        from agents_relay.turn import run_loop_turn

        done = run_loop_turn(
            channel=channel, user=user, message=message, session=session,
            provider=provider, model=model, persona=specialist_id,
            workspace=str(getattr(ws, "id", "") or ""), chat_target=target,
            timeout_sec=timeout)
        return _turn_outcome(done.returncode, done.reply, done.stderr)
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
    if model:
        cmd.extend(["--model", model])
    if loop_supports_detached_session():
        cmd.append("--detached-session")
    if specialist_id:
        cmd.extend(["--persona", specialist_id])
    if target:
        cmd.extend(["--chat-target", target])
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
        # Workspace cron execution is ambient/planeless. Personal routines
        # are the one explicit exception: they run as the locally initialized
        # owner plane inside the proven non-shared home execution room.
        actor = None
        if _routine_scope(job) == "user":
            try:
                actor = ws.host.ensure_owner_user().id
            except Exception:  # noqa: BLE001 - unproven actor stays planeless
                actor = None
        env = hardened_workspace_env(ws, role=role, provider_key_env=key_env, actor=actor)
        env["KLANKER_RUN_MODE"] = "background"
        if specialist_id:
            env["KLANKER_SPECIALIST_ID"] = specialist_id
        if isolation == "container":
            cmd = to_container_argv(ws, cmd)
            env = to_container_env(ws, env)
        proc = ws_run(ws, cmd, env, capture=True, timeout=timeout)
    else:
        hidden: dict[str, Any] = {"stdin": subprocess.DEVNULL}
        if sys.platform == "win32":
            hidden["creationflags"] = subprocess.CREATE_NO_WINDOW
        env = dict(os.environ)
        env["KLANKER_RUN_MODE"] = "background"
        if specialist_id:
            env["KLANKER_SPECIALIST_ID"] = specialist_id
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
            env=env,
            **hidden,
        )
    return _turn_outcome(proc.returncode, extract_reply(proc.stdout or ""), getattr(proc, "stderr", ""))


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


_SCHED_RUN_SUMMARY_MAX = 2000


def _safe_minute(minute: str) -> str:
    return re.sub(r"[^a-zA-Z0-9_\-\.]", "_", str(minute or ""))


def record_user_schedule_run_datom(
    *,
    name: str,
    minute: str,
    status: str,
    reply_summary: str = "",
    fired_at: str = "",
    fired_by: str = "",
    one_shot: bool = False,
) -> str:
    """Persist a personal-routine outcome in the owner user-plane store."""
    try:
        host = Host.from_env()
        user = host.ensure_owner_user()
    except Exception:  # noqa: BLE001
        return ""
    slug = slugify(str(name or ""))
    if not slug:
        return ""
    entity = f"sched_run:{slug}:{_safe_minute(minute)}"
    summary = str(reply_summary or "")[:_SCHED_RUN_SUMMARY_MAX]
    if not fired_at:
        fired_at = datetime.now(timezone.utc).isoformat()
    conn = None
    try:
        from agents_store.db import connect
        from agents_store.ingest import ingest

        from .msgsync import _fresh_ord, actor, local_node_id, next_seq
        from .store_domains import ensure_domains

        conn = connect(user.store_db)
        ensure_domains(conn)
        node = local_node_id()
        origin = actor("proj", node, f"sched_run:{slug}")
        datoms = [
            (entity, "sched_run:name", str(name or ""), True),
            (entity, "sched_run:status", str(status or ""), True),
            (entity, "sched_run:minute", str(minute or ""), True),
            (entity, "sched_run:fired_at", str(fired_at), True),
            (entity, "sched_run:fired_by", str(fired_by or node), True),
            (entity, "sched_run:one_shot", "true" if one_shot else "false", True),
        ]
        if summary:
            datoms.append((entity, "sched_run:reply_summary", summary, True))
        res = ingest(conn, origin, next_seq(conn, origin), _fresh_ord(conn, node), datoms)
        if res.refused:
            return ""
    except Exception:  # noqa: BLE001 - recording is best-effort by contract
        log.debug("could not record user sched_run datom for %s", entity, exc_info=True)
        return ""
    finally:
        if conn is not None:
            conn.close()
    try:
        from .usersync import _get_runtime

        rt = _get_runtime()
        if rt is not None:
            rt.notify()
    except Exception:  # noqa: BLE001
        log.debug("user sched_run sync wake failed", exc_info=True)
    return entity


def record_schedule_run_datom(
    ws: "Workspace | None",
    *,
    name: str,
    minute: str,
    status: str,
    reply_summary: str = "",
    one_shot: bool = True,
    fired_at: str = "",
    fired_by: str = "",
) -> str:
    """Replicated schedule-run result record (klanker#317).

    The firing host writes one ``sched_run:<slug>:<minute>`` entity into
    the workspace store so EVERY synced peer displays run history from
    its own replica — hub-fires-display-everywhere. Best-effort: a write
    failure must never hide or re-fire the turn result. Returns the
    entity id ("" when ws is None or the write failed)."""
    if ws is None:
        return ""
    slug = slugify(str(name or ""))
    if not slug:
        return ""
    entity = f"sched_run:{slug}:{_safe_minute(minute)}"
    summary = str(reply_summary or "")[:_SCHED_RUN_SUMMARY_MAX]
    if not fired_at:
        fired_at = datetime.now(timezone.utc).isoformat()
    try:
        plane_dir = Path(getattr(ws, "dir", Path(ws.schedules).parent))
        store_db = Path(getattr(ws, "store_db", plane_dir / "store.db"))
    except (AttributeError, TypeError):
        return ""
    conn = None
    try:
        from agents_store.db import connect
        from agents_store.ingest import ingest

        from .msgsync import _fresh_ord, actor, local_node_id, next_seq
        from .store_domains import ensure_domains

        conn = connect(store_db)
        ensure_domains(conn)
        node = local_node_id()
        origin = actor("proj", node, f"sched_run:{slug}")
        datoms = [
            (entity, "sched_run:name", str(name or ""), True),
            (entity, "sched_run:status", str(status or ""), True),
            (entity, "sched_run:minute", str(minute or ""), True),
            (entity, "sched_run:fired_at", str(fired_at), True),
            (entity, "sched_run:fired_by", str(fired_by or node), True),
            (entity, "sched_run:one_shot",
             "true" if one_shot else "false", True),
        ]
        if summary:
            datoms.append((entity, "sched_run:reply_summary", summary, True))
        res = ingest(conn, origin, next_seq(conn, origin),
                     _fresh_ord(conn, node), datoms)
        if res.refused:
            log.warning("sched_run datom refused for %s", entity)
            return ""
    except Exception:  # noqa: BLE001 - recording is best-effort by contract
        log.debug("could not record sched_run datom for %s", entity, exc_info=True)
        return ""
    finally:
        if conn is not None:
            conn.close()
    try:
        from .wssync import _emit_local_event, _get_runtime

        _emit_local_event(
            "schedule.fired",
            {"name": str(name or ""), "minute": str(minute or ""),
             "status": str(status or ""), "entity": entity},
            workspace=str(getattr(ws, "id", "") or ""))
        rt = _get_runtime()
        if rt is not None:
            rt.notify()
    except Exception:  # noqa: BLE001 - the next sync tick still drains
        log.debug("sched_run sync wake failed", exc_info=True)
    return entity


def list_schedule_runs(
    ws_or_conn,
    *,
    name: str = "",
    limit: int = 50,
) -> list[dict[str, Any]]:
    """Replicated schedule-run results straight from the store replica.

    Any host (owner or peer) displays the same outcome rows because the
    datoms converge over sync — newest ``fired_at`` first."""
    conn = None
    close = False
    try:
        if hasattr(ws_or_conn, "execute"):
            conn = ws_or_conn
        else:
            ws = ws_or_conn
            if ws is None:
                return []
            plane_dir = Path(getattr(ws, "dir", Path(ws.schedules).parent))
            store_db = Path(getattr(ws, "store_db", plane_dir / "store.db"))
            if not store_db.is_file():
                return []
            from agents_store.db import connect

            conn = connect(store_db)
            close = True
        rows = conn.execute(
            "SELECT e, a, v FROM v_current WHERE e LIKE 'sched_run:%'"
        ).fetchall()
    except Exception:  # noqa: BLE001 - read-side degradation is an empty list
        log.debug("list_schedule_runs read failed", exc_info=True)
        return []
    finally:
        if close and conn is not None:
            conn.close()
    runs: dict[str, dict[str, Any]] = {}
    for entity, attr, value in rows:
        if not str(attr).startswith("sched_run:"):
            continue
        rec = runs.setdefault(str(entity), {"entity": str(entity)})
        key = str(attr)[len("sched_run:"):]
        rec[key] = value
    out = []
    for rec in runs.values():
        if name and str(rec.get("name") or "") != str(name):
            continue
        out.append(rec)

    def _sort_key(rec: dict[str, Any]) -> tuple[float, str]:
        raw = str(rec.get("fired_at") or "")
        try:
            parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            ts = parsed.timestamp()
        except (TypeError, ValueError):
            ts = 0.0
        return ts, str(rec.get("minute") or "")

    out.sort(key=_sort_key, reverse=True)
    return out[: max(1, int(limit))]


def _record_run(
    job: dict[str, Any],
    minute: str,
    status: str,
    reply: str,
    workspace: "Workspace | None" = None,
    memory_context: dict[str, Any] | None = None,
) -> str:
    """Persist the reply. A recording failure must not hide the turn result."""
    try:
        from .evidence import record_routine_run

        row = record_routine_run(
            job, minute=minute, status=status, reply=reply, workspace=workspace,
            memory_context=memory_context,
        )
    except Exception:
        log.warning("could not record routine run %s (%s)", job.get("name"), status, exc_info=True)
        return ""
    # Replicated display record: peers render outcomes from their own replica
    # even though the turn only ever ran on the execution owner. One-shots
    # established this lane (klanker#317); recurring personal/workspace jobs
    # use the same minute-keyed entities for run history.
    try:
        if _routine_scope(job) == "user":
            record_user_schedule_run_datom(
                name=str(job.get("name") or ""),
                minute=minute, status=status, reply_summary=reply,
                one_shot=bool(job.get("one_shot")))
        else:
            record_schedule_run_datom(
                workspace or _job_workspace(job),
                name=str(job.get("name") or ""),
                minute=minute, status=status, reply_summary=reply,
                one_shot=bool(job.get("one_shot")))
    except Exception:  # noqa: BLE001 - never mask the turn result
        log.debug("sched_run datom write failed", exc_info=True)
    return str(row.get("path") or "")


def _user_routine_execution_workspace() -> "Workspace | None":
    """Safe execution room for a personal routine.

    The home workspace is the explicit personal execution room. A shared or
    unproven home is never good enough: planeless fallback would either leak
    host env or put private output where guests can read it.
    """
    try:
        host = Host.from_env()
        home_id = str(host.home_workspace_id() or "")
        if not home_id or not host.workspace_exists(home_id):
            return None
        ws = host.workspace(home_id)
        return None if ws.is_shared() else ws
    except Exception:  # noqa: BLE001 - unproven means no execution authority
        return None


def user_execution_owner_allows(user=None) -> bool:
    """Whether this host runs the personal schedules.

    They run in the home workspace, so the device that runs the schedules of
    that workspace runs them too. Without such a device the lexicographically
    first sync host executes. Local planes keep single-host behavior; a synced
    plane with no proven membership stays closed rather than duplicating. No
    failover is inferred: an offline host is preferable to duplicated jobs.
    """
    try:
        host = Host.from_env()
        if user is None:
            user = host.ensure_owner_user()
        if str(getattr(user, "sync_policy", "local") or "local") == "synced":
            home = _user_routine_execution_workspace()
            if home is not None and _execution_owner_label(home):
                return execution_owner_allows(home)
        hosts = sorted(str(x).strip() for x in (getattr(user, "sync_hosts", ()) or ()) if str(x).strip())
        if not hosts:
            # A merely declared synced fleet with no proven membership is not
            # single-host evidence; executing there can duplicate everywhere.
            return str(getattr(user, "sync_policy", "local") or "local") != "synced"
        ids = _own_channel_device_ids(host)
        try:
            hid = str(host.host_id() or "")
            if hid:
                ids.add(hid)
        except Exception:  # noqa: BLE001
            pass
        return hosts[0] in ids
    except Exception:  # noqa: BLE001 - fail closed against duplicate execution
        return False


class _UserScheduleWorkspace:
    """Harness duck-type whose only truthful root is the user schedules dir."""

    def __init__(self, user):
        self.user = user
        self.host = user.host
        self.dir = Path(user.dir)
        self.schedules = Path(user.dir) / "schedules"
        self.config = Path(user.dir) / "config.json"
        self.store_db = Path(user.store_db)
        self.id = ""
        self.label = "personal"

    def is_shared(self) -> bool:
        return False


def _user_schedule_owner() -> "_UserScheduleWorkspace | None":
    try:
        return _UserScheduleWorkspace(Host.from_env().ensure_owner_user())
    except Exception:  # noqa: BLE001 - no truthful schedule owner
        return None


def _job_workspace(job: dict[str, Any]) -> "Workspace | None":
    """The workspace this routine belongs to: handler object > ref > env."""
    if _routine_scope(job) == "user":
        return _user_routine_execution_workspace()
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
        workspace=_routine_notification_workspace(job, ws),
        session=str(job.get("session") or ""),
        source=f"routine:{job.get('name')}",
        ref_id=name,
        dedupe_key=f"routine-fail:{name}:{minute}",
        scope=_routine_notification_scope(job),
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
        scope=_routine_notification_scope(schedule),
    )


def _register_failure_handler_once(sched: Any) -> None:
    global _FAILURE_HANDLER_READY
    if _FAILURE_HANDLER_READY:
        return
    fn = getattr(sched, "register_failure_handler", None)
    if callable(fn):
        fn(_schedule_failure_notification)
        _FAILURE_HANDLER_READY = True


def _own_channel_device_ids(host: Any) -> set[str]:
    """Channel device ids owned by this host across paired hubs."""
    try:
        hubs_path = Path(host.clients) / "hubs.json"
        rows = (json.loads(hubs_path.read_text(encoding="utf-8")) or {}).get("hubs") or {}
    except (OSError, json.JSONDecodeError, AttributeError):
        return set()
    return {str(row.get("device_id") or "") for row in rows.values() if row.get("device_id")}


def _execution_owner_label(ws: "Workspace | None") -> str:
    """Effective execution-owner representation: explicit execution.owner,
    falling back to default_host (klanker#317)."""
    if ws is None:
        return ""
    owner = str((getattr(ws, "execution", None) or {}).get("owner") or "").strip()
    if not owner:
        owner = str(getattr(ws, "default_host", "") or "").strip()
    return owner


def execution_owner_allows(ws: "Workspace | None") -> bool:
    """True when this host is the workspace execution owner.

    Ownerless legacy/local workspaces keep their pre-sync behavior. Once an
    owner is stamped, automatic and manual execution on every other host is
    refuse-closed; either the durable host id or one of this host's paired
    channel device ids may be the owner representation.
    """
    if ws is None:
        return True
    owner = str((getattr(ws, "execution", None) or {}).get("owner") or "").strip()
    if not owner:
        # Fallback pinning (klanker#317): an explicit execution.owner wins,
        # but a workspace that only ever stamped default_host still means
        # THAT host — otherwise every peer would evaluate ownerless and a
        # replicated one-shot could fire nowhere or everywhere.
        owner = str(getattr(ws, "default_host", "") or "").strip()
    if not owner:
        # Ownerless local workspaces retain the pre-sync single-host behavior.
        # A replicated-capable workspace without an owner has no execution
        # authority at all; running the same manifest on every peer would be
        # the silent multi-execution hazard this boundary exists to prevent.
        # A workspace that is on this host alone has nobody to collide with.
        policy = str(getattr(ws, "sync_policy", "local") or "local").strip().lower()
        members = {str(x).strip() for x in (getattr(ws, "sync_hosts", None) or ())} - {""}
        return policy == "local" or (bool(members) and members <= _own_ids(ws))
    return owner in _own_ids(ws)


def _own_ids(ws: "Workspace") -> set[str]:
    """Every id of this host; empty when its identity cannot be proven."""
    host = getattr(ws, "host", None)
    if host is None:
        try:
            from agents_workspace import Host

            host = Host.from_env()
        except Exception:  # noqa: BLE001
            return set()
    ids = _own_channel_device_ids(host)
    try:
        ids.add(str(host.host_id() or ""))
    except Exception:  # noqa: BLE001
        pass
    return ids - {""}


def _assert_execution_owner(ws: "Workspace | None") -> None:
    if not execution_owner_allows(ws):
        owner = _execution_owner_label(ws)
        raise PermissionError(
            f"routine execution is bound to workspace owner {owner!r}; "
            "this host is a failover/copy host"
        )


def _routine_actor(job: dict[str, Any]) -> dict[str, Any]:
    row = job.get("actor")
    if isinstance(row, dict):
        return dict(row)
    out: dict[str, Any] = {}
    for key in ("member_id", "uid"):
        if job.get(key):
            out[key] = str(job.get(key) or "")
    return out


def _routine_memory_context(ws: "Workspace | None", job: dict[str, Any]) -> dict[str, Any]:
    try:
        from .actorplane import build_memory_context

        return build_memory_context(ws, _routine_actor(job) or None, source="local")
    except Exception:  # noqa: BLE001 - routine execution is ambient unless proven
        return {"uid": None, "plane_dir": None, "source": "none", "declared_planeless": False}


def _routine_actor_offline(ws: "Workspace | None", job: dict[str, Any]) -> str:
    """Uid when an explicitly actor-bound routine cannot execute on this host."""
    if ws is None:
        return ""
    actor = _routine_actor(job)
    if not actor:
        return ""
    try:
        shared = bool(ws.is_shared())
    except Exception:  # noqa: BLE001 - privacy-sensitive failure is shared
        shared = True
    if not shared:
        return ""
    try:
        from .actorplane import resolve_actor_plane_uid

        uid = resolve_actor_plane_uid(ws, actor)
    except Exception:  # noqa: BLE001
        uid = ""
    if not uid:
        return ""
    try:
        return "" if ws.host.user_exists(uid) else uid
    except Exception:  # noqa: BLE001 - unproven locality is offline
        return uid


def _routine_specialist_id(job: dict[str, Any]) -> str:
    return str(job.get("specialist_id") or job.get("specialist") or "").strip()


def _routine_job_ids(job: dict[str, Any], minute: str) -> tuple[str, str]:
    slug = slugify(str(job.get("name") or "routine"))
    trigger_id = f"routine:{slug}"
    return f"routine-{slug}-{_safe_minute(minute)}", trigger_id


def _routine_mission_link(ws: "Workspace | None", job: dict[str, Any], job_run_id: str) -> str:
    """Attach one concrete routine-fire job to its mission and return the id."""
    if ws is None:
        return ""
    conn = None
    try:
        from agents_store import mission_store
        from agents_store.db import connect

        from . import mission_router
        from .store_domains import ensure_domains

        store_db = getattr(ws, "store_db", "")
        if not store_db:
            ws_dir = getattr(ws, "dir", "")
            if not ws_dir:
                return ""
            store_db = Path(ws_dir) / "store.db"
        conn = connect(Path(store_db), check_same_thread=False)
        ensure_domains(conn)
        explicit = str(job.get("mission_id") or "").strip()
        if explicit:
            mission = mission_store.get_mission(conn, explicit)
            if mission is None:
                raise ValueError(f"mission not found: {explicit}")
            mission_router.attach_ref(conn, explicit, job_run_id, kind="task", actor="routine")
            mission_id = explicit
        else:
            routed = mission_router.route_event(
                conn, ws, text=str(job.get("prompt") or job.get("name") or "routine"),
                task_ref=job_run_id, record=False, actor="routine")
            mission_id = str(routed.get("mission_id") or "")
        specialist_id = _routine_specialist_id(job)
        if mission_id and specialist_id:
            mission_store.add_participant(conn, mission_id, specialist_id, actor="routine")
        return mission_id
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass


def _routine_open_job(
    ws: "Workspace | None",
    job: dict[str, Any],
    minute: str,
) -> tuple[str, str, str]:
    """Register one concrete visible job for this trigger fire."""
    if ws is None:
        return "", "", ""
    job_run_id, trigger_id = _routine_job_ids(job, minute)
    mission_id = _routine_mission_link(ws, job, job_run_id)
    try:
        from .jobs import current_pid, job_title, register_job

        specialist_id = _routine_specialist_id(job)
        register_job(
            ws, job_run_id, mission_id=mission_id, specialist_id=specialist_id,
            title=job_title(str(job.get("prompt") or job.get("name") or "routine"),
                            fallback=f"routine {job.get('name') or job_run_id}"),
            trigger_id=trigger_id, persona=specialist_id,
            session_id=str(job.get("session") or job_run_id),
            mode="background", status="running", pid=current_pid())
    except Exception as exc:  # noqa: BLE001 - mission link exists; visibility failure is logged inside jobs.py
        log.warning("routine job registration failed for %s: %s", job_run_id, exc)
    return job_run_id, mission_id, trigger_id


def _routine_close_job(
    ws: "Workspace | None",
    *,
    job_run_id: str,
    mission_id: str,
    trigger_id: str,
    minute: str,
    status: str,
    summary: str,
    error: str = "",
    exit_code: int | None = 0,
) -> None:
    """Terminal job projection plus best-effort mission distillation."""
    if not job_run_id or ws is None:
        return
    terminal = "done" if status == "done" else "failed"
    try:
        from .jobs import finish_job

        finish_job(
            ws, job_run_id, status=terminal, step_summary=summary[:200],
            error=error, exit_code=exit_code,
            turn_entry={
                "trigger_id": trigger_id, "minute": minute,
                "status": terminal, "summary": summary[:200],
            })
    except Exception:  # noqa: BLE001 - visibility never masks the routine result
        pass
    if not mission_id:
        return
    conn = None
    try:
        from agents_store.db import connect

        from . import mission_distiller
        from .store_domains import ensure_domains

        conn = connect(Path(getattr(ws, "store_db", None) or Path(getattr(ws, "dir", ".")) / "store.db"), check_same_thread=False)
        ensure_domains(conn)
        mission_distiller.distill_task_transition(
            conn, ws, mission_id=mission_id, task_id=job_run_id,
            status=terminal, summary=summary[:200], actor="routine",
            auto_close=False)
    except Exception:  # noqa: BLE001 - distillation never masks the routine result
        log.debug("routine mission distillation failed for %s", job_run_id, exc_info=True)
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass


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
    if _routine_scope(job) == "user":
        job = dict(job)
        try:
            job.setdefault("uid", Host.from_env().ensure_owner_user().id)
        except Exception:  # noqa: BLE001 - explicit uid is best-effort metadata
            pass
    read_path = Path(str(job.get("_file") or job_path(str(job.get("name") or ""), scope=_routine_scope(job))))
    ws = _user_routine_execution_workspace() if _routine_scope(job) == "user" else (workspace or _job_workspace(job))
    schedule_owner = _user_schedule_owner() if _routine_scope(job) == "user" else ws
    if _routine_scope(job) == "user" and not user_execution_owner_allows():
        return {
            "status": "skipped",
            "reason": "not_execution_owner",
            "reply": "",
            "name": job.get("name"),
            "artifact": "",
        }
    if _routine_scope(job) == "user" and ws is None:
        minute = minute_key(job)
        artifact = _record_run(job, minute, "skipped", "no_safe_home_workspace", workspace=None)
        try:
            from .notifsync import emit_klanker_notification

            name = str(job.get("name") or "")
            emit_klanker_notification(
                type="failure",
                severity="error",
                title=f"Personal routine skipped: {name}",
                body="No proven non-shared Home workspace exists on the elected execution host; planeless/shared fallback refused.",
                session=str(job.get("session") or ""),
                source=f"routine:{name}",
                ref_id=name,
                dedupe_key=f"routine-no-safe-home:{name}:{minute}",
                scope="user",
            )
        except Exception:  # noqa: BLE001 - the skipped run row remains truthful
            log.debug("no-safe-home notification failed", exc_info=True)
        return {
            "status": "skipped",
            "reason": "no_safe_home_workspace",
            "reply": "",
            "name": job.get("name"),
            "artifact": artifact,
        }
    path = read_path
    execution_root_ws = schedule_owner if _routine_scope(job) == "user" else ws
    if execution_root_ws is not None:
        try:
            # ``_file`` is a read path and may point into generated
            # ``schedules/projection``. Claims, locks, minute stamps, and
            # one-shot consumption are execution writes and therefore always
            # use the canonical source path *for the same manifest filename*.
            # A missing canonical remote-copy is not ordinary delete authority;
            # successful owner-bound one-shot execution instead uses a
            # hash-pinned ufile-exec tombstone, and the generated copy is never
            # unlinked by hand. Malformed/foreign shapes keep legacy behavior.
            schedules_root = Path(execution_root_ws.schedules)
            try:
                generated_rel = read_path.relative_to(
                    schedules_root / "projection")
            except ValueError:
                generated_rel = None
            if generated_rel is not None and len(generated_rel.parts) == 1:
                path = schedules_root / generated_rel.name
            else:
                try:
                    source_rel = read_path.relative_to(schedules_root)
                except ValueError:
                    source_rel = None
                if source_rel is not None and len(source_rel.parts) == 1:
                    path = read_path
                elif _routine_scope(job) == "user":
                    path = job_path(str(job.get("name") or ""), scope="user")
                else:
                    path = job_path(str(job.get("name") or ""), ws)
        except Exception:  # noqa: BLE001 - malformed names keep legacy read-path behavior
            path = read_path
    if _routine_scope(job) != "user":
        _assert_execution_owner(ws)
    _pin_projected_input_hash(job, read_path, schedule_owner)
    minute = minute_key(job)
    offline_uid = _routine_actor_offline(ws, job)
    memory_context = _routine_memory_context(ws, job)
    if offline_uid:
        artifact = _record_run(
            job, minute, "skipped", "actor_offline", workspace=ws,
            memory_context=memory_context)
        try:
            from .notifsync import emit_klanker_notification

            name = str(job.get("name") or "")
            emit_klanker_notification(
                type="failure",
                severity="error",
                title=f"Routine skipped: {job.get('name')}",
                body=f"Actor plane {offline_uid} is not execution-local on this host; planeless fallback refused.",
                workspace=_routine_notification_workspace(job, ws),
                session=str(job.get("session") or ""),
                source=f"routine:{job.get('name')}",
                ref_id=name,
                dedupe_key=f"routine-actor-offline:{name}:{minute}",
                scope=_routine_notification_scope(job),
            )
        except Exception:  # noqa: BLE001 - notification is best-effort
            pass
        return {
            "status": "skipped",
            "reason": "actor_offline",
            "reply": "",
            "name": job.get("name"),
            "artifact": artifact,
            "memory_context": memory_context,
        }
    if not claim_minute(path, minute, force=force):
        return {"status": "skipped", "reply": "", "name": job.get("name")}
    watched, seen = str(job.get("watch") or "").strip(), ""
    if watched:
        from . import watch

        home, name = _ws_or_env(ws), str(job.get("name") or "")
        still = {"status": "SUCCESS", "reply": "", "name": name, "reason": "unchanged"}
        try:
            change, seen = watch.look(name, watched, home)
        except watch.WatchError as exc:
            log.info("watch %s: %s", name, exc)
            if watch.unreadable_too_long(name, home):
                _emit_routine_failure(job, f"{watched} could not be read for a day: {exc}", 1, minute, ws)
            return {**still, "reason": str(exc)}
        if not change:
            return still
        job = {**job, "prompt": watch.prompt_for(watched, str(job.get("prompt") or ""), change)}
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
        job_run_id, job_mission_id, job_trigger_id = _routine_open_job(ws, job, minute)
    except Exception:
        _release()
        raise
    job_context = {
        "job_id": job_run_id,
        "mission_id": job_mission_id,
        "trigger_id": job_trigger_id,
    }

    def _close_visible_job(status: str, summary: str, *, error: str = "",
                           exit_code: int | None = 0) -> None:
        _routine_close_job(
            ws, job_run_id=job_run_id, mission_id=job_mission_id,
            trigger_id=job_trigger_id, minute=minute, status=status,
            summary=summary, error=error, exit_code=exit_code)

    try:
        code, reply = runner(job)
    except Exception as exc:
        _close_visible_job("failed", f"routine {job.get('name')} raised", error=str(exc)[:300], exit_code=1)
        if under_harness:
            # Harness terminal semantics remove a failed one-shot rather than
            # retrying it. The replicated form of that removal is the same
            # exact-version control tombstone used after a successful run.
            _consume_one_shot(job, path, read_path=read_path, workspace=schedule_owner)
        _release()
        raise
    if code != 0:
        artifact = _record_run(job, minute, "failed", reply, workspace=ws, memory_context=memory_context)
        _emit_routine_failure(job, reply, code, minute, ws)
        _close_visible_job("failed", reply or f"exit {code}", error=f"exit {code}", exit_code=code)
        if under_harness:
            _consume_one_shot(job, path, read_path=read_path, workspace=schedule_owner)
        _release()
        return {"status": "failed", "reply": reply, "name": job.get("name"), "artifact": artifact, "memory_context": memory_context, **job_context}
    if watched:
        # Only now: a failed run sees the same change again next time.
        watch.remember(str(job.get("name") or ""), seen, _ws_or_env(ws))
    if is_no_update(reply) or not reply.strip():
        quiet = "no_update" if reply.strip() else "empty"
        artifact = _record_run(job, minute, quiet, reply, workspace=ws, memory_context=memory_context)
        _close_visible_job("done", reply or quiet, exit_code=0)
        _consume_one_shot(job, path, read_path=read_path, workspace=schedule_owner)
        return {"status": quiet, "reply": reply, "name": job.get("name"), "artifact": artifact, "memory_context": memory_context, **job_context}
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
                workspace=_routine_notification_workspace(job, ws),
                session=str(job.get("session") or ""),
                source=f"routine:{job.get('name')}",
                ref_id=name,
                target=notification_target,
                scope=_routine_notification_scope(job),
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
    except Exception as exc:
        _record_run(job, minute, "undelivered", reply, workspace=ws, memory_context=memory_context)
        _close_visible_job("failed", "reply undelivered", error=str(exc)[:300], exit_code=1)
        if under_harness:
            _consume_one_shot(job, path, read_path=read_path, workspace=schedule_owner)
        _release()
        raise
    artifact = _record_run(job, minute, status, reply, workspace=ws, memory_context=memory_context)
    _close_visible_job("done", reply or status, exit_code=0)
    _consume_one_shot(job, path, read_path=read_path, workspace=schedule_owner)
    return {
        "status": status,
        "reply": reply,
        "name": job.get("name"),
        "artifact": artifact,
        "memory_context": memory_context,
        **job_context,
    }


def _unlink_quiet(path: Path) -> None:
    if not path.is_file():
        return
    try:
        path.unlink()
    except OSError:
        log.warning("could not remove %s", path)


def _projection_schedule_rel(read_path: Path, ws: "Workspace | None") -> str:
    """Direct manifest rel when ``read_path`` is a generated schedule copy."""

    if ws is None:
        return ""
    try:
        schedules_root = Path(ws.schedules)
        rel_path = Path(read_path).relative_to(schedules_root / "projection")
    except (AttributeError, TypeError, ValueError):
        return ""
    if len(rel_path.parts) != 1 or rel_path.suffix.lower() != ".json":
        return ""
    return rel_path.as_posix()


def _pin_projected_input_hash(job: dict[str, Any], read_path: Path,
                              ws: "Workspace | None") -> None:
    """Remember the exact generated bytes this execution is consuming."""

    if not job.get("one_shot") or job.get("_ufile_sha256"):
        return
    if not _projection_schedule_rel(read_path, ws):
        return
    try:
        job["_ufile_sha256"] = hashlib.sha256(read_path.read_bytes()).hexdigest()
    except OSError:
        pass


def _tombstone_projected_one_shot(rel: str, expected_sha256: str,
                                  ws: "Workspace | None") -> None:
    """Make one-shot consumption a replicated data tombstone.

    The execution-owner check has already happened in ``perform_routine``.
    This is deliberately not general delete authority: the hash must match
    the exact projected bytes that were executed, and the write is stamped
    with the distinct ``ufile-exec`` actor rather than file-projection
    ownership.  Failure is loud and leaves the generated input intact; the
    alternative, silently unlinking a generated cache file, would be a false
    local consumption while peers continued to see the live manifest.
    """

    if ws is None:
        log.warning("one-shot schedule %s executed without workspace sync context", rel)
        return
    try:
        schedules_root = Path(ws.schedules)
        plane_dir = Path(getattr(ws, "dir", schedules_root.parent))
        store_db = Path(getattr(ws, "store_db", plane_dir / "store.db"))
    except (AttributeError, TypeError):
        log.warning("one-shot schedule %s has malformed workspace sync context", rel)
        return
    if not expected_sha256:
        log.warning("one-shot schedule %s has no pinned input hash; not consumed", rel)
        return
    if not store_db.is_file():
        log.warning("one-shot schedule %s has no workspace store; not consumed", rel)
        return
    conn = None
    try:
        from agents_store.db import connect
        from .ufilesync import consume_replicated_schedule, render_user_ufiles, render_workspace_ufiles

        conn = connect(store_db)
        consumed = consume_replicated_schedule(
            conn, rel, expected_sha256=expected_sha256)
        if consumed:
            if hasattr(ws, "user"):
                render_user_ufiles(conn, plane_dir)
            else:
                render_workspace_ufiles(conn, plane_dir)
        else:
            log.warning(
                "one-shot schedule %s changed before consumption; replicated "
                "projection left intact", rel)
    except Exception:  # noqa: BLE001 - execution already happened; surface and continue
        log.exception("could not tombstone consumed replicated schedule %s", rel)
    finally:
        if conn is not None:
            conn.close()


def _consume_one_shot(job: dict[str, Any], path: Path, *,
                      read_path: Path | None = None,
                      workspace: "Workspace | None" = None) -> None:
    if not job.get("one_shot"):
        return
    read_path = Path(read_path or path)
    rel = _projection_schedule_rel(read_path, workspace)
    expected_sha256 = str(job.get("_ufile_sha256") or "")
    _unlink_quiet(path)
    _unlink_quiet(_stamp_path(path))
    _unlink_quiet(path.with_suffix(".lock"))
    if rel:
        _tombstone_projected_one_shot(rel, expected_sha256, workspace)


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
        ws = Workspace.from_env()
        if not execution_owner_allows(ws):
            owner = _execution_owner_label(ws)
            log.info("schedule tick skipped; execution owner is %s", owner)
            return
        tick(**kwargs)
        return
    for ws in Workspace.list_all():
        if not execution_owner_allows(ws):
            owner = _execution_owner_label(ws)
            log.info("schedule tick skipped for %s; execution owner is %s", ws.id, owner)
            continue
        tick(workspace=ws, **kwargs)
    try:
        host = Host.from_env()
        user = host.ensure_owner_user()
        root = Path(user.dir) / "schedules"
        if root.is_dir():
            if not user_execution_owner_allows(user):
                log.info("user schedule tick skipped; another owner-fleet host is elected")
            else:
                tick(workspace=_UserScheduleWorkspace(user), **kwargs)
    except Exception:  # noqa: BLE001 - personal schedules must never break ws ticks
        log.debug("user schedule tick failed", exc_info=True)


def run_due_schedules(
    tick_fn: Callable[[], None] | None = None,
    *,
    workspace: "Workspace | None" = None,
) -> bool:
    """Run one tick.

    New harness locks ``tick.lock`` inside ``tick()``. Skip the outer
    ``.tick.lock`` in that case. Older harness still uses the outer lock.
    Return False only when that older lock is already held. A non-owner
    failover/copy host never even claims replicated jobs.
    """
    ws = workspace
    # ``default_tick`` itself fans out over every workspace and applies the
    # owner filter per workspace. Only pre-gate a caller-supplied tick or an
    # explicitly scoped workspace; pre-gating the ambient env workspace here
    # would incorrectly suppress other workspaces for which this host IS owner.
    if tick_fn is not None or workspace is not None:
        if ws is None:
            try:
                ws = Workspace.from_env()
            except Exception:  # noqa: BLE001 - legacy ownerless test/CLI shapes may not resolve
                ws = None
        if ws is not None and not execution_owner_allows(ws):
            owner = _execution_owner_label(ws)
            log.info("schedule tick skipped; execution owner is %s", owner)
            return True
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
                scope=getattr(args, "scope", "workspace") or "workspace",
                mission_id=getattr(args, "mission_id", "") or "",
                specialist_id=getattr(args, "specialist_id", "") or "",
            )
            print(json.dumps(row, indent=2, ensure_ascii=False))
            return 0
        if cmd == "list":
            print(json.dumps(list_routines(scope=getattr(args, "scope", "all") or "all"), indent=2, ensure_ascii=False))
            return 0
        if cmd == "pause":
            print(json.dumps(pause_routine(args.name, scope=getattr(args, "scope", "workspace") or "workspace"), indent=2, ensure_ascii=False))
            return 0
        if cmd == "resume":
            print(json.dumps(resume_routine(args.name, scope=getattr(args, "scope", "workspace") or "workspace"), indent=2, ensure_ascii=False))
            return 0
        if cmd == "remove":
            ok = remove_routine(args.name, scope=getattr(args, "scope", "workspace") or "workspace")
            if not ok:
                print(f"Routine '{args.name}' not found", file=sys.stderr)
                return 1
            print(f"Removed routine '{args.name}'")
            return 0
        if cmd == "run":
            job = load_routine(args.name, scope=getattr(args, "scope", "workspace") or "workspace")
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

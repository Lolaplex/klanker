"""Runner entry used by serve, chat, and routines.

Installs harness argv shims, then delegates to ``runner.loop``.
"""

from __future__ import annotations

import importlib.util
import json
import logging
import os
from pathlib import Path
import re
import subprocess
import sys

from . import risk
from .turn_modes import TEMPORARY_NOTE, turn_is_temporary

log = logging.getLogger("klanker.turn")
_SAFE_SLUG = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")


def persona_from_argv(argv: list[str]) -> str:
    """Return the active persona slug from argv (``--persona``) or ``KLANKER_PERSONA``."""
    for index, arg in enumerate(argv):
        if arg == "--persona" and index + 1 < len(argv):
            return argv[index + 1].strip()
        if arg.startswith("--persona="):
            return arg.split("=", 1)[1].strip()
    return os.environ.get("KLANKER_PERSONA", "").strip()


def resolve_actor_did(ws: object, *, persona: str = "") -> str:
    """Resolve trusted actor DID for store/persona mutations.

    Reads ``AGENTS_ACTOR_DID`` first, then ``agents-keys did <slug>`` (public
    lookup only — never touches ``.ed25519`` key material), falling back to
    ``host:<host_id>``.
    """
    explicit = os.environ.get("AGENTS_ACTOR_DID", "").strip()
    if explicit:
        return explicit
    host = getattr(ws, "host", None)
    host_dir = str(getattr(host, "dir", "") or "")
    host_keys = getattr(host, "keys", None)
    if importlib.util.find_spec("agents_keys") is not None:
        env = {**os.environ, "AGENTS_HOST_DIR": host_dir} if host_dir else dict(os.environ)
        candidates: list[str] = []
        p_clean = (persona or "").strip()
        if p_clean and _SAFE_SLUG.fullmatch(p_clean):
            candidates.append(p_clean)
        candidates.append("host")
        for slug in candidates:
            if host_keys is not None and not (Path(host_keys) / f"{slug}.ed25519").is_file():
                continue
            try:
                proc = subprocess.run(
                    [sys.executable, "-m", "agents_keys", "did", slug],
                    capture_output=True,
                    text=True,
                    timeout=2,
                    env=env,
                )
            except Exception:
                continue
            out = proc.stdout.strip().splitlines()[0].strip() if proc.stdout.strip() else ""
            if proc.returncode == 0 and out.startswith("did:key:"):
                return out
    hid = host.host_id() if host is not None and callable(getattr(host, "host_id", None)) else "local"
    return f"host:{hid}"


def channel_from_argv(argv: list[str]) -> str:
    """Return the ``--channel`` value from a ``runner.loop`` argv, if present."""
    for index, arg in enumerate(argv):
        if arg == "--channel" and index + 1 < len(argv):
            return argv[index + 1].strip()
        if arg.startswith("--channel="):
            return arg.split("=", 1)[1].strip()
    return ""


def user_from_argv(argv: list[str]) -> str:
    """Return the ``--user`` actor subject from a ``runner.loop`` argv."""
    for index, arg in enumerate(argv):
        if arg == "--user" and index + 1 < len(argv):
            return argv[index + 1].strip()
        if arg.startswith("--user="):
            return arg.split("=", 1)[1].strip()
    return ""


def chat_target_from_argv(argv: list[str]) -> str:
    """Return the host-bound ``--chat-target`` delivery target, if present."""
    for index, arg in enumerate(argv):
        if arg == "--chat-target" and index + 1 < len(argv):
            return argv[index + 1].strip()
        if arg.startswith("--chat-target="):
            return arg.split("=", 1)[1].strip()
    return ""


def system_from_argv(argv: list[str]) -> str:
    """Return the ``--system`` value from a ``runner.loop`` argv, if present."""
    for index, arg in enumerate(argv):
        if arg == "--system" and index + 1 < len(argv):
            return argv[index + 1].strip()
        if arg.startswith("--system="):
            return arg.split("=", 1)[1].strip()
    return ""


def session_from_argv(argv: list[str]) -> str:
    """Return the ``--session`` value from a ``runner.loop`` argv, if present."""
    for index, arg in enumerate(argv):
        if arg == "--session" and index + 1 < len(argv):
            return argv[index + 1].strip()
        if arg.startswith("--session="):
            return arg.split("=", 1)[1].strip()
    return ""


def actor_from_argv(argv: list[str]) -> dict:
    """Return the signed-edge actor tuple carried by ``--actor-json``."""
    raw = ""
    for index, arg in enumerate(argv):
        if arg == "--actor-json" and index + 1 < len(argv):
            raw = argv[index + 1].strip()
            break
        if arg.startswith("--actor-json="):
            raw = arg.split("=", 1)[1].strip()
            break
    if not raw:
        return {}
    try:
        row = json.loads(raw)
    except json.JSONDecodeError:
        return {}
    return dict(row) if isinstance(row, dict) else {}


def apply_actor_plane_env(ws: object, args: list[str]) -> dict:
    """Reconcile this child process' user-plane vars with the turn actor.

    The relay necessarily builds a generic workspace env before it knows how
    klanker interprets actor identity.  ``klanker.turn`` is the execution
    choke point: exactly the resolved actor's plane survives here, while
    ambient/planeless turns drop both variables even when the generic env
    defaulted to the host owner. Returns the turn's memory context record.
    """
    # Internal execution-turn marker: prompt/memory probes use it to tell an
    # explicitly planeless turn apart from legacy non-turn inspection, where
    # the solo owner mirror remains a compatibility fallback.
    os.environ["KLANKER_TURN_ACTOR_RESOLVED"] = "1"
    actor = actor_from_argv(args)
    try:
        from .actorplane import build_memory_context, resolve_actor_plane_uid
        from .userplane import hardened_workspace_env

        uid = resolve_actor_plane_uid(ws, actor)
        env = hardened_workspace_env(ws, base=dict(os.environ), actor=uid or None)
        for key in ("AGENTS_USER", "AGENTS_USER_DIR"):
            if env.get(key):
                os.environ[key] = str(env[key])
            else:
                os.environ.pop(key, None)
        ctx = build_memory_context(
            ws,
            actor,
            source="routed" if os.environ.get("KLANKER_TURN_ROUTED") == "1" else "local",
            env=os.environ,
        )
    except Exception:  # noqa: BLE001 - failure to prove a plane is planeless
        os.environ.pop("AGENTS_USER", None)
        os.environ.pop("AGENTS_USER_DIR", None)
        ctx = {"uid": None, "plane_dir": None, "source": "none", "declared_planeless": False}
    os.environ["KLANKER_MEMORY_CONTEXT"] = json.dumps(ctx, separators=(",", ":"))
    session = session_from_argv(args)
    if session:
        try:
            from agents_traces.models import TraceEvent
            from agents_traces.store import TraceStore

            from agents_relay.temporary import traces_dir

            TraceStore(traces_dir(ws, session)).append(TraceEvent(
                session=session,
                type="memory_context",
                metadata={"memory_context": ctx},
            ))
        except Exception:  # noqa: BLE001 - trace provenance must never block execution
            log.debug("could not append memory_context trace", exc_info=True)
    return ctx


def propagate_turn_context(args: list[str]) -> None:
    """Expose the current turn's channel/user/chat target to routine children."""
    channel = channel_from_argv(args)
    if channel:
        os.environ["KLANKER_CHANNEL"] = channel
    user = user_from_argv(args)
    if user:
        os.environ["KLANKER_USER"] = user
    chat_target = chat_target_from_argv(args)
    if chat_target:
        os.environ["KLANKER_CHAT_TARGET"] = chat_target


def message_from_argv(argv: list[str]) -> str:
    """Return the ``--message`` value from a ``runner.loop`` argv, if present."""
    for index, arg in enumerate(argv):
        if arg == "--message" and index + 1 < len(argv):
            return argv[index + 1]
        if arg.startswith("--message="):
            return arg.split("=", 1)[1]
    return ""


def _flag_enabled(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in {"1", "true", "yes", "on"}


def turn_job_manifest(ws: object, args: list[str]) -> dict:
    """Durable RunSupervisor manifest for a session-keyed job turn, if any."""
    try:
        from .jobs import manifest_for_session

        row = manifest_for_session(ws, session_from_argv(args))
        return dict(row) if isinstance(row, dict) else {}
    except Exception:  # noqa: BLE001 - no manifest means no trusted job metadata
        return {}


def is_dispatched_specialist_turn(ws: object, args: list[str]) -> bool:
    """True when this child is a specialist/background job, not Main-Klanker.

    The relay records ``mode``/``specialist_id`` in the durable job manifest
    keyed by the background session id.  Direct delegation and routine paths
    may predate that metadata on a wire, so a registry-proven specialist
    persona is the second trusted signal. Client-supplied text never is.
    """
    manifest = turn_job_manifest(ws, args)
    if str(manifest.get("specialist_id") or "").strip():
        return True
    if str(manifest.get("mode") or "").strip().lower() == "background":
        return True
    if os.environ.get("KLANKER_RUN_MODE", "").strip().lower() == "background":
        return True
    if os.environ.get("KLANKER_SPECIALIST_ID", "").strip():
        return True
    persona = persona_from_argv(args)
    if not persona:
        return False
    try:
        from .specialists import get_specialist, main_client_persona_id

        # "default" is the plain chat of a workspace; old manifests call it a specialist.
        if persona in ("default", main_client_persona_id(ws)):
            return False
        return get_specialist(ws, persona) is not None
    except Exception:  # noqa: BLE001 - unproven specialist identity stays orchestrator-side
        return False


def apply_orchestrator_mode(ws: object, args: list[str]) -> str:
    """Arm the capability boundary for this exact turn process.

    Interactive Main-Klanker turns default to orchestrator mode. Specialist
    jobs and background execution always receive full execution tools. The
    explicit inline escape hatch is for emergency/CLI debugging only.
    """
    from .orchestrator_home import is_home_session

    if is_home_session(session_from_argv(args)):
        mode = "home"
        from .staff import introduce

        try:
            introduce(ws)
        except OSError as exc:
            log.warning("built-in roles not written: %s", exc)
    elif os.environ.get("AGENTS_JOB_TASK_ID", "").strip():
        mode = "worker"
    elif (
        is_dispatched_specialist_turn(ws, args)
        or _flag_enabled("KLANKER_ORCHESTRATOR_INLINE")
        or turn_is_temporary()
    ):
        mode = "0"
    else:
        mode = "lead"
        from .staff import introduce

        try:
            introduce(ws)
        except OSError as exc:
            log.warning("built-in roles not written: %s", exc)
    os.environ["AGENTS_ORCHESTRATOR_MODE"] = mode
    if mode == "home":
        os.environ["AGENTS_SEARCH_WORKSPACES"] = "all"
    else:
        os.environ.pop("AGENTS_SEARCH_WORKSPACES", None)
    return mode


def route_completed_turn(ws: object, args: list[str], returncode: int) -> dict:
    """Best-effort mission routing hook for one completed ordinary chat turn.

    Throwaway Q&A remains filtered inside ``mission_router.route_event``;
    this hook only supplies the immediate session/text event. Specialist,
    routine, delegation, and background job turns are already routed by
    their owning execution surface and are skipped here.
    """
    if int(returncode or 0) != 0 or is_dispatched_specialist_turn(ws, args) or turn_is_temporary():
        return {"mission_id": None, "created": False, "attached": False, "reason": "not-ordinary-turn"}
    from .job_results import MARK
    from .orchestrator_home import is_home_session

    channel = channel_from_argv(args).strip().lower()
    session = session_from_argv(args).strip()
    message = message_from_argv(args).strip()
    if is_home_session(session) or message.startswith(MARK):
        return {"mission_id": None, "created": False, "attached": False, "reason": "not-ordinary-turn"}
    if not session or not message or session.startswith("routine:") or channel in {"bg", "routine", "delegation"}:
        return {"mission_id": None, "created": False, "attached": False, "reason": "not-ordinary-turn"}
    conn = None
    try:
        from agents_store.db import connect

        from . import mission_router
        from .store_domains import ensure_domains

        conn = connect(ws.store_db, check_same_thread=False)
        ensure_domains(conn)
        return mission_router.route_event(
            conn, ws, text=message, session_id=session, actor="turn-completion")
    except Exception as exc:  # noqa: BLE001 - mission curation never changes the turn result
        log.debug("turn completion mission routing skipped: %s", exc, exc_info=True)
        return {"mission_id": None, "created": False, "attached": False, "reason": "unavailable"}
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass


def apply_unbounded_env(args: list[str]) -> list[str]:
    """Append the harness flag when either supported env alias requests it."""
    enabled = (os.environ.get("KLANKER_UNBOUNDED", "").strip().lower() in {"1", "true", "yes", "on"}) or (
        os.environ.get("AGENTS_UNBOUNDED", "").strip().lower() in {"1", "true", "yes", "on"}
    )
    if enabled and "--unbounded" not in args:
        args.append("--unbounded")
    return args


def apply_team_env(ws: object, args: list[str]) -> None:
    """Mark a turn in a team chat and keep its speaker visible to tracing."""
    session = session_from_argv(args)
    persona = persona_from_argv(args)
    if not session or not persona:
        return
    try:
        from . import teams

        if not teams.team_id_for(ws, session):
            return
        os.environ["AGENTS_TEAM_CHAT"] = "1"
        os.environ["AGENTS_PERSONA"] = persona
        os.environ["AGENTS_TEAM_BRIEF"] = teams.brief(ws, session, persona)
    except Exception:  # noqa: BLE001 - an ordinary turn must never fail on team metadata
        log.debug("team turn setup failed", exc_info=True)


def arm_job_tools(args: list[str]) -> None:
    """Commands the harness tools of this turn call back into klanker with."""
    # Gate env is armed unconditionally: the in-process hook covers this
    # process, and delegate/persona children read the env template — a
    # missing var runs their first host-local tool unbound (klanker#155).
    os.environ.setdefault(
        "AGENTS_SESSION_BIND_CMD",
        f'"{sys.executable}" -m klanker.session _session-gate '
        "{session} {tool}")
    # The harness specialist tool runs in a fresh subprocess and cannot
    # import klanker's canonical delegation lane. This argv-template seam
    # hands every serve/web/Telegram/CLI turn the durable signed dispatcher.
    os.environ.setdefault(
        "AGENTS_SPECIALIST_DISPATCH_CMD",
        f'"{sys.executable}" -m klanker.delegate_tool')
    os.environ.setdefault("AGENTS_JOB_CMD", f'"{sys.executable}" -m klanker.job_cmd')
    os.environ["AGENTS_WORKSPACE_CMD"] = f'"{sys.executable}" -m klanker.workspace_tool'
    _sess = session_from_argv(args)
    if _sess:
        os.environ.setdefault("AGENTS_PARENT_SESSION", _sess)


def prepare(args: list[str]) -> None:
    """Set up a turn that a foreign ACP agent runs (``AGENTS_ACP_PREPARE``).

    Such a turn never reaches :func:`main`; without this the agent does not
    know that it leads a chat or works on a job, and has no tools for it.
    """
    from agents_workspace import Workspace

    ws = Workspace.from_env()
    os.environ.setdefault("AGENTS_MODULES_DIR", str(ws.modules))
    refresh_plugin_tools(ws)
    apply_orchestrator_mode(ws, args)
    apply_team_env(ws, args)
    arm_job_tools(args)


def refresh_plugin_tools(ws) -> None:
    from .kernel import plugin_server

    try:
        plugin_server.refresh(ws)
    except Exception:  # noqa: BLE001 - a turn without a plugin's tools is still a turn
        log.warning("the tools of the plugins are not up to date", exc_info=True)


def main(argv: list[str] | None = None) -> int:
    from pathlib import Path

    from agents_workspace import Workspace

    from .gating import apply_approval_env
    from .turn_modes import apply_temporary_policy, apply_turn_mode_policy

    # Per-turn context: resolve the workspace this process was spawned for and
    # point the harness at its module overlay. Never mutates a parent process.
    ws = Workspace.from_env()
    os.environ.setdefault("AGENTS_MODULES_DIR", str(ws.modules))
    args = list(sys.argv[1:] if argv is None else argv)
    apply_turn_mode_policy(args, workspace=ws)
    risk.begin(message_from_argv(args))
    refresh_plugin_tools(ws)
    apply_temporary_policy()
    apply_unbounded_env(args)
    apply_actor_plane_env(ws, args)
    apply_orchestrator_mode(ws, args)
    apply_team_env(ws, args)
    if not turn_is_temporary():
        os.environ["AGENTS_STORE_DB"] = str(ws.store_db)
    if not os.environ.get("AGENTS_ACTOR_DID", "").strip():
        os.environ["AGENTS_ACTOR_DID"] = resolve_actor_did(
            ws, persona=persona_from_argv(args)
        )
    # runner.loop keeps a non-file --system value as the literal prompt text.
    # Klanker passes the built prompt inline, so only refuse values that look
    # like a path (single line, short) whose file does not exist.
    system = system_from_argv(args)
    if not system:
        # Dynamic per-turn prompt: built for THIS workspace, never a frozen
        # entry-workspace prompt baked into LOOP_CMD at serve boot.
        try:
            from .prompt import system_prompt_file

            prompt_file = system_prompt_file(workspace=ws)
            if turn_is_temporary():
                prompt_file = f"{Path(prompt_file).read_text(encoding='utf-8')}\n\n{TEMPORARY_NOTE}"
            args = ["--system", str(prompt_file)] + args
        except Exception:
            log.warning("dynamic system prompt unavailable", exc_info=True)
    elif "\n" not in system and len(system) < 500 and not Path(system).is_file():
        print(f"Error: --system is not a readable file: {system}", file=sys.stderr)
        return 2
    propagate_turn_context(args)
    arm_job_tools(args)
    apply_approval_env(telegram=False)
    try:
        from runner.loop import main as loop_main
    except ImportError:
        print("Error: agents-harness is not installed.", file=sys.stderr)
        return 1
    try:
        from .hooks import register_harness_hooks

        register_harness_hooks()
    except Exception:
        log.warning("harness hooks were not registered", exc_info=True)
    try:
        from .shim import install_argv_shim, install_persona_sync_shim

        install_argv_shim()
        install_persona_sync_shim()
    except Exception:
        pass
    rc = loop_main(args)
    route_completed_turn(ws, args, int(rc or 0))
    return rc


if __name__ == "__main__":
    raise SystemExit(main())

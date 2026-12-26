"""Production wiring for abi/v1 turn execution inside ``klanker serve``.

This module is the single registration path that turns the transport-agnostic
kernel into the production turn surface:

- ``RelayLoopTurnProvider`` delegates execution to the SAME engine the legacy
  ``/v1/chat/stream`` surface uses — ``agents_relay.turn.iter_loop_stream_live``
  spawning ``runner.loop`` (through ``klanker.turn``).  There is no parallel
  agent loop.  Cancellation rides the same cancel-event/process-tree-kill
  mechanism as ``/v1/chat/stop``; steering rides the same harness steer file
  (``AGENTS_STEER_FILE`` + ``append_steer_row``) as ``/v1/inject``.
- ``RemoteDispatchRouter`` consults ``remote_dispatch`` for session:host
  binding resolution, run-lock leases, and host reachability — the identical
  primitives the legacy wire dispatch uses, so ABI turns and legacy turns can
  never double-run a session.

Lease/sync seam inventory (verified against agents-relay web.py + klanker
serve_boot.py):

- Both surfaces acquire through ``remote_dispatch.turn_lease_guard`` keyed by
  ``(workspace, session)`` in the same lease fabric, so a legacy
  ``/v1/chat/stream`` run and an ABI ``turn.submit`` of the same session
  conflict loudly with ``lease_conflict`` instead of double-running.
- Legacy runs release their lease through web.py's ``run_done_hook``
  (``run_done_release``) because the relay owns their lifecycle internally.
  ABI turns instead release explicitly in ``kernel.turns.TurnManager.settle``
  after the terminal event is published — ordering matters: the terminal
  must be observable before the lease drops, or a fast resubmit could start
  before clients see the predecessor end.  Both release paths funnel into
  ``turn_lease_release``, which also kicks the SyncRuntime debounce window
  (``_notify_sync``), so ABI turns get the same trace-projection latency the
  legacy surface has.
- ``steer_record_hook`` is wired to nothing in klanker serve (only
  ``run_done_hook`` is), so bypassing web.py's ``steer_active`` loses no
  recording behavior; the steer file row format is identical and the steer
  delta rides the kernel bus instead of the legacy SSE bus.
- Wave P1a removes the former surface-local control split: klanker's legacy
  wire adapter (``klanker.legacy_turns``) submits admitted legacy turns to this
  same provider with the outer relay lease already held, and its stop/inject
  hooks resolve control operations through the kernel turn registry.  Thus
  ``/v1/chat/stop``/``/v1/inject`` and ``turn.cancel``/``turn.steer`` are
  bidirectional control projections over one execution registry.  The relay
  ``_ACTIVE`` table remains only the legacy SSE replay/attach projection for
  browser runs, not a second execution registry.
"""
from __future__ import annotations

import logging
import threading
import time
from pathlib import Path
from typing import Any

from .kernel.errors import VerbError
from .kernel.turns import HostUnreachable, TurnRequest

log = logging.getLogger(__name__)


class _RelayTurnHandle:
    def __init__(self, cancel: threading.Event, steer_path: str, actor: str, *, actor_provider: str = "abi"):
        self._cancel = cancel
        self._steer_path = steer_path
        self._actor = actor
        self._actor_provider = actor_provider or "abi"

    def cancel(self) -> bool:
        # The identical mechanism /v1/chat/stop uses: the run entry's cancel
        # event, observed by iter_loop_stream_live, which kills the loop's
        # whole process tree.
        self._cancel.set()
        return True

    def steer(self, text: str) -> bool:
        # The identical mechanism /v1/inject uses: an attributed row appended
        # to the harness-consumed steer file (AGENTS_STEER_FILE).
        if not self._steer_path:
            return False
        try:
            from agents_relay.jobs import append_steer_row

            return bool(
                append_steer_row(
                    self._steer_path,
                    text,
                    actor_display=self._actor,
                    actor={"kind": "user", "provider": self._actor_provider, "subject": self._actor, "display_name": self._actor},
                )
            )
        except Exception as exc:  # noqa: BLE001 - steer delivery is best-effort control-plane
            log.info("abi steer append failed: %s", exc)
            return False


class _RelayBufferedTurnHandle(_RelayTurnHandle):
    """Cancellation-capable handle for the legacy unary/buffered runner path."""

    def __init__(self, cancel: threading.Event, steer_path: str, actor: str, pid_box: dict[str, int], *, actor_provider: str = "abi"):
        super().__init__(cancel, steer_path, actor, actor_provider=actor_provider)
        self._pid_box = pid_box

    def cancel(self) -> bool:
        self._cancel.set()
        pid = int(self._pid_box.get("pid") or 0)
        if pid:
            try:
                from agents_relay.jobs import kill_process_tree

                kill_process_tree(pid)
            except Exception as exc:  # noqa: BLE001 - cancellation is a best-effort signal
                log.info("buffered turn process kill failed: %s", exc)
        return True


_LEGACY_INPUT_KEY = "_klanker_legacy"
_CLI_INPUT_KEY = "_klanker_cli"

# Transport-sealed mediation input keys.  Each in-process binding carries the
# execution fields abi/v1 Rev 1.1 cannot yet represent under its own key, and
# the sealing is by transport label so one binding's mediation cannot be
# smuggled across another binding's trust boundary.
_MEDIATION_KEY_BY_TRANSPORT = {
    "legacy-http": _LEGACY_INPUT_KEY,
    "cli": _CLI_INPUT_KEY,
}


def fast_escalation_updates(params, escalate_out: dict[str, Any]) -> dict[str, Any]:
    """Field updates applied when a fast turn escalates into the agent loop.

    Explicit user policy modes (``plan``/``ask``/``bypass``) survive the
    escalation untouched — escalating must never silently overwrite the
    user's execution policy with ``agent``. Only the routing defaults
    (``""``/``auto``/``fast``) upgrade to ``agent``.
    """
    updates: dict[str, Any] = {}
    cur_mode = str(getattr(params, "turn_mode", "") or "").strip().lower()
    if cur_mode in ("", "auto", "fast"):
        updates["turn_mode"] = "agent"
    esc_session = str((escalate_out or {}).get("session") or "").strip()
    if esc_session and not str(getattr(params, "session", "") or "").strip():
        updates["session"] = esc_session
        updates["new_session"] = False
    return updates


def _cleanup_turn_scratch(steer_raw: str) -> None:
    if not steer_raw:
        return
    steer_path = Path(steer_raw)
    interrupt_path = steer_path.with_name(steer_path.name.replace(".steer.jsonl", ".interrupt"))
    for path in (steer_path, interrupt_path):
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass


class RelayLoopTurnProvider:
    """Turn provider delegating to the harness loop through agents-relay."""

    def __init__(self, *, relay_config=None, host=None):
        self._config = relay_config
        self._host = host

    def _relay_config(self):
        if self._config is not None:
            return self._config
        from agents_relay.config import RelayConfig

        return RelayConfig.from_env()

    def _state_dir(self, workspace_id: str, config) -> Path:
        ws = None
        if self._host is not None and workspace_id:
            try:
                ws = self._host.workspace(workspace_id)
            except Exception:  # noqa: BLE001
                ws = None
        if ws is not None and getattr(ws, "relay_state", None):
            return Path(ws.relay_state)
        from agents_relay.state import resolve_state_dir

        return Path(resolve_state_dir(config))

    def _mediation_input(self, request: TurnRequest) -> dict[str, Any]:
        # ``_klanker_legacy``/``_klanker_cli`` are migration mediation for the
        # in-process legacy wire binding and the CLI projection, not a
        # client-extensible abi/v1 execution backdoor.  The transport label is
        # assigned by the binding inside kernel.invoke, so remote /v1/abi
        # callers cannot opt into mediation-only fields by copying a key.
        key = _MEDIATION_KEY_BY_TRANSPORT.get(request.transport)
        if key is None:
            return {}
        row = request.input.get(key)
        return dict(row) if isinstance(row, dict) else {}

    def _legacy_input(self, request: TurnRequest) -> dict[str, Any]:
        return self._mediation_input(request)

    @staticmethod
    def _legacy_str(legacy: dict[str, Any], key: str, default: str = "") -> str:
        if key not in legacy:
            return default
        value = legacy.get(key)
        return "" if value is None else str(value)

    def _turn_params(self, request: TurnRequest, actor: str, steer_path: Path, legacy: dict[str, Any]):
        from agents_relay.turn import TurnParams

        def field(key: str, default: str = "") -> str:
            return self._legacy_str(legacy, key, default)

        attachments = legacy.get("attachments")
        if not isinstance(attachments, (list, tuple)):
            attachments = ()
        actor_row = legacy.get("actor")
        session = field("session", request.session_id)
        kwargs = {
            "channel": field("channel", "abi"),
            "user": field("user", actor),
            "message": request.text,
            "session": session,
            "user_id": field("user_id"),
            "new_session": bool(legacy.get("new_session", False)),
            "provider": field("provider"),
            "model": field("model"),
            "persona": request.persona_id or field("persona"),
            "project": field("project"),
            "workspace": field("workspace", request.workspace_id),
            "workdir": field("workdir"),
            "turn_mode": field("turn_mode"),
            "reasoning": field("reasoning"),
            "acp_mode": field("acp_mode"),
            "thought_level": field("thought_level"),
            "speed": field("speed"),
            "attachments": tuple(str(item) for item in attachments),
            "conversation": field("conversation"),
            "chat_target": field("chat_target") or field("conversation"),
            "actor": dict(actor_row) if isinstance(actor_row, dict) else {},
            "platform_message_id": field("platform_message_id"),
            "room_mode": bool(legacy.get("room_mode", False)),
            "ambient": bool(legacy.get("ambient", False)),
            "steer_file": str(steer_path),
        }
        unbounded = bool(legacy.get("unbounded", False))
        if "unbounded" in getattr(TurnParams, "__dataclass_fields__", {}):
            kwargs["unbounded"] = unbounded
        params = TurnParams(**kwargs)
        if unbounded and not getattr(params, "unbounded", False):
            params.unbounded = True
        return params

    def start(self, request: TurnRequest, sink):
        if request.input.get("attachments") or request.input.get("context"):
            raise VerbError(
                "missing_capability",
                "turn input attachments/context are not yet mediated by the abi/v1 turn provider",
                {"surface": "turn.submit.input", "wave": "A1b"},
            )
        try:
            from agents_relay.turn import TurnParams, iter_loop_stream, iter_loop_stream_live  # noqa: F401
        except Exception as exc:  # noqa: BLE001
            raise VerbError(
                "missing_capability",
                "agents-relay turn execution engine is not importable",
                {"surface": "turn.submit", "error": f"{type(exc).__name__}: {exc}"},
            ) from exc

        config = self._relay_config()
        actor = str((request.caller or {}).get("id") or "abi")
        state_dir = self._state_dir(request.workspace_id, config)
        steer_path = state_dir / "interrupts" / f"abi-{request.operation_id}.steer.jsonl"
        legacy = self._legacy_input(request)
        params = self._turn_params(request, actor, steer_path, legacy)
        cancel = threading.Event()
        surface = str(legacy.get("surface") or "")
        if legacy:
            control_actor = str(params.user or actor)
            control_provider = str(params.channel or "web")
        else:
            control_actor = actor
            control_provider = "abi"
        if surface == "turn":
            pid_box: dict[str, int] = {}
            handle = _RelayBufferedTurnHandle(
                cancel,
                str(steer_path),
                control_actor,
                pid_box,
                actor_provider=control_provider,
            )

            def drive_buffered() -> None:
                self._drive_buffered(request, params, legacy, config, cancel, pid_box, sink)

            thread = threading.Thread(target=drive_buffered, name=f"abi-turn-{request.turn_id}", daemon=True)
            thread.start()
            return handle

        handle = _RelayTurnHandle(cancel, str(steer_path), control_actor, actor_provider=control_provider)
        try:
            timeout_sec = int(legacy.get("timeout_sec") or 900)
        except (TypeError, ValueError):
            timeout_sec = 900

        def drive() -> None:
            self._drive(request, params, config, cancel, sink, timeout_sec=timeout_sec)

        thread = threading.Thread(target=drive, name=f"abi-turn-{request.turn_id}", daemon=True)
        thread.start()
        return handle

    def _drive_buffered(
        self,
        request: TurnRequest,
        params,
        legacy: dict[str, Any],
        config,
        cancel: threading.Event,
        pid_box: dict[str, int],
        sink,
    ) -> None:
        """Run the exact buffered unary loop path used by legacy ``/v1/turn``."""
        try:
            from agents_relay.loop_client import run_loop_turn

            try:
                timeout_sec = int(legacy.get("timeout_sec") or 0)
            except (TypeError, ValueError):
                timeout_sec = 0
            extra_env = legacy.get("extra_env")
            result = run_loop_turn(
                channel=params.channel,
                user=params.user,
                message=params.message,
                config=config,
                session=params.session,
                user_id=params.user_id,
                new_session=params.new_session,
                timeout_sec=timeout_sec,
                attachments=list(params.attachments),
                provider=params.provider,
                model=params.model,
                persona=params.persona,
                project=params.project,
                workspace=params.workspace,
                workdir=params.workdir,
                turn_mode=params.turn_mode,
                reasoning=params.reasoning,
                acp_mode=params.acp_mode,
                thought_level=params.thought_level,
                speed=params.speed,
                unbounded=bool(getattr(params, "unbounded", False)),
                interrupt_file=str(legacy.get("interrupt_file") or ""),
                extra_env=dict(extra_env) if isinstance(extra_env, dict) else None,
                conversation=params.conversation,
                chat_target=params.chat_target,
                actor=dict(params.actor or {}),
                platform_message_id=params.platform_message_id,
                room_mode=params.room_mode,
                steer_file=params.steer_file,
                on_pid=lambda pid: pid_box.__setitem__("pid", int(pid)),
            )
        except Exception as exc:  # noqa: BLE001 - the turn must still reach a terminal
            log.exception("abi buffered turn driver failed (%s)", request.turn_id)
            sink.fail("internal", f"turn driver failed: {type(exc).__name__}: {exc}")
            return
        finally:
            _cleanup_turn_scratch(str(params.steer_file or ""))

        if cancel.is_set():
            sink.cancelled()
            return
        reactions = tuple(row for row in (result.reactions or ()) if isinstance(row, dict))
        trailer = {
            "session": str(result.session or ""),
            "user_id": str(result.user_id or ""),
            "alias": str(result.alias or ""),
            "returncode": int(result.returncode or 0),
        }
        if reactions:
            trailer["reactions"] = list(reactions)
        if result.reply:
            sink.token(result.reply)
        if int(result.returncode or 0) == 0:
            sink.complete({"text": result.reply, **trailer})
            return
        details = {
            "returncode": int(result.returncode or 0),
            "surface": "turn.execution",
            "trailer": trailer,
            "reply": result.reply,
        }
        sink.fail(
            "provider_unavailable",
            str(result.stderr or "") or f"turn subprocess exited {int(result.returncode or 0)}",
            details,
        )

    def _drive(self, request: TurnRequest, params, config, cancel: threading.Event, sink, *, timeout_sec: int = 900) -> None:
        """Consume the loop engine and project events onto the kernel bus.

        Mirrors agents_relay.web._drive_run's consumption shape; the kernel
        sink owns snapshot mutation, sequencing, and terminal publication.
        """
        from agents_relay.turn import iter_loop_stream, iter_loop_stream_live

        reply_parts: list[str] = []
        error_text = ""
        saw_trailer = False
        trailer_session = ""
        trailer_user_id = ""
        trailer_alias = ""
        trailer_data: dict[str, Any] = {}
        returncode = 0
        legacy = self._legacy_input(request)
        legacy_surface = str(legacy.get("surface") or "")
        approval_run_id = request.operation_id
        if legacy_surface == "chat.stream":
            approval_run_id = str(legacy.get("run_id") or request.operation_id)
        elif legacy_surface == "stream":
            # iter_loop_stream (the legacy /v1/stream engine) never binds an
            # approval run id; only the browser chat surface does.
            approval_run_id = ""
        try:
            if legacy_surface != "stream":
                is_real_stream_engine = (
                    getattr(iter_loop_stream_live, "__module__", "") == "agents_relay.turn"
                    and getattr(iter_loop_stream_live, "__name__", "") == "iter_loop_stream_live"
                )
                if is_real_stream_engine:
                    from dataclasses import is_dataclass, replace
                    from .fast_turn import try_fast_turn

                    escalate_out: dict[str, Any] = {}
                    if try_fast_turn(
                        params,
                        config,
                        cancel,
                        sink,
                        host=self._host,
                        escalate_out=escalate_out,
                    ):
                        return
                    if escalate_out.get("escalated") and is_dataclass(params):
                        updates = fast_escalation_updates(params, escalate_out)
                        if updates:
                            params = replace(params, **updates)
            if legacy_surface == "stream":
                events = iter_loop_stream(
                    params,
                    config,
                    timeout_sec=timeout_sec,
                    cancel=cancel,
                )
            else:
                events = iter_loop_stream_live(
                    params,
                    config,
                    timeout_sec=timeout_sec,
                    cancel=cancel,
                    run_id=approval_run_id,
                )
            for event in events:
                if cancel.is_set():
                    close_events = getattr(events, "close", None)
                    if callable(close_events):
                        close_events()
                    break
                etype = event.type
                if etype == "keepalive":
                    continue
                if etype == "delta":
                    reply_parts.append(event.text)
                    sink.token(event.text)
                    continue
                if etype == "trailer":
                    saw_trailer = True
                    trailer_session = str(event.session or "")
                    trailer_user_id = str(event.user_id or "")
                    trailer_alias = str(event.alias or "")
                    returncode = int(event.returncode or 0)
                    trailer_data = dict(getattr(event, "data", None) or {})
                    if str(trailer_data.get("error") or ""):
                        error_text = error_text or str(trailer_data.get("error"))
                    continue
                if etype == "error":
                    error_text = error_text or (event.text or "turn failed")
                    sink.event("error", {"text": event.text or "turn failed"})
                    continue
                data = dict(getattr(event, "data", None) or {})
                if event.text and "text" not in data:
                    data["text"] = event.text
                sink.event(etype, data)
        except Exception as exc:  # noqa: BLE001 - the turn must still reach a terminal
            log.exception("abi turn driver failed (%s)", request.turn_id)
            sink.fail("internal", f"turn driver failed: {type(exc).__name__}: {exc}")
            return
        finally:
            # The harness steer/interrupt files are turn-scoped scratch state;
            # the legacy driver cleans them at run end as well.
            _cleanup_turn_scratch(str(params.steer_file or ""))
        if saw_trailer:
            text = "".join(reply_parts)
            trailer = {
                "session": trailer_session,
                "user_id": trailer_user_id,
                "alias": trailer_alias,
                "returncode": returncode,
            }
            artifacts = trailer_data.get("artifacts")
            if isinstance(artifacts, list):
                trailer["artifacts"] = artifacts
            reactions = trailer_data.get("reactions")
            if isinstance(reactions, list):
                trailer["reactions"] = reactions
            if str(trailer_data.get("error") or ""):
                trailer["error"] = str(trailer_data.get("error") or "")
            if error_text or returncode != 0:
                details = {"returncode": returncode, "surface": "turn.execution", "trailer": trailer}
                if text:
                    details["reply"] = text
                sink.fail(
                    "provider_unavailable",
                    error_text or f"turn subprocess exited {returncode}",
                    details,
                )
                return
            sink.complete({"text": text, **trailer})
            return
        if cancel.is_set():
            # iter_loop_stream_live kills the process tree and simply returns
            # on cancel — the engine emits no terminal frame for it.  The
            # kernel owns the spec-mandated terminal cancelled event.
            sink.cancelled()
            return
        sink.fail(
            "provider_unavailable",
            error_text or "turn ended before completing",
            {"surface": "turn.execution"},
        )


class RemoteDispatchRouter:
    """Multi-host routing over the remote_dispatch sync fabric primitives."""

    def __init__(self, own_host_id: str):
        self.own_host_id = str(own_host_id or "")

    def resolve_target(self, session_id: str, workspace_id: str) -> str:
        from .remote_dispatch import resolve_session_host

        return resolve_session_host(session_id, workspace_id)

    def session_state(self, session_id: str, workspace_id: str) -> dict[str, Any]:
        from .remote_dispatch import session_host_state

        return session_host_state(session_id, workspace_id)

    def is_own_host(self, host_id: str) -> bool:
        if not host_id or host_id == self.own_host_id:
            return True
        from .remote_dispatch import own_device_ids

        return host_id in own_device_ids()

    def acquire_lease(self, workspace_id: str, session_id: str, operation_id: str) -> dict[str, Any] | None:
        # The same acquisition path legacy /v1/turn + /v1/chat/stream use:
        # hub LeaseBook / spoke hub-lease call / ws-local lockfile fallback,
        # with renewal while held.  The ABI operation id rides as the run id
        # so conflict payloads identify the holding operation exactly.
        from .remote_dispatch import turn_lease_guard

        body = {"session": session_id, "workspace": workspace_id, "run": operation_id}
        return turn_lease_guard(None, body, {})

    def release_lease(self, workspace_id: str, session_id: str, operation_id: str) -> None:
        del operation_id  # release is keyed by (workspace, session) in the fabric
        from .remote_dispatch import turn_lease_release

        try:
            turn_lease_release({"session": session_id, "workspace": workspace_id}, {})
        except Exception as exc:  # noqa: BLE001 - release must never break settlement
            log.info("abi lease release failed for %s/%s: %s", workspace_id, session_id, exc)

    def forward(self, host_id: str, envelope: dict[str, Any], hop_count: int) -> dict[str, Any]:
        from .remote_dispatch import forward_abi_call

        return forward_abi_call(host_id, envelope, hop_count)


def wire_production_turns(kernel, *, relay_config=None, host=None) -> None:
    """Register the production turn provider and multi-host router on a kernel."""
    kernel.turns.register_provider(RelayLoopTurnProvider(relay_config=relay_config, host=host))
    kernel.turns.register_router(RemoteDispatchRouter(kernel.host_id))

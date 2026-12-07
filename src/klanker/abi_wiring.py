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
- Known limitation (honest, additive): control is surface-local.  A turn
  started through ``/v1/chat/stream`` is cancelled by ``/v1/chat/stop`` and
  steered by ``/v1/inject``; a turn started through ``turn.submit`` is
  cancelled/steered by ``turn.cancel``/``turn.steer``.  Cross-surface control
  requires unifying web.py's ``_ACTIVE`` registry with the kernel turn
  registry, which is deliberately out of scope for wave A1b.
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
    def __init__(self, cancel: threading.Event, steer_path: str, actor: str):
        self._cancel = cancel
        self._steer_path = steer_path
        self._actor = actor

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
                    actor={"kind": "user", "provider": "abi", "subject": self._actor, "display_name": self._actor},
                )
            )
        except Exception as exc:  # noqa: BLE001 - steer delivery is best-effort control-plane
            log.info("abi steer append failed: %s", exc)
            return False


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

    def start(self, request: TurnRequest, sink):
        if request.input.get("attachments") or request.input.get("context"):
            raise VerbError(
                "missing_capability",
                "turn input attachments/context are not yet mediated by the abi/v1 turn provider",
                {"surface": "turn.submit.input", "wave": "A1b"},
            )
        try:
            from agents_relay.turn import TurnParams, iter_loop_stream_live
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
        params = TurnParams(
            channel="abi",
            user=actor,
            message=request.text,
            session=request.session_id,
            persona=request.persona_id,
            workspace=request.workspace_id,
            steer_file=str(steer_path),
        )
        cancel = threading.Event()
        handle = _RelayTurnHandle(cancel, str(steer_path), actor)

        def drive() -> None:
            self._drive(request, params, config, cancel, sink)

        thread = threading.Thread(target=drive, name=f"abi-turn-{request.turn_id}", daemon=True)
        thread.start()
        return handle

    def _drive(self, request: TurnRequest, params, config, cancel: threading.Event, sink) -> None:
        """Consume the loop engine and project events onto the kernel bus.

        Mirrors agents_relay.web._drive_run's consumption shape; the kernel
        sink owns snapshot mutation, sequencing, and terminal publication.
        """
        from agents_relay.turn import iter_loop_stream_live

        reply_parts: list[str] = []
        error_text = ""
        saw_trailer = False
        trailer_session = ""
        returncode = 0
        try:
            for event in iter_loop_stream_live(params, config, cancel=cancel, run_id=request.operation_id):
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
                    returncode = int(event.returncode or 0)
                    data = getattr(event, "data", None) or {}
                    if str(data.get("error") or ""):
                        error_text = error_text or str(data.get("error"))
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
            steer_raw = str(params.steer_file or "")
            if steer_raw:
                steer_path = Path(steer_raw)
                interrupt_path = steer_path.with_name(steer_path.name.replace(".steer.jsonl", ".interrupt"))
                for path in (steer_path, interrupt_path):
                    try:
                        path.unlink(missing_ok=True)
                    except OSError:
                        pass
        if saw_trailer:
            text = "".join(reply_parts)
            if error_text or returncode != 0:
                sink.fail(
                    "provider_unavailable",
                    error_text or f"turn subprocess exited {returncode}",
                    {"returncode": returncode, "surface": "turn.execution"},
                )
                return
            sink.complete({"text": text, "session": trailer_session, "returncode": returncode})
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

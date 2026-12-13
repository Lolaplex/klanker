"""CLI projection of abi/v1 turn execution (Wave P1c).

``klanker chat`` is a thin projection over the in-process kernel: the turn is
submitted through ``turn.submit`` with a caller of class ``cli``, participates
in the same lease fabric and turn registry as HTTP turns, and the operator
rendering is a subscription on the kernel bus — not subprocess stdout
scraping.  The harness loop itself still executes as a subprocess inside the
relay provider machinery (exactly as it does for HTTP turns); what changed is
that execution is now registered, leased, cancellable, and stream-published
through one kernel path.

Mediation honesty note: abi/v1 Rev 1.1 cannot yet represent the execution
fields a CLI turn needs (provider/workdir/channel/session-resume), so they
travel in ``input._klanker_cli`` — a transport-sealed mediation object that
only the in-process ``cli`` binding can populate, mirroring the
``_klanker_legacy`` pattern.  ``--seal``/``--detached-session`` are argv-only
harness flags the relay argv builder cannot express per turn; because a CLI
invocation is a one-turn process they ride the process-level ``LOOP_CMD``
argv prefix (the same seam ``klanker serve`` uses to point the loop at
``klanker.turn``), never ambient global state shared across turns.
"""
from __future__ import annotations

import logging
import os
import re
import sys
import time
import uuid
from typing import Any

from .abi_wiring import _CLI_INPUT_KEY

log = logging.getLogger(__name__)

# Interactive CLI turns carry no wall-clock cap today (the operator supervises
# the terminal).  The relay streaming engine requires a finite cap, so the CLI
# mediates a day — practically unbounded for an interactive turn — rather than
# silently inheriting the browser surface's 900s default.
CLI_TURN_TIMEOUT_SEC = 86400

# How long the CLI waits for the kernel terminal event after Ctrl+C before
# process exit cleans up regardless.  The lease release rides settlement, so
# a fast exit without this grace would strand the (workspace, session)
# lockfile until TTL expiry.
CANCEL_SETTLE_GRACE_SEC = 5.0

_GENERIC_EXIT_RE = re.compile(r"turn subprocess exited \d+( with no reply)?")


def cli_loop_argv_extras(*, seal: bool = False, detached: bool = False) -> list[str]:
    """Argv-only harness flags for this one-shot process's loop command."""
    extras: list[str] = []
    if seal:
        extras.append("--seal")
    if detached:
        extras.append("--detached-session")
    return extras


def prepare_cli_loop_env(*, seal: bool = False, detached: bool = False) -> None:
    """Point this process's loop spawns at ``klanker.turn`` plus argv-only flags.

    ``klanker serve`` performs the identical defaulting so turns execute with
    the klanker prompt/shim stack rather than a bare ``runner.loop``.  The CLI
    must match it or kernel-mediated turns would silently lose the klanker
    system prompt, approval gating, and harness hooks.  A pre-set custom
    ``LOOP_CMD`` is respected (and warned about upstream) exactly as in serve.
    """
    if "LOOP_CMD" not in os.environ:
        os.environ["LOOP_CMD"] = f"{sys.executable} -m klanker.turn"
    else:
        # Same warning klanker serve emits at boot: a pre-set LOOP_CMD skips
        # Klanker's prompt file and the klanker.turn argv shims.
        log.warning(
            "LOOP_CMD=%s bypasses Klanker's system prompt and argv shims (klanker.turn)",
            os.environ["LOOP_CMD"].strip(),
        )
    extras = cli_loop_argv_extras(seal=seal, detached=detached)
    if extras:
        raw = os.environ.get("LOOP_CMD", "").strip()
        missing = [flag for flag in extras if flag not in raw]
        if missing:
            os.environ["LOOP_CMD"] = (raw + " " + " ".join(missing)).strip()


def cli_transport_caller(user: str) -> dict[str, Any]:
    """Explicit caller principal for the CLI binding.

    The local interactive operator CLI is a trusted local principal: class
    ``cli`` with the full class ceiling, identical in shape to the kernel's
    own ``local_process_caller`` but attributed to the operator alias.
    """
    alias = str(user or "").strip() or "user"
    return {
        "id": f"cli:{alias}",
        "class": "cli",
        "grants": ["operator:control-plane", "state:synced-store", "ws:*"],
    }


def cli_mediation(
    *,
    channel: str,
    user: str,
    provider: str,
    workdir: str,
    session: str,
    timeout_sec: int = CLI_TURN_TIMEOUT_SEC,
) -> dict[str, Any]:
    """Transport-sealed execution fields for the ``cli`` binding."""
    return {
        "surface": "cli",
        "channel": str(channel or "local"),
        "user": str(user or ""),
        "provider": str(provider or ""),
        "workdir": str(workdir or ""),
        # The harness-visible session.  Empty means the harness mints a fresh
        # session (the kernel scope/lease key is a per-turn unbound id in
        # that case, exactly like the legacy adapter's unbound sessions).
        "session": str(session or ""),
        "timeout_sec": int(timeout_sec),
    }


def submit_cli_turn(
    kernel,
    *,
    message: str,
    workspace_id: str,
    session: str,
    persona: str,
    mediation: dict[str, Any],
    user: str,
):
    """Subscribe first, then submit through the kernel with lease participation.

    Unlike the legacy HTTP adapters the CLI holds no outer lease, so the
    kernel acquires the (workspace, session) lease itself — the same fabric
    and conflict semantics HTTP turns go through.
    """
    scope_session = str(session or "").strip() or f"cli-unbound-{uuid.uuid4().hex[:12]}"
    input_obj = {"text": str(message or ""), _CLI_INPUT_KEY: dict(mediation)}
    envelope = {
        "schema": "abi/v1",
        "verb": "turn.submit",
        "scope": {"workspace_id": workspace_id, "session_id": scope_session},
        "params": {
            "session_id": scope_session,
            "persona_id": str(persona or ""),
            "input": input_obj,
        },
    }
    sub = kernel.subscribe(["turn"])
    response = kernel.invoke(
        envelope,
        transport="cli",
        transport_caller=cli_transport_caller(user),
    )
    return sub, response, scope_session


def _result_from_response(response: dict[str, Any]) -> dict[str, Any]:
    result = response.get("result") if isinstance(response, dict) else None
    return dict(result) if isinstance(result, dict) else {}


def _error_from_response(response: dict[str, Any]) -> dict[str, Any]:
    error = response.get("error") if isinstance(response, dict) else None
    return dict(error) if isinstance(error, dict) else {"code": "internal", "message": "kernel submission failed"}


class _CliRenderer:
    """Projects kernel bus events onto the operator terminal.

    Shape contract with the legacy direct-subprocess path: the answer text
    goes to stdout (now streaming token-by-token instead of one buffered
    print — strictly better, never worse), human progress lines go to stderr,
    and machine-targeted sideband noise (``__KLANKER_EVT__`` JSON) is not
    reproduced because it was never operator rendering to begin with.
    """

    def __init__(self, operation_id: str, *, out=None, err=None):
        self.operation_id = operation_id
        self.out = out if out is not None else sys.stdout
        self.err = err if err is not None else sys.stderr
        self.wrote_tokens = False
        self.terminal: dict[str, Any] | None = None
        # Texts already rendered to stderr.  The engine's synthetic
        # failure-reason error frame and the terminal event both re-carry the
        # last stderr line; neither should print a narrated line twice.
        self.rendered_err: set[str] = set()

    def _write_out(self, text: str) -> None:
        if not text:
            return
        try:
            self.out.write(text)
            self.out.flush()
            self.wrote_tokens = True
        except (BrokenPipeError, OSError):
            pass

    def _write_err(self, text: str) -> None:
        if not text:
            return
        try:
            self.err.write(text)
            if not text.endswith("\n"):
                self.err.write("\n")
            self.err.flush()
        except (BrokenPipeError, OSError):
            pass

    def finish_line(self) -> None:
        if self.wrote_tokens:
            try:
                self.out.write("\n")
                self.out.flush()
            except (BrokenPipeError, OSError):
                pass

    def consume(self, event: dict[str, Any]) -> bool:
        """Render one bus event; True when this turn's terminal arrived."""
        if event.get("event") == "baseline" or event.get("topic") != "turn":
            return False
        if event.get("event") == "terminal":
            if str(event.get("operation_id") or "") != self.operation_id:
                return False
            self.terminal = event
            return True
        if event.get("event") != "delta":
            return False
        payload = event.get("payload") if isinstance(event.get("payload"), dict) else {}
        if str(payload.get("operation_id") or "") != self.operation_id:
            return False
        kind = str(payload.get("kind") or "")
        if kind == "token":
            self._write_out(str(payload.get("token") or ""))
        elif kind == "status":
            text = str(payload.get("text") or "").rstrip("\n")
            self.rendered_err.add(text)
            self._write_err(text)
        elif kind == "thought":
            text = str(payload.get("text") or "").rstrip("\n")
            self.rendered_err.add(text)
            self._write_err(text)
        elif kind == "error":
            text = str(payload.get("text") or "turn failed").rstrip("\n")
            if text not in self.rendered_err:
                self._write_err(text)
            self.rendered_err.add(text)
        # steer/tool_start/tool_end/usage/tier/artifact frames are machine-
        # targeted structured events; the harness already narrates tool
        # phases through plain status lines, so the CLI does not re-render
        # them as JSON noise.
        return False


def _terminal_exit_code(terminal: dict[str, Any]) -> int:
    error = terminal.get("error") if isinstance(terminal.get("error"), dict) else None
    if error is None:
        return 0
    if str(error.get("code") or "") == "cancelled":
        return 130
    details = error.get("details") if isinstance(error.get("details"), dict) else {}
    try:
        rc = int(details.get("returncode") or 0)
    except (TypeError, ValueError):
        rc = 0
    return rc or 1


def _surface_terminal_error(terminal: dict[str, Any], err, rendered: set[str]) -> None:
    """Print the terminal error when it adds information beyond child output.

    ``turn subprocess exited N`` is the bare wrapper for a failure the child
    already narrated through its own stderr (projected as status/error
    events), so repeating it adds noise, not signal.  A message already
    rendered as an error delta is likewise not printed twice.  Everything
    else — driver failures, timeouts, empty-output exits — is surfaced
    loudly.
    """
    error = terminal.get("error") if isinstance(terminal.get("error"), dict) else None
    if error is None or str(error.get("code") or "") == "cancelled":
        return
    message = str(error.get("message") or "").strip()
    if not message or _GENERIC_EXIT_RE.fullmatch(message) or message in rendered:
        return
    try:
        err.write(f"Error: {message}\n")
        err.flush()
    except (BrokenPipeError, OSError):
        pass


def _invoke_cancel(kernel, workspace_id: str, turn_id: str, user: str) -> None:
    envelope = {
        "schema": "abi/v1",
        "verb": "turn.cancel",
        "scope": {"workspace_id": workspace_id},
        "params": {"turn_id": str(turn_id or "")},
    }
    kernel.invoke(
        envelope,
        transport="cli",
        transport_caller=cli_transport_caller(user),
    )


def render_cli_turn(
    kernel,
    sub,
    *,
    operation_id: str,
    workspace_id: str,
    turn_id: str,
    user: str = "user",
    out=None,
    err=None,
) -> int:
    """Render the kernel stream until the terminal event; Ctrl+C cancels.

    SIGINT routes through ``turn.cancel`` — the provider's cancel event kills
    the loop process tree, the driver settles the turn ``cancelled``, the
    lease releases in settlement, and the operator exit code is 130.  Process
    exit obviously still cleans up, but the terminal cancelled event is the
    semantic end-of-turn, matching the HTTP surface's stop verb.
    """
    renderer = _CliRenderer(operation_id, out=out, err=err)
    interrupted = False
    try:
        while True:
            try:
                event = sub.next_event(timeout_ms=1000)
            except TimeoutError:
                continue
            except RuntimeError:
                break
            if renderer.consume(event):
                break
    except KeyboardInterrupt:
        interrupted = True
        try:
            _invoke_cancel(kernel, workspace_id, turn_id, user)
        except Exception:  # noqa: BLE001 - process exit still cleans up
            pass
        # Wait for the terminal cancelled event so settlement (and with it
        # the lease release) is a fact before the process exits.  A second
        # Ctrl+C abandons the wait immediately.
        try:
            end = time.monotonic() + CANCEL_SETTLE_GRACE_SEC
            while renderer.terminal is None and time.monotonic() < end:
                try:
                    event = sub.next_event(timeout_ms=250)
                except TimeoutError:
                    continue
                except RuntimeError:
                    break
                renderer.consume(event)
        except KeyboardInterrupt:
            pass
    finally:
        try:
            sub.close()
        except Exception:  # noqa: BLE001
            pass
    renderer.finish_line()
    if renderer.terminal is not None:
        if interrupted:
            return 130
        _surface_terminal_error(renderer.terminal, renderer.err, renderer.rendered_err)
        return _terminal_exit_code(renderer.terminal)
    if interrupted:
        return 130
    # The subscription closed or the process is exiting without a terminal:
    # never silence that — it is a provider contract violation.
    try:
        renderer.err.write("Error: turn ended before completing\n")
        renderer.err.flush()
    except (BrokenPipeError, OSError):
        pass
    return 1


def run_kernel_chat_turn(
    *,
    message: str,
    user: str = "user",
    channel: str = "local",
    provider: str | None = None,
    session: str = "",
    workdir: str = "",
    persona: str = "",
    seal: bool = False,
    detached: bool = False,
    workspace=None,
    out=None,
    err=None,
) -> int:
    """Execute one CLI chat turn through the in-process abi/v1 kernel.

    Returns the process exit code: the harness loop returncode when the turn
    reaches its terminal, 2 for submission/usage errors, 1 for execution
    failures without a child returncode, 130 for operator cancellation.
    """
    err = err if err is not None else sys.stderr

    def usage_error(text: str) -> int:
        print(f"Error: {text}", file=err)
        return 2

    try:
        import importlib.util

        has_harness = "runner.loop" in sys.modules or importlib.util.find_spec("runner.loop") is not None
    except (ImportError, AttributeError, ValueError):
        has_harness = False
    if not has_harness:
        # Same refusal the legacy executor makes: no harness, no turn.
        print(
            "Error: agents-harness is required for conversational turns.\n"
            "Install it via: pip install -e ../agents-harness (or pip install klanker)",
            file=err,
        )
        return 1

    try:
        from agents_workspace import Host, Workspace
    except ImportError:
        return usage_error("agents-workspace is required for conversational turns")

    try:
        ws = workspace or Workspace.from_env()
    except Exception as exc:  # noqa: BLE001 - same failure surface as the legacy path
        return usage_error(str(exc))
    workspace_id = str(getattr(ws, "id", "") or "").strip()
    if not workspace_id:
        return usage_error("no workspace is selected for this turn")

    try:
        from .overlay import ensure_default_overlay

        ensure_default_overlay(ws, generate=False)
    except Exception:  # noqa: BLE001 - overlay provisioning is best-effort
        log.warning("default overlay provisioning failed", exc_info=True)

    prepare_cli_loop_env(seal=seal, detached=detached)

    try:
        from .abi_http import kernel_for_host

        kernel = kernel_for_host(Host.from_env())
    except Exception as exc:  # noqa: BLE001 - kernel construction is the execution path
        print(f"Error: kernel unavailable for this turn: {type(exc).__name__}: {exc}", file=err)
        return 1

    mediation = cli_mediation(
        channel=channel,
        user=user,
        provider=str(provider or ""),
        workdir=workdir,
        session=session,
    )
    try:
        from .actorplane import owner_actor

        mediation["actor"] = owner_actor(ws)
    except Exception:  # noqa: BLE001 - no provable owner actor means planeless
        mediation["actor"] = {}
    try:
        sub, response, _scope_session = submit_cli_turn(
            kernel,
            message=message,
            workspace_id=workspace_id,
            session=session,
            persona=persona,
            mediation=mediation,
            user=user,
        )
    except Exception as exc:  # noqa: BLE001 - invoke is total; this is defensive
        print(f"Error: kernel turn submission failed: {type(exc).__name__}: {exc}", file=err)
        return 1

    if not response.get("ok"):
        try:
            sub.close()
        except Exception:  # noqa: BLE001
            pass
        error = _error_from_response(response)
        code = str(error.get("code") or "")
        message_text = str(error.get("message") or "turn submission failed")
        print(f"Error: {message_text}", file=err)
        return 2 if code == "invalid_request" else 1

    result = _result_from_response(response)
    operation_id = str(result.get("operation_id") or "")
    turn_id = str(result.get("turn_id") or "")
    if not operation_id or not turn_id:
        # A successful submit must return operation identity — without it the
        # bus stream can never be matched to this turn and the renderer would
        # wait forever.  Malformed provider/router results fail loud.
        try:
            sub.close()
        except Exception:  # noqa: BLE001
            pass
        print("Error: kernel turn submission returned no operation identity", file=err)
        return 1
    host_id = str(result.get("host_id") or "")
    if host_id and host_id != str(getattr(kernel, "host_id", "") or ""):
        # Multi-host forwarding is kernel-native: the turn executes on the
        # bound host and its stream lives on that host's bus (spec: callers
        # follow the executing host).  The legacy CLI path ran locally in
        # violation of the binding, so loud forwarding is strictly more
        # correct; remote stream follow-up is a later projection wave.
        try:
            sub.close()
        except Exception:  # noqa: BLE001
            pass
        print(
            f"turn {turn_id} forwarded to host {host_id}; "
            "stream rendering follows the executing host and is not yet projected into the CLI",
            file=err,
        )
        return 0
    return render_cli_turn(
        kernel,
        sub,
        operation_id=operation_id,
        workspace_id=workspace_id,
        turn_id=turn_id,
        user=user,
        out=out,
        err=err,
    )

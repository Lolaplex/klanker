"""Delegation dispatch bridge (klanker MAIN-2).

The main client delegates scoped task briefs to workspace specialists over
the canonical signed ``a2a_msg:*`` lane, then supervises the specialist's
background run and emits the delegation lifecycle:

- ``delegation.started`` — brief accepted, run dispatched
- ``delegation.blocked`` — specialist unknown/not a specialist/paused,
  or the privacy gate refused the dispatch (nothing was ever started)
- ``delegation.done`` / ``delegation.failed`` — terminal run state

Every event carries ``{mission_id, task_id, specialist, summary}``;
``mission_id`` is empty unless the job was explicitly linked to an existing
mission or continues a legacy mission job.

Strict privacy invariant: a specialist run in a shared workspace receives
only the explicit brief plus workspace context — the spawned environment
never carries ``AGENTS_USER``/``AGENTS_USER_DIR``, so zero User-Plane
memory is reachable. The strip is unconditional (shared check fails
closed), so a policy-resolution error can never leak the plane.
"""
from __future__ import annotations

import logging
import os
import re
import subprocess
import sys
import threading
import time
import uuid
from typing import Any, Callable

from .a2a_ops import A2AOperationError, create_a2a_message
from .specialists import get_specialist, main_client_persona_id

log = logging.getLogger(__name__)


class DelegationError(Exception):
    """One loud delegation failure with an HTTP-ish status."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = int(status)
        self.message = message


# Process-local lifecycle dedupe. The serve-local store watcher and the
# direct HTTP/in-process emission path can observe the same transition; this
# registry is their shared memory inside the relay process. Detached helper
# processes intentionally do not try to share it across the OS boundary.
_EMITTED_EVENTS: set[tuple[str, str, str, str, str, str]] = set()
_EMITTED_EVENTS_LOCK = threading.Lock()


def _event_key(kind: str, ws_id: str, mission_id: str, task_id: str,
               specialist: str, message_id: str = "") -> tuple[str, str, str, str, str, str]:
    return (str(kind), str(ws_id or ""), str(mission_id or ""),
            str(task_id or ""), str(specialist or ""), str(message_id or ""))


def delegation_event_emitted(kind: str, ws_id: str, *, mission_id: str,
                             task_id: str, specialist: str, message_id: str = "") -> bool:
    """True when this process already emitted the same lifecycle event."""
    with _EMITTED_EVENTS_LOCK:
        return _event_key(kind, ws_id, mission_id, task_id, specialist, message_id) in _EMITTED_EVENTS


def reset_delegation_event_dedupe() -> None:
    """Test hook: clear process-local delegation lifecycle dedupe state."""
    with _EMITTED_EVENTS_LOCK:
        _EMITTED_EVENTS.clear()


def _emit(kind: str, ws_id: str, *, mission_id: str, task_id: str,
          specialist: str, summary: str, **extra: Any) -> None:
    """Best-effort canonical delegation event; never blocks the write path."""
    key = _event_key(kind, ws_id, mission_id, task_id, specialist,
                     str(extra.get("message_id") or ""))
    with _EMITTED_EVENTS_LOCK:
        if key in _EMITTED_EVENTS:
            return
        _EMITTED_EVENTS.add(key)
    try:
        from agents_relay import events as relay_events

        relay_events.emit_event(
            kind,
            {"mission_id": str(mission_id), "task_id": str(task_id),
             "specialist": str(specialist), "summary": str(summary), **extra},
            workspace=str(ws_id or ""),
        )
    except Exception:  # noqa: BLE001 - SSE is fan-out, never dispatch-gating
        pass


def scoped_brief_text(task_brief: str, *, mission_id: str = "", task_id: str = "",
                      context: str = "", learned: list[str] | None = None) -> str:
    """The exact self-contained brief text a specialist receives.

    The brief is the contract: everything the specialist may know about
    the task lives inside it. Context comes from the workspace store and the
    role's own notes — never from the user plane.
    """
    lines = ["[task-brief]"]
    if mission_id:
        lines.append(f"mission: {mission_id}")
    if task_id:
        lines.append(f"task: {task_id}")
    lines.append("")
    lines.append(str(task_brief or "").strip())
    if context:
        lines += ["", "[topic]", context]
    if learned:
        lines += ["", "[what you learned here before]", *(f"- {note}" for note in learned)]
    if context or learned:
        lines += ["", "If this job taught you something that will help your next job in this "
                  "workspace, end your report with up to 3 lines 'LEARNED: ...'. Only lasting "
                  "facts, no news about this job."]
    return "\n".join(lines)


def privacy_safe_env(base: dict | None = None) -> dict:
    """Delegation run environment with the User-Plane boundary stripped.

    User-plane memory never reaches a specialist run: the explicit brief
    plus workspace context is the entire input. Relay/infra secrets do not
    ride into helper subprocesses either; provider keys needed for the turn
    remain subject to the downstream workspace role resolver.
    """
    env = dict(os.environ if base is None else base)
    for key in ("AGENTS_USER", "AGENTS_USER_DIR"):
        env.pop(key, None)
    from agents_workspace.workspace import INFRA_SECRET_KEYS

    for key in INFRA_SECRET_KEYS:
        if key != "DOCKER_HOST":  # container execution itself may need the daemon endpoint
            env.pop(key, None)
    env.pop("AGENTS_SYNC_TOKEN", None)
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
    env = privacy_safe_env()
    env["KLANKER_RUN_MODE"] = "background"
    if persona:
        env["KLANKER_SPECIALIST_ID"] = str(persona)
    proc = subprocess.run(
        cmd, capture_output=True, text=True, timeout=max(30, int(timeout_sec)),
        env=env)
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


def finalize_delegation(conn, ws, *, mission_id: str, task_id: str,
                        specialist: str, state: str, reply: str = "",
                        message_id: str = "", tokens: int = 0) -> dict:
    """Emit one terminal delegation outcome exactly here.

    HTTP/in-process supervision and the detached supervisor share this final
    step so their observable lifecycle cannot diverge. The signed claim row
    remains the authority; job visibility is deliberately best-effort.
    """
    ws_id = str(getattr(ws, "id", "") or "")
    status = str(state or "") if str(state or "") in ("done", "canceled") else "failed"
    text = str(reply or "").strip()
    if status == "done":
        from .staff import learn

        text = learn(ws, specialist, text)
    summary = " ".join(text.split())[:200] or status
    kind = "delegation.done" if status == "done" else "delegation.failed"
    try:
        from .jobs import finish_job

        finish_job(
            ws, task_id, status=status, step_summary=summary,
            error="" if status == "done" else summary,
            exit_code=0 if status == "done" else 1,
            turn_entry={
                "kind": "result",
                "task_id": str(task_id), "specialist": str(specialist),
                "status": status, "summary": summary, "text": text,
                "tokens": int(tokens or 0), "ts": time.time(),
            })
    except Exception:  # noqa: BLE001 - job visibility never masks the outcome
        pass
    _emit(kind, ws_id, mission_id=mission_id, task_id=task_id,
          specialist=specialist, summary=summary, message_id=message_id)
    return {"status": status, "summary": summary,
            "mission_id": str(mission_id), "task_id": str(task_id)}


class JobWatch:
    """What a running job is doing: current step, questions, tokens, its process."""

    def __init__(self, ws, task_id: str) -> None:
        self._ws, self._task_id = ws, str(task_id)
        self._shown_at = 0.0
        self.tokens = 0
        self.child_pid = 0
        self.canceled = False

    def on_pid(self, pid: int) -> None:
        self.child_pid = int(pid or 0)

    def on_status(self, line: str) -> None:
        import json

        from agents_relay.turn import SIDEBAND_PREFIX

        if not line.startswith(SIDEBAND_PREFIX.strip()):
            return
        try:
            event = json.loads(line[len(SIDEBAND_PREFIX.strip()):])
        except ValueError:
            return
        if event.get("type") == "usage":
            self.tokens += int(event.get("tokens_in") or 0) + int(event.get("tokens_out") or 0)
        elif event.get("type") == "tool_start":
            self._show(str(event.get("tool") or ""), str(event.get("args_preview") or ""))

    def _show(self, tool: str, args: str) -> None:
        from .jobs import progress_job

        entry = None
        if tool == "call_job":  # the generic caller; name the tool behind it
            inner = re.search(r'"name"\s*:\s*"([^"]+)"', args)
            tool = inner.group(1) if inner else tool
        if tool.replace("_", ".", 1) == "persona.ask":
            asked = re.search(r'"(?:to|persona)"\s*:\s*"([^"]+)"', args)
            text = re.search(r'"(?:prompt|text|message)"\s*:\s*"((?:[^"\\]|\\.)*)', args)
            entry = {"kind": "ask", "to": asked.group(1) if asked else "",
                     "text": text.group(1) if text else "", "ts": time.time()}
        now = time.monotonic()
        if entry is None and now - self._shown_at < 1.0:
            return
        self._shown_at = now
        progress_job(self._ws, self._task_id, status="running", step_summary=tool, turn_entry=entry)

    def cancel(self) -> None:
        """Stop the specialist's whole process tree; the supervisor then reports."""
        self.canceled = True
        if self.child_pid:
            from agents_relay.jobs import kill_process_tree

            kill_process_tree(self.child_pid)


def supervise_delegation(
    ws,
    *,
    message_id: str,
    mission_id: str,
    task_id: str,
    specialist: str,
    task_brief: str = "",
    envelope: dict | None = None,
    executor: Callable | None = None,
    run_turn: Callable | None = None,
    workdir: str = "",
    timeout_sec: int = 3600,
    claimer_identity: tuple[str, bytes, str] | None = None,
    watch: "JobWatch | None" = None,
) -> dict:
    """Synchronously claim-dispatch once, watch the fence, and finalize.

    The executor is invoked only by ``dispatch_one`` after the signed claim
    fence is visibly running. A lost race therefore never executes the brief
    here; this function watches whichever claimer lawfully owns the row.
    """
    from agents_store.db import connect as _connect

    from . import a2a_dispatch as _disp
    from .a2a_ops import _msg_envelope
    from .store_domains import ensure_domains as _ensure

    ws_id = str(getattr(ws, "id", "") or "")
    conn = _connect(ws.dir / "store.db", check_same_thread=False)
    captured: dict[str, str] = {}
    try:
        _ensure(conn)
        env = envelope if envelope is not None else _msg_envelope(conn, message_id)
        if env is None:
            raise DelegationError(404, f"a2a message not found: {message_id}")
        try:
            from .jobs import progress_job

            progress_job(
                ws, task_id, status="running",
                step_summary="starting")
        except Exception:  # noqa: BLE001 - job visibility never blocks execution
            pass

        def _execute(msg_env, prompt_text, claim_env):
            if executor is not None:
                outcome = executor(msg_env, prompt_text, claim_env)
                if isinstance(outcome, dict) and outcome.get("reply_text"):
                    captured["reply"] = str(outcome.get("reply_text") or "")
                elif isinstance(outcome, str):
                    captured["reply"] = outcome
                return outcome
            if run_turn is not None:
                res = run_turn(message=prompt_text, user="delegation", channel="delegation",
                               session=task_id, workspace=ws_id, persona=specialist,
                               workdir=workdir, timeout_sec=timeout_sec)
            else:
                res = _default_run_turn(
                    message=prompt_text, workspace=ws_id, persona=specialist,
                    workdir=workdir, timeout_sec=timeout_sec)
            reply, rc = _coerce_result(res)
            if rc != 0:
                raise RuntimeError(f"specialist turn exit {rc}: {reply[:200]}")
            captured["reply"] = reply
            return {"reply_text": reply}

        if claimer_identity is None:
            claimer_identity = _claimer_identity()
        claimer_identity = _instance_claimer_identity(claimer_identity)
        claimer_device_id, secret, device_did = claimer_identity
        result: dict = {"status": "watch"}
        if claimer_device_id and secret:
            try:
                result = _disp.dispatch_one(
                    conn, env,
                    executor=_execute,
                    claimer_device_id=claimer_device_id,
                    claimer_secret=secret,
                    claimer_did=device_did,
                    # Use the longest wire-valid lease for crash recovery.
                    # Double execution after expiry is blocked separately in
                    # dispatch_one once a delegated claim is visibly running.
                    lease_ttl=max(
                        int(_disp.LEASE_TTL_SEC),
                        min(int(_disp.A2A_MAX_LEASE_SEC), int(timeout_sec) + 120),
                    ),
                )
            except Exception as exc:  # noqa: BLE001 - a dispatch error never kills supervision
                result = {"status": "error", "error": str(exc)[:300]}

        state, result_msg_id = _resolve_claim(
            conn, message_id, result, timeout_sec=timeout_sec)
        if watch is not None and watch.canceled:
            state = "canceled"
        reply = captured.get("reply") or _reply_text(conn, result_msg_id)
        if not reply and state != "done":
            reply = str(result.get("executor_error") or result.get("error") or "")
        outcome = finalize_delegation(
            conn, ws, mission_id=mission_id, task_id=task_id,
            specialist=specialist, state=state, reply=reply,
            message_id=message_id, tokens=watch.tokens if watch is not None else 0)
        outcome["message_id"] = str(message_id)
        outcome["claim_state"] = str(state or "")
        outcome["result_msg_id"] = str(result_msg_id or "")
        return outcome
    finally:
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass


def _helper_pick(request: dict) -> dict:
    """What the person behind ``request`` chose for helpers, or ``{}``."""
    from agents_relay import providers_api

    read = getattr(providers_api, "helper_pick", None)
    if read is None:  # relay without the setting
        return {}
    try:
        pick = read(providers_api.resolve_pick_user(str(request.get("user_id") or request.get("user") or "")))
    except providers_api.ProviderError as exc:
        log.warning("model for helpers unknown: %s", exc)
        return {}
    return pick if pick.get("provider") else {}


def _execution_choice(row: dict, request: dict, provider: str, model: str,
                      reasoning: str) -> dict[str, str]:
    """Model and effort of one job.

    The call wins, then the role, then the model the person set for helpers,
    then the lead's own turn.
    """
    helpers: dict = {}
    if provider or model:
        pick = {"provider": provider or str(row.get("provider") or request.get("provider") or ""),
                "model": model}
    elif row.get("provider") or row.get("model"):
        pick = {"provider": str(row.get("provider") or ""), "model": str(row.get("model") or "")}
    else:
        helpers = _helper_pick(request)
        source = helpers or request
        pick = {key: str(source.get(key) or "") for key in ("provider", "model")}
    acp = pick["provider"].startswith("acp")
    options = helpers.get("options") or {} if helpers else request
    effort = reasoning or str(options.get("thought_level" if acp else "reasoning") or "")
    pick["thought_level" if acp else "reasoning"] = effort
    if acp and helpers:
        pick["speed"] = str(options.get("speed") or "")
    return {key: value for key, value in pick.items() if value}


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
    title: str = "",
    provider: str = "",
    model: str = "",
    reasoning: str = "",
    turn_mode: str = "",
    continue_task: str = "",
    origin_session: str = "",
    origin_ws=None,
) -> dict:
    """Dispatch one scoped delegation; returns the dispatch receipt.

    ``run_turn`` is an explicit test/custom execution seam. Without it the
    production path is the same relay loop-turn executor used by the detached
    harness supervisor; the subprocess fallback remains only for direct
    low-level supervision helpers. With ``supervise=False`` the caller owns
    execution and only the brief+a2a lane is written (``delegation.started``
    still emits).
    """
    from agents_store import mission_store

    ws_id = str(getattr(ws, "id", "") or "")
    specialist = str(specialist or "").strip()
    brief = str(task_brief or "").strip()
    task_id = str(task_id or "").strip() or f"task-{uuid.uuid4().hex[:16]}"
    if not brief:
        raise DelegationError(400, "task_brief is required")
    from . import job_results, staff
    from .jobs import TERMINAL_JOB_STATUSES, job_title, progress_job, register_job, supervisor_for

    supervisor = supervisor_for(ws)
    earlier = None
    rounds = 1
    if continue_task:
        earlier = supervisor.get_run(continue_task)
        if earlier is None:
            raise DelegationError(404, f"unknown job to continue: {continue_task}")
        if str(earlier.get("status") or "") not in TERMINAL_JOB_STATUSES:
            raise DelegationError(409, f"job {continue_task} is still running; wait for its result")
        specialist = specialist or str(earlier.get("specialist_id") or "")
        if specialist != str(earlier.get("specialist_id") or ""):
            raise DelegationError(
                409, f"job {continue_task} belongs to {earlier.get('specialist_id')}, not {specialist}")
        mission_id = mission_id or str(earlier.get("mission_id") or "")
        room = str(earlier.get("session_id") or "")
        rounds += sum(1 for row in supervisor.list_runs(ws_id=ws_id) if row.get("session_id") == room)
        top = job_results.limit("KLANKER_MAX_JOB_ROUNDS", 5)
        if rounds > top:
            raise DelegationError(
                429, f"{top} rounds with {specialist} on this job are used up; "
                "finish it yourself or tell the user what is stuck")
    if not specialist:
        raise DelegationError(400, "specialist is required")
    staff.ensure_builtin(ws, specialist)
    request = job_results.running_request(origin_ws or ws, origin_session)
    if not request and origin_session:
        from .waiting import _last_model

        # Direct dispatch API callers still get return-to-chat delivery: the
        # origin card only needs the ordering chat and workspace. Live-turn
        # requests contribute provider/model/persona when they exist.
        request = {
            "session": origin_session,
            "workspace": str(getattr(origin_ws or ws, "id", "") or ""),
            **_last_model(origin_ws or ws, origin_session),
        }
        # The person writes to a helper: it goes on with the model picked for it.
        kept = next((turn["picked"] for turn in reversed((earlier or {}).get("turns") or [])
                     if turn.get("kind") == "order" and turn.get("picked")), {})
        if kept and not (provider or model):
            provider, model = str(kept.get("provider") or ""), str(kept.get("model") or "")
    if job_results.wave_of(request) >= job_results.max_waves():
        raise DelegationError(
            429, "no more automatic rounds without the user; report where things stand and ask")

    # Jobs are grouped by the chat that ordered them. A mission id is only an
    # optional explicit curation tag; delegation never creates missions.
    if mission_id:
        mission = mission_store.get_mission(conn, mission_id)
        if mission is None:
            raise DelegationError(404, f"mission not found: {mission_id}")

    open_jobs = job_results.open_jobs_for_origin_session(ws, origin_session)
    most = job_results.limit("KLANKER_MAX_CHAT_JOBS", 6)
    if origin_session and len(open_jobs) >= most:
        raise DelegationError(
            429, f"{most} jobs of this chat are already open; end your turn, their results come by themselves")
    # One conversation per job line: a later round lands in the same session.
    conversation = str((earlier or {}).get("session_id") or "").removeprefix("a2a-") or task_id
    register_job(
        ws, task_id, mission_id=mission_id, specialist_id=specialist,
        title=title or job_title(brief, fallback=f"delegation {task_id}"),
        persona=specialist, session_id=f"a2a-{conversation}", mode="background",
        status="queued", pid=0)
    row = get_specialist(ws, specialist)
    choice = _execution_choice(row or {}, request, provider, model, reasoning)
    progress_job(ws, task_id, turn_entry={
        "kind": "order", "session": origin_session, "round": rounds, "text": brief, "ts": time.time(),
        "model": choice.get("model") or choice.get("provider") or "",
        **({"picked": {"provider": choice.get("provider", ""), "model": model}} if provider or model else {})})
    if origin_session:
        from .a2a_room import record_team_spawn

        record_team_spawn(
            ws,
            parent_session_id=origin_session,
            child_session_id=f"a2a-{conversation}",
            task=brief[:500],
            task_id=task_id,
            mission_id=mission_id,
            specialist=specialist,
            origin_ws=origin_ws or ws,
        )

    def _job_blocked(summary: str) -> None:
        progress_job(ws, task_id, status="blocked", step_summary=summary,
                     error=summary)

    if row is None:
        summary = f"unknown specialist: {specialist}"
        _job_blocked(summary)
        _emit("delegation.blocked", ws_id, mission_id=mission_id,
              task_id=task_id, specialist=specialist,
              summary=summary)
        raise DelegationError(404, f"unknown specialist: {specialist}")
    if row.get("accepts_messages") is False or str(row.get("status") or "") == "paused":
        summary = f"specialist {specialist} is paused"
        _job_blocked(summary)
        _emit("delegation.blocked", ws_id, mission_id=mission_id,
              task_id=task_id, specialist=specialist,
              summary=summary)
        raise DelegationError(409, f"specialist {specialist} is paused")
    if mission_id:
        existing = mission_store.get_mission(conn, mission_id) or {}
        linked = any(
            str(link.get("kind") or "") == "task" and str(link.get("ref") or "") == task_id
            for link in existing.get("links") or []
        )
        if not linked:
            mission_store.add_link(conn, mission_id, kind="task", ref=task_id, actor="delegation")
        mission_store.add_participant(conn, mission_id, specialist, actor="delegation")

    # Scoped brief over the canonical signed a2a_msg lane. The payload
    # metadata carries the scoping ids; the body is the entire brief.
    try:
        msg = create_a2a_message(
            conn, ws,
            to_persona=specialist,
            from_persona=main_client_persona_id(ws),
            body=scoped_brief_text(
                brief, mission_id=mission_id, task_id=task_id,
                context="" if earlier or not mission_id else staff.topic_context(
                    conn, mission_id, task_id=task_id, jobs=open_jobs),
                learned=[] if earlier else staff.learned(ws, specialist)),
            kind="request",
            conversation_id=conversation,
            root_task_id=task_id,
            payload_metadata={
                "delegation": True,
                "mission_id": mission_id,
                "task_id": task_id,
                "privacy": "brief-only",
                **choice,
                **({"turn_mode": turn_mode} if turn_mode else {}),
            },
            now=now,
        )
    except A2AOperationError as exc:
        summary = f"a2a dispatch refused: {exc.message}"
        _job_blocked(summary)
        _emit("delegation.blocked", ws_id, mission_id=mission_id, task_id=task_id,
              specialist=specialist, summary=summary)
        raise DelegationError(exc.status, exc.message) from exc

    receipt = {
        "ok": True,
        "mission_id": mission_id,
        "task_id": task_id,
        "specialist": specialist,
        "message_id": str(msg.get("message_id") or ""),
        "workspace": ws_id,
        "job_id": task_id,
        "round": rounds,
    }
    if origin_session:
        job_results.remember_origin(ws, task_id, request)
    _emit("delegation.started", ws_id, mission_id=mission_id, task_id=task_id,
          specialist=specialist, summary=brief[:200], message_id=receipt["message_id"])

    if not supervise:
        return receipt

    envelope = msg.get("envelope") if isinstance(msg, dict) else None
    message_id = receipt["message_id"]
    production_executor = None
    if run_turn is None:
        # HTTP/operator supervision uses the same production loop-turn executor
        # as the detached harness supervisor. The signed claim lane must never
        # fork into two differently-prompted execution engines.
        from .a2a_dispatch import make_loop_turn_executor

        production_executor = make_loop_turn_executor(workspace=ws_id, timeout_sec=timeout_sec)

    def _run() -> None:
        # The signed A2A claim lifecycle is the single execution authority:
        # this thread never runs the brief itself — it invokes dispatch_one
        # exactly once (fenced: a lost race means the wake dispatcher owns
        # execution) and then watches the claim row until terminal.
        try:
            supervise_delegation(
                ws,
                message_id=message_id,
                mission_id=mission_id,
                task_id=task_id,
                specialist=specialist,
                task_brief=brief,
                envelope=envelope,
                executor=production_executor,
                run_turn=run_turn,
                workdir=workdir,
                timeout_sec=timeout_sec,
            )
        except Exception as exc:  # noqa: BLE001 - supervision must not kill the relay
            # Store/setup failures still produce the terminal lifecycle event;
            # distillation is best-effort because the store itself may be the
            # failure. The signed claim lane remains the authority.
            summary = str(exc)[:200] or "failed"
            _emit("delegation.failed", ws_id, mission_id=mission_id,
                  task_id=task_id, specialist=specialist, summary=summary,
                  message_id=message_id)
            try:
                from agents_store.db import connect as _connect

                from .store_domains import ensure_domains as _ensure

                fallback_conn = _connect(ws.dir / "store.db", check_same_thread=False)
                try:
                    _ensure(fallback_conn)
                    finalize_delegation(
                        fallback_conn, ws, mission_id=mission_id, task_id=task_id,
                        specialist=specialist, state="failed", reply=summary,
                        message_id=message_id)
                finally:
                    fallback_conn.close()
            except Exception:  # noqa: BLE001
                pass

    threading.Thread(target=_run, daemon=True, name=f"delegation-{task_id}").start()
    return receipt


def _instance_claimer_identity(identity: tuple[str, bytes, str]) -> tuple[str, bytes, str]:
    """Scope one device key to this exact supervisor instance.

    The key/DID remains the host device identity, but the claim's device-id
    field must distinguish concurrent supervisor processes. Otherwise two
    executors sharing the host key are both "the same claimer" at the store
    fence and can split a claim during the claim/running transition.
    """
    device_id, secret, did = identity
    clean = str(device_id or "").strip()
    if not clean or not secret:
        return "", secret, str(did or "")
    instance = f"{clean}:delegation-supervisor:{os.getpid()}:{uuid.uuid4().hex[:12]}"
    return instance, secret, str(did or "")


def _claimer_identity() -> tuple[str, bytes, str]:
    """Device key + host id for claim signing, same helpers as serve boot.

    Unavailable key material is not fatal: the wake dispatcher may still
    own execution, so supervision degrades to claim-watching.
    """
    try:
        from agents_keys.store import load as _load_key
        from agents_relay.devicekeys import DEVICE_KEY_SLUG, ensure_device_key
        from agents_workspace import Host

        ensure_device_key()
        key, device_did, _path = _load_key(DEVICE_KEY_SLUG)
        secret = key.encode() if hasattr(key, "encode") else bytes(key)
        return str(Host.from_env().host_id()), secret, str(device_did or "")
    except Exception:  # noqa: BLE001 - unsigned self-dispatch impossible; watch-only
        return "", b"", ""


_CLAIM_TERMINAL = {"done", "dead_letter", "invalid"}
_CLAIM_WATCH_POLL_SEC = 0.2
# Watch budget floor/margin — tests may shrink these; production keeps the
# lease-aware default so a slow specialist run is never given up early.
CLAIM_WATCH_MIN_SEC = 30
CLAIM_WATCH_MARGIN_SEC = 150  # lease ttl + slack


def _resolve_claim(conn, message_id: str, dispatch_result: dict, *,
                   timeout_sec: int = 3600) -> tuple[str, str]:
    """Map the dispatch/claim lifecycle onto one delegation outcome.

    ``done``/``failed``/``dead_letter`` from our own dispatch are terminal
    answers. ``lost_race``, ``paused``, ``watch`` or an error mean another
    claimer (the wake dispatcher) may own execution — watch the fenced
    claim row until it turns terminal or the watch deadline passes.
    """
    from . import a2a_dispatch as _disp

    status = str((dispatch_result or {}).get("status") or "")
    if status == "done":
        return "done", str(dispatch_result.get("result_msg_id") or "")
    if status in ("failed", "dead_letter"):
        return "failed", str(dispatch_result.get("result_msg_id") or "")
    if status in ("loop_guard", "invalid_claim", "error"):
        return "failed", ""

    deadline = time.time() + max(CLAIM_WATCH_MIN_SEC, int(timeout_sec)) + CLAIM_WATCH_MARGIN_SEC
    while time.time() < deadline:
        try:
            claim = _disp.get_a2a_claim(conn, message_id)
        except Exception:  # noqa: BLE001 - a transient read failure keeps watching
            claim = None
        state = str((claim or {}).get("state") or "")
        if state == "done":
            return "done", str((claim or {}).get("result_msg_id") or "")
        if state in ("failed", "dead_letter", "invalid"):
            return "failed", str((claim or {}).get("result_msg_id") or "")
        time.sleep(_CLAIM_WATCH_POLL_SEC)
    return "timeout", ""


def _reply_text(conn, result_msg_id: str) -> str:
    """Best-effort reply text of the specialist's signed reply message."""
    result_msg_id = str(result_msg_id or "").strip()
    if not result_msg_id:
        return ""
    try:
        from .a2a_ops import _msg_envelope

        env = _msg_envelope(conn, result_msg_id)
        return str(((env or {}).get("payload") or {}).get("text") or "")[:500]
    except Exception:  # noqa: BLE001 - summary is cosmetic, never gating
        return ""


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
            title=str(body.get("title") or ""),
            provider=str(body.get("provider") or ""),
            model=str(body.get("model") or ""),
            reasoning=str(body.get("reasoning") or ""),
            continue_task=str(body.get("continue_task") or ""),
            origin_session=str(body.get("origin_session") or body.get("session") or ""),
        )
    except DelegationError as exc:
        h.send_error(exc.status, exc.message)
        return True
    finally:
        if conn is not None:
            conn.close()
    h._write_json(receipt, 201)
    return True

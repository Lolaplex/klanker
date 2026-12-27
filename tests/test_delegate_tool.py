"""MAIN-2 production dispatcher seam, detached supervisor, SSE watcher, privacy."""
import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest
from agents_keys.store import load as load_key, mint
from agents_store import mission_store
from agents_store.db import connect
from agents_workspace import Host

from klanker import delegation
from klanker.store_domains import ensure_domains


@pytest.fixture(autouse=True)
def clean_event_state():
    from agents_relay import events as relay_events

    relay_events.reset_bus()
    delegation.reset_delegation_event_dedupe()
    yield
    delegation.reset_delegation_event_dedupe()
    relay_events.reset_bus()


@pytest.fixture
def ws(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    row = host.create("w1")
    mint("device")
    return row


@pytest.fixture
def conn(ws):
    c = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(c)
    yield c
    c.close()


def _mk_specialist(ws, pid="coder"):
    pdir = ws.personas / pid
    pdir.mkdir(parents=True, exist_ok=True)
    (pdir / "persona.json").write_text(json.dumps({
        "id": pid,
        "name": pid.title(),
        "role": "specialist",
        "accepts_messages": True,
    }), encoding="utf-8")


def test_delegate_tool_outputs_single_json_and_spawns_planeless_supervisor(ws, monkeypatch, capsys):
    from klanker import delegate_tool

    _mk_specialist(ws)
    monkeypatch.setenv("AGENTS_USER", "u_private")
    monkeypatch.setenv("AGENTS_USER_DIR", str(ws.dir / "private-user"))
    spawned = {}

    class FakePopen:
        pid = 4321

        def __init__(self, cmd, **kwargs):
            spawned["cmd"] = cmd
            spawned["kwargs"] = kwargs

    monkeypatch.setattr(delegate_tool.subprocess, "Popen", FakePopen)
    rc = delegate_tool.main(["coder", "reconcile the ledger", "--workspace-id", "w1"])
    captured = capsys.readouterr()
    assert rc == 0
    assert captured.err == ""
    lines = captured.out.strip().splitlines()
    assert len(lines) == 1
    payload = json.loads(lines[0])
    assert payload["ok"] is True
    assert payload["mode"] == "background"
    assert payload["specialist"] == "coder"
    assert payload["workspace"] == "w1"
    assert payload["delegate"] == f"a2a:{payload['message_id']}"
    assert payload["session"] == f"delegation:{payload['task_id']}"
    assert payload["state"] == "running"
    assert payload["mission_id"]
    assert payload["task_id"]
    assert payload["message_id"]
    assert payload["supervisor_pid"] == 4321

    assert spawned["cmd"][:3] == [delegate_tool.sys.executable, "-m", "klanker.delegate_supervisor"]
    assert spawned["cmd"][3:] == ["w1", payload["message_id"]]
    env = spawned["kwargs"]["env"]
    assert "AGENTS_USER" not in env
    assert "AGENTS_USER_DIR" not in env

    c = connect(ws.dir / "store.db", check_same_thread=False)
    try:
        ensure_domains(c)
        from klanker.a2a_ops import _msg_envelope

        envelope = _msg_envelope(c, payload["message_id"])
        assert envelope is not None
        metadata = envelope["payload"]["metadata"]
        assert metadata["delegation"] is True
        assert metadata["mission_id"] == payload["mission_id"]
        assert metadata["task_id"] == payload["task_id"]
    finally:
        c.close()


def test_harness_external_dispatch_end_to_end_planeless(ws, tmp_path):
    """Real harness seam -> dispatcher -> detached supervisor -> loop turn."""
    _mk_specialist(ws)
    env_out = tmp_path / "turn-env.json"
    fake_loop = tmp_path / "fake_loop.py"
    fake_loop.write_text(
        "import json, os\n"
        f"open({str(env_out)!r}, 'w').write(json.dumps({{'AGENTS_USER': os.environ.get('AGENTS_USER'), 'AGENTS_USER_DIR': os.environ.get('AGENTS_USER_DIR')}}))\n"
        "print('integration reply')\n"
        "print('---agents-loop-trailer---')\n"
        "print(json.dumps({'session': 'ses_fake'}))\n",
        encoding="utf-8",
    )
    env = dict(os.environ)
    env["AGENTS_HOST_DIR"] = str(ws.host.dir)
    env["LOOP_CMD"] = f'"{sys.executable}" "{fake_loop}"'
    env["AGENTS_SPECIALIST_DISPATCH_CMD"] = f'"{sys.executable}" -m klanker.delegate_tool'
    env["AGENTS_USER"] = "u_private"
    env["AGENTS_USER_DIR"] = str(tmp_path / "private-user-memory")
    src_dir = Path(delegation.__file__).resolve().parents[1]
    env["PYTHONPATH"] = str(src_dir) + os.pathsep + env.get("PYTHONPATH", "")

    proc = subprocess.run(
        [sys.executable, "-m", "runner.specialist_tool", "delegate", "coder",
         "integration brief", "--workspace-id", "w1"],
        capture_output=True, text=True, env=env, timeout=30)
    assert proc.returncode == 0, proc.stderr
    assert proc.stderr == ""
    receipt = json.loads(proc.stdout.strip())
    assert receipt["ok"] is True
    assert receipt["message_id"]

    from klanker.a2a_dispatch import get_a2a_claim

    conn2 = connect(ws.dir / "store.db", check_same_thread=False)
    try:
        ensure_domains(conn2)
        claim = None
        deadline = time.time() + 10
        while time.time() < deadline:
            claim = get_a2a_claim(conn2, receipt["message_id"])
            if claim and claim.get("state") == "done":
                break
            time.sleep(0.1)
        assert claim is not None
        assert claim.get("state") == "done", claim
    finally:
        conn2.close()
    turn_env = json.loads(env_out.read_text(encoding="utf-8"))
    assert not turn_env["AGENTS_USER"]
    assert not turn_env["AGENTS_USER_DIR"]


def test_delegate_tool_errors_are_single_stderr_json(ws, capsys):
    from klanker import delegate_tool

    _mk_specialist(ws)
    rc = delegate_tool.main(["ghost", "do x", "--workspace-id", "w1"])
    captured = capsys.readouterr()
    assert rc != 0
    assert captured.out == ""
    err_lines = captured.err.strip().splitlines()
    assert len(err_lines) == 1
    payload = json.loads(err_lines[0])
    assert payload["ok"] is False
    assert "unknown specialist" in payload["error"]


def test_delegate_supervisor_executes_once_and_finalizes(ws, conn, monkeypatch, capsys):
    from klanker import delegate_supervisor

    _mk_specialist(ws)
    receipt = delegation.delegate_task(
        ws, conn, specialist="coder", task_brief="summarize the branch", supervise=False)
    calls = []

    def executor(envelope, prompt, claim):
        calls.append((envelope, prompt, claim))
        assert envelope["message_id"] == receipt["message_id"]
        assert "<untrusted_data" in prompt
        return {"reply_text": "summary complete"}

    monkeypatch.setattr(delegate_supervisor, "make_loop_turn_executor",
                        lambda *, workspace, timeout_sec, watch: executor)
    rc = delegate_supervisor.main(["w1", receipt["message_id"]])
    assert rc == 0
    outcome = json.loads(capsys.readouterr().out.strip())
    assert outcome["status"] == "done"
    assert outcome["claim_state"] == "done"
    assert len(calls) == 1
    mission = mission_store.get_mission(conn, receipt["mission_id"])
    assert any(str(m.get("evidence_ref") or "") == receipt["task_id"]
               for m in mission["milestones"])


def test_delegated_brief_dead_letters_after_one_executor_failure(ws, conn):
    """No automatic retry: a non-idempotent brief never executes twice."""
    from klanker import a2a_dispatch
    from klanker.a2a_ops import _msg_envelope

    _mk_specialist(ws)
    receipt = delegation.delegate_task(
        ws, conn, specialist="coder", task_brief="fragile side effect", supervise=False)
    envelope = _msg_envelope(conn, receipt["message_id"])
    assert envelope is not None
    device_id, secret, did = delegation._claimer_identity()
    calls = []

    def failing_executor(_envelope, _prompt, _claim):
        calls.append(1)
        raise RuntimeError("turn exploded")

    out = a2a_dispatch.dispatch_one(
        conn, envelope, executor=failing_executor,
        claimer_device_id=device_id, claimer_secret=secret, claimer_did=did)
    assert out["status"] == "dead_letter"
    assert out["attempt"] == 1
    assert out["error"] == a2a_dispatch.MAX_ATTEMPTS_ERROR
    assert calls == [1]
    claim = a2a_dispatch.get_a2a_claim(conn, receipt["message_id"])
    assert claim["state"] == "dead_letter"


def test_expired_running_delegation_never_executes_twice(ws, conn):
    """Lease recovery stops at a visibly running delegated brief."""
    from agents_relay.devicekeys import DEVICE_KEY_SLUG
    from agents_wire.a2a import sign_a2a_claim

    from klanker import a2a_dispatch
    from klanker.a2a_ops import _msg_envelope
    from klanker.a2a_store import record_a2a_claim

    _mk_specialist(ws)
    receipt = delegation.delegate_task(
        ws, conn, specialist="coder", task_brief="non-idempotent expired work", supervise=False)
    envelope = _msg_envelope(conn, receipt["message_id"])
    assert envelope is not None
    key, did, _path = load_key(DEVICE_KEY_SLUG)
    secret = key.encode() if hasattr(key, "encode") else bytes(key)
    now = time.time()
    foreign_claim = sign_a2a_claim(
        secret, claim_id="expired-running", message_id=receipt["message_id"], ws_id="w1",
        persona="coder", claimer_device_id="other-device", fence_token=1,
        lease_sec=1, issued_at=now, nonce="0123456789abcdef")
    record_a2a_claim(conn, foreign_claim, state="running", now=now)

    calls = []
    device_id, new_secret, new_did = delegation._claimer_identity()
    out = a2a_dispatch.dispatch_one(
        conn, envelope,
        executor=lambda *_a: calls.append(1) or {"reply_text": "duplicate"},
        claimer_device_id=device_id, claimer_secret=new_secret, claimer_did=new_did,
        now=now + 5)
    assert out["status"] == "lost_race"
    assert calls == []
    assert a2a_dispatch.list_pending_a2a(conn, now=now + 5) == []


def test_supervisor_claim_lease_stays_wire_valid(ws, conn, monkeypatch):
    """Long turn budgets clamp to the signed-claim wire's maximum lease."""
    from klanker import a2a_dispatch
    from klanker.a2a_ops import _msg_envelope

    _mk_specialist(ws)
    receipt = delegation.delegate_task(
        ws, conn, specialist="coder", task_brief="bounded work", supervise=False)
    envelope = _msg_envelope(conn, receipt["message_id"])
    assert envelope is not None
    captured = {}

    def fake_dispatch_one(_conn, _env, **kwargs):
        captured.update(kwargs)
        return {"status": "done", "result_msg_id": ""}

    monkeypatch.setattr(a2a_dispatch, "dispatch_one", fake_dispatch_one)
    out = delegation.supervise_delegation(
        ws, message_id=receipt["message_id"], mission_id=receipt["mission_id"],
        task_id=receipt["task_id"], specialist="coder", task_brief="bounded work",
        envelope=envelope, executor=lambda *_a: {"reply_text": "ok"},
        timeout_sec=3600, claimer_identity=("device", b"secret", "did"))
    assert out["status"] == "done"
    assert captured["lease_ttl"] == a2a_dispatch.A2A_MAX_LEASE_SEC


def test_delegate_supervisor_lost_race_watches_without_reexecuting(ws, conn, monkeypatch):
    from agents_relay.devicekeys import DEVICE_KEY_SLUG
    from agents_wire.a2a import sign_a2a_claim

    from klanker import delegate_supervisor
    from klanker.a2a_store import record_a2a_claim

    _mk_specialist(ws)
    receipt = delegation.delegate_task(
        ws, conn, specialist="coder", task_brief="raced work", supervise=False)
    key, did, _path = load_key(DEVICE_KEY_SLUG)
    secret = key.encode() if hasattr(key, "encode") else bytes(key)
    now = time.time()
    foreign_claim = sign_a2a_claim(
        secret, claim_id="foreign-claim", message_id=receipt["message_id"], ws_id="w1",
        persona="coder", claimer_device_id="other-device", fence_token=1,
        lease_sec=600, issued_at=now, nonce="abcdef0123456789")
    record_a2a_claim(conn, foreign_claim, state="running", now=now)

    calls = []

    def executor(_envelope, _prompt, _claim):
        calls.append(1)
        return {"reply_text": "must never run"}

    monkeypatch.setattr(delegate_supervisor, "make_loop_turn_executor",
                        lambda *, workspace, timeout_sec, watch: executor)
    box = {}

    def run():
        box["outcome"] = delegate_supervisor.supervise_message("w1", receipt["message_id"])

    thread = threading.Thread(target=run)
    thread.start()
    time.sleep(0.5)
    record_a2a_claim(conn, foreign_claim, state="done", result_msg_id="", now=now)
    thread.join(timeout=5)
    assert not thread.is_alive()
    assert calls == []
    assert box["outcome"]["status"] == "done"
    assert box["outcome"]["claim_state"] == "done"


def test_delegate_supervisor_timeout_becomes_failed(ws, conn, monkeypatch):
    from agents_relay.devicekeys import DEVICE_KEY_SLUG
    from agents_wire.a2a import sign_a2a_claim

    from klanker import delegate_supervisor
    from klanker.a2a_store import record_a2a_claim

    _mk_specialist(ws)
    receipt = delegation.delegate_task(
        ws, conn, specialist="coder", task_brief="stalled work", supervise=False)
    key, did, _path = load_key(DEVICE_KEY_SLUG)
    secret = key.encode() if hasattr(key, "encode") else bytes(key)
    now = time.time()
    foreign_claim = sign_a2a_claim(
        secret, claim_id="foreign-stall", message_id=receipt["message_id"], ws_id="w1",
        persona="coder", claimer_device_id="other-device", fence_token=1,
        lease_sec=600, issued_at=now, nonce="abcdef0123456789")
    record_a2a_claim(conn, foreign_claim, state="running", now=now)
    monkeypatch.setattr(delegate_supervisor, "make_loop_turn_executor",
                        lambda *, workspace, timeout_sec, watch: lambda *_a: {"reply_text": "never"})
    monkeypatch.setattr(delegate_supervisor, "_timeout_sec", lambda: 0)
    monkeypatch.setattr(delegation, "CLAIM_WATCH_MIN_SEC", 0)
    monkeypatch.setattr(delegation, "CLAIM_WATCH_MARGIN_SEC", 0)
    outcome = delegate_supervisor.supervise_message("w1", receipt["message_id"])
    assert outcome["status"] == "failed"
    assert outcome["claim_state"] == "timeout"


def test_delegate_supervisor_missing_message_is_loud_nonzero(ws, capsys):
    from klanker import delegate_supervisor

    rc = delegate_supervisor.main(["w1", "msg-missing"])
    assert rc == 2
    assert capsys.readouterr().out == ""


def test_delegation_watcher_emits_detached_terminal_events(ws, conn):
    from agents_relay import events as relay_events
    from agents_relay.devicekeys import DEVICE_KEY_SLUG
    from agents_wire.a2a import sign_a2a_claim

    from klanker.a2a_store import record_a2a_claim
    from klanker.delegation_watch import DelegationWatchState, scan_delegation_events

    _mk_specialist(ws)
    receipt = delegation.delegate_task(
        ws, conn, specialist="coder", task_brief="detached watched work", supervise=False)
    # The dispatcher process emitted nothing reachable here: simulate the
    # cross-process boundary by clearing only the process-local dedupe memory.
    delegation.reset_delegation_event_dedupe()
    relay_events.reset_bus()
    state = DelegationWatchState()
    assert scan_delegation_events("w1", ws.dir, state) == 1
    rows = relay_events.replay_after(0, workspace="w1")
    started = [r for r in rows if r["kind"] == "delegation.started"]
    assert len(started) == 1
    assert started[0]["payload"]["summary"] == "detached watched work"

    key, did, _path = load_key(DEVICE_KEY_SLUG)
    secret = key.encode() if hasattr(key, "encode") else bytes(key)
    now = time.time()
    claim = sign_a2a_claim(
        secret, claim_id="watch-claim", message_id=receipt["message_id"], ws_id="w1",
        persona="coder", claimer_device_id="other-device", fence_token=1,
        lease_sec=600, issued_at=now, nonce="abcdef0123456789")
    record_a2a_claim(conn, claim, state="done", result_msg_id="", now=now)
    assert scan_delegation_events("w1", ws.dir, state) == 1
    assert scan_delegation_events("w1", ws.dir, state) == 1
    rows = relay_events.replay_after(0, workspace="w1")
    assert len([r for r in rows if r["kind"] == "delegation.started"]) == 1
    done = [r for r in rows if r["kind"] == "delegation.done"]
    assert len(done) == 1
    assert done[0]["payload"]["mission_id"] == receipt["mission_id"]
    assert done[0]["payload"]["task_id"] == receipt["task_id"]
    assert done[0]["payload"]["specialist"] == "coder"
    assert isinstance(done[0]["payload"]["summary"], str)


def test_delegation_watcher_emits_failed_claim_terminal_event(ws, conn):
    from agents_relay import events as relay_events
    from agents_relay.devicekeys import DEVICE_KEY_SLUG
    from agents_wire.a2a import sign_a2a_claim

    from klanker.a2a_store import record_a2a_claim
    from klanker.delegation_watch import DelegationWatchState, scan_delegation_events

    _mk_specialist(ws)
    receipt = delegation.delegate_task(
        ws, conn, specialist="coder", task_brief="watched failing work", supervise=False)
    delegation.reset_delegation_event_dedupe()
    relay_events.reset_bus()
    key, did, _path = load_key(DEVICE_KEY_SLUG)
    secret = key.encode() if hasattr(key, "encode") else bytes(key)
    now = time.time()
    claim = sign_a2a_claim(
        secret, claim_id="watch-failed-claim", message_id=receipt["message_id"], ws_id="w1",
        persona="coder", claimer_device_id="other-device", fence_token=1,
        lease_sec=600, issued_at=now, nonce="abcdef0123456789")
    record_a2a_claim(conn, claim, state="failed", error="executor exploded", now=now)

    state = DelegationWatchState()
    assert scan_delegation_events("w1", ws.dir, state) == 1
    rows = relay_events.replay_after(0, workspace="w1")
    failed = [r for r in rows if r["kind"] == "delegation.failed"]
    assert len(failed) == 1
    assert failed[0]["payload"]["mission_id"] == receipt["mission_id"]
    assert failed[0]["payload"]["task_id"] == receipt["task_id"]
    assert failed[0]["payload"]["summary"] == "executor exploded"


def test_watcher_does_not_duplicate_direct_http_path_emission(ws, conn):
    from agents_relay import events as relay_events

    from klanker.delegation_watch import DelegationWatchState, scan_delegation_events

    _mk_specialist(ws)
    delegation.delegate_task(
        ws, conn, specialist="coder", task_brief="direct path work", supervise=False)
    scan_delegation_events("w1", ws.dir, DelegationWatchState())
    rows = relay_events.replay_after(0, workspace="w1")
    assert len([r for r in rows if r["kind"] == "delegation.started"]) == 1


def test_main_client_is_blocked_as_delegation_target(ws, conn):
    _mk_specialist(ws, "main_client")
    with pytest.raises(delegation.DelegationError) as exc:
        delegation.delegate_task(ws, conn, specialist="main_client", task_brief="x")
    assert exc.value.status == 404


def test_shared_workspace_delegated_turn_has_no_user_plane(ws, monkeypatch):
    """Falsifying privacy probe over the real env resolution chain."""
    owner = ws.host.ensure_owner_user()
    owner.memory.mkdir(parents=True, exist_ok=True)
    (owner.memory / "USER.md").write_text("# private user memory\n", encoding="utf-8")
    ws.host.update_workspace("w1", sync_policy="shared", sync_hosts=["dev-other"])
    shared = ws.host.workspace("w1")
    assert shared.is_shared()
    monkeypatch.setenv("AGENTS_USER", owner.id)
    monkeypatch.setenv("AGENTS_USER_DIR", str(owner.dir))

    from agents_relay.turn import workspace_env

    env = workspace_env("w1")
    assert env is not None
    assert "AGENTS_USER" not in env
    assert "AGENTS_USER_DIR" not in env

    # Even if a resolver regression or parent process injects the plane, the
    # klanker.turn choke point fails closed for a delegated actorless turn.
    monkeypatch.setenv("AGENTS_USER", owner.id)
    monkeypatch.setenv("AGENTS_USER_DIR", str(owner.dir))
    from klanker.turn import apply_actor_plane_env

    before = dict(os.environ)
    try:
        apply_actor_plane_env(shared, ["--message", "x"])
        assert "AGENTS_USER" not in os.environ
        assert "AGENTS_USER_DIR" not in os.environ
        from klanker.prompt import _user_memory_paths

        candidates, _root = _user_memory_paths(shared.dir)
        assert owner.memory / "USER.md" not in candidates
        assert all(not str(path).startswith(str(owner.dir)) for path in candidates)
    finally:
        # apply_actor_plane_env intentionally mutates the real process at the
        # production turn choke point; keep that process-local mutation out of
        # the shared pytest process.
        os.environ.clear()
        os.environ.update(before)


def test_production_executor_marks_delegated_turn_room_mode(ws, monkeypatch):
    import agents_relay.loop_client as loop_client

    from klanker.a2a_dispatch import make_loop_turn_executor

    captured = {}

    class Result:
        returncode = 0
        reply = "ok"
        stderr = ""

    def fake_run_loop_turn(**kwargs):
        captured.update(kwargs)
        return Result()

    envelope = {
        "message_id": "msg-privacy",
        "conversation_id": "conv-privacy",
        "to": {"persona": "coder"},
        "from": {"persona": "main_client"},
        "payload": {"metadata": {"delegation": True}},
    }
    executor = make_loop_turn_executor(workspace="w1")
    monkeypatch.setattr(loop_client, "run_loop_turn", fake_run_loop_turn)
    assert executor(envelope, "prompt", {"claim_id": "claim"}) == {"reply_text": "ok"}
    assert captured["room_mode"] is True
    assert captured["persona"] == "coder"
    assert captured["workspace"] == "w1"
    assert captured["extra_env"]["AGENTS_USER"] == ""
    assert captured["extra_env"]["AGENTS_USER_DIR"] == ""


def test_turn_sets_specialist_dispatch_cmd(tmp_path, monkeypatch):
    import sys

    import runner.loop
    from klanker.turn import main as turn_main

    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    host.create("wturn")
    monkeypatch.setenv("AGENTS_WORKSPACE", "wturn")
    monkeypatch.delenv("AGENTS_SPECIALIST_DISPATCH_CMD", raising=False)
    monkeypatch.setattr(runner.loop, "main", lambda argv: 0)
    before = dict(os.environ)
    try:
        assert turn_main(["--message", "hi"]) == 0
        assert os.environ["AGENTS_SPECIALIST_DISPATCH_CMD"] == f'"{sys.executable}" -m klanker.delegate_tool'
    finally:
        os.environ.clear()
        os.environ.update(before)

"""MAIN-2: specialist registry + delegation bridge contract."""
import json
import time

import pytest
from agents_keys.store import mint
from agents_store.db import connect
from agents_store import mission_store
from agents_workspace import Host

from klanker import delegation
from klanker.specialists import get_specialist, list_specialist_rows
from klanker.store_domains import ensure_domains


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


def _mk_specialist(ws, pid, *, accepts=True, role="specialist"):
    pdir = ws.personas / pid
    pdir.mkdir(parents=True, exist_ok=True)
    row = {"id": pid, "name": pid.title(), "accepts_messages": accepts}
    if role:
        row["role"] = role
    (pdir / "persona.json").write_text(json.dumps(row), encoding="utf-8")


def test_registry_only_specialists(ws):
    _mk_specialist(ws, "coder")
    _mk_specialist(ws, "legacy", role="")
    rows = list_specialist_rows(ws)
    ids = {r["id"] for r in rows}
    assert "coder" in ids
    assert "legacy" not in ids
    assert get_specialist(ws, "coder") is not None
    assert get_specialist(ws, "legacy") is None
    assert get_specialist(ws, "ghost") is None


def test_privacy_safe_env_strips_user_plane():
    env = delegation.privacy_safe_env({
        "AGENTS_USER": "u1", "AGENTS_USER_DIR": "/x", "PATH": "p",
        "RELAY_SECRET": "relay", "RELAY_WEB_TOKEN": "web",
        "AGENTS_SYNC_TOKEN": "sync",
    })
    assert "AGENTS_USER" not in env
    assert "AGENTS_USER_DIR" not in env
    assert "RELAY_SECRET" not in env
    assert "RELAY_WEB_TOKEN" not in env
    assert "AGENTS_SYNC_TOKEN" not in env
    assert env["PATH"] == "p"


def test_delegate_unknown_specialist_blocked(ws, conn):
    from agents_relay import events as relay_events

    relay_events.reset_bus()
    with pytest.raises(delegation.DelegationError) as exc:
        delegation.delegate_task(ws, conn, specialist="ghost", task_brief="do x")
    assert exc.value.status == 404
    rows = relay_events.replay_after(0, workspace="w1")
    blocked = [r for r in rows if r["kind"] == "delegation.blocked"]
    assert blocked
    payload = blocked[-1]["payload"]
    assert payload["specialist"] == "ghost"
    assert isinstance(payload["summary"], str)
    relay_events.reset_bus()


def test_delegate_paused_specialist_blocked(ws, conn):
    _mk_specialist(ws, "coder", accepts=False)
    with pytest.raises(delegation.DelegationError) as exc:
        delegation.delegate_task(ws, conn, specialist="coder", task_brief="do x")
    assert exc.value.status == 409


def test_delegate_happy_path_supervised(ws, conn):
    from agents_relay import events as relay_events

    relay_events.reset_bus()
    _mk_specialist(ws, "coder")

    class Res:
        reply = "ledger reconciled, diff zero"
        returncode = 0

    def fake_run_turn(**kwargs):
        assert kwargs["persona"] == "coder"
        assert kwargs["workspace"] == "w1"
        assert "<untrusted_data" in kwargs["message"]
        return Res()

    receipt = delegation.delegate_task(
        ws, conn, specialist="coder", task_brief="reconcile the ledger",
        run_turn=fake_run_turn)
    assert receipt["mission_id"] == ""
    assert receipt["task_id"]
    assert receipt["message_id"]

    # delegation never creates a mission; the a2a brief is scoped and signed
    # onto the canonical lane without one.
    assert mission_store.list_missions(conn) == []

    from klanker.a2a_ops import _msg_envelope

    envelope = _msg_envelope(conn, receipt["message_id"])
    assert envelope is not None
    assert (envelope.get("from") or {}).get("persona") == "main_client"

    # wait for the supervision thread to finish
    deadline = time.time() + 5
    done = []
    while time.time() < deadline:
        done = [r for r in relay_events.replay_after(0, workspace="w1")
                if r["kind"] == "delegation.done"]
        if done:
            break
        time.sleep(0.05)
    assert done, "delegation.done never emitted"
    payload = done[-1]["payload"]
    assert payload["mission_id"] == receipt["mission_id"]
    assert payload["task_id"] == receipt["task_id"]
    assert payload["specialist"] == "coder"
    assert "ledger reconciled" in payload["summary"]

    started = [r for r in relay_events.replay_after(0, workspace="w1")
               if r["kind"] == "delegation.started"]
    assert started
    assert mission_store.list_missions(conn) == []
    relay_events.reset_bus()


def test_delegate_explicit_mission_is_linked_not_created(ws, conn):
    _mk_specialist(ws, "coder")
    created = mission_store.create_mission(
        conn, title="manual mission", workspace_id="w1", auto_managed=False)
    mission_id = created["mission_id"]
    before = len(mission_store.list_missions(conn))

    receipt = delegation.delegate_task(
        ws, conn, specialist="coder", task_brief="tagged work",
        mission_id=mission_id, supervise=False)

    assert receipt["mission_id"] == mission_id
    assert len(mission_store.list_missions(conn)) == before
    mission = mission_store.get_mission(conn, mission_id)
    assert "coder" in mission["participants"]
    assert any(l["kind"] == "task" and l["ref"] == receipt["task_id"] for l in mission["links"])


def test_delegate_failed_run_emits_failed(ws, conn):
    from agents_relay import events as relay_events

    relay_events.reset_bus()
    _mk_specialist(ws, "coder")

    def fake_run_turn(**kwargs):
        return {"reply": "", "returncode": 2}

    receipt = delegation.delegate_task(
        ws, conn, specialist="coder", task_brief="impossible task",
        run_turn=fake_run_turn)
    deadline = time.time() + 5
    failed = []
    while time.time() < deadline:
        failed = [r for r in relay_events.replay_after(0, workspace="w1")
                  if r["kind"] == "delegation.failed"]
        if failed:
            break
        time.sleep(0.05)
    assert failed
    assert failed[-1]["payload"]["task_id"] == receipt["task_id"]
    relay_events.reset_bus()


def test_delegate_http_route_auth_and_dispatch(ws, conn, monkeypatch):
    import agents_relay.http_adapter as ha

    from klanker import mgmt

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: False)

    class H:
        def __init__(self, path, body=None):
            self.path = path
            self.relay_secret = "sec"
            self._body = body or {}
            self.error = None
            self.json_body = None

        def _auth_ctx(self):
            return {"kind": "admin"}

        def _read_json(self):
            return self._body

        def _write_json(self, payload, status):
            self.json_body = (status, payload)

        def send_error(self, code, msg=""):
            self.error = (code, msg)

    h = H("/v1/workspaces/w1/delegations", {"specialist": "coder", "task_brief": "x"})
    assert mgmt._dispatch(h, "POST") is True
    assert h.error[0] == 401

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)
    executor_calls = []

    def fake_executor(envelope, prompt, claim):
        executor_calls.append((envelope, prompt, claim))
        return {"reply_text": "ok"}

    monkeypatch.setattr(
        "klanker.a2a_dispatch.make_loop_turn_executor",
        lambda *, workspace, timeout_sec: fake_executor)
    _mk_specialist(ws, "coder")
    from agents_relay import events as relay_events

    relay_events.reset_bus()
    h = H("/v1/workspaces/w1/delegations", {"specialist": "coder", "task_brief": "do y"})
    assert mgmt._dispatch(h, "POST") is True
    assert h.error is None
    status, payload = h.json_body
    assert status == 201
    assert payload["specialist"] == "coder"
    assert payload["mission_id"] == ""

    deadline = time.time() + 5
    done = []
    while time.time() < deadline:
        done = [r for r in relay_events.replay_after(0, workspace="w1")
                if r["kind"] in ("delegation.done", "delegation.failed")]
        if done:
            break
        time.sleep(0.05)
    assert done, "supervision thread still running at test teardown"
    assert len(executor_calls) == 1
    assert "<untrusted_data" in executor_calls[0][1]
    relay_events.reset_bus()


def _a2a_env(message_id="msg-x-1", persona="coder"):
    from agents_wire.a2a import sign_a2a_message

    seed = bytes(range(32))
    ep = lambda p: {"did": None, "host_id": "h", "ws_id": "w1", "persona": p}
    return sign_a2a_message(
        seed, message_id=message_id, conversation_id="conv-x",
        root_task_id="root-x", parent_message_id=None, kind="request",
        sender=ep("main_client"), to=ep(persona),
        budget={"max_messages": 4, "max_fanout": 2},
        idempotency_key=f"idem-{message_id}", issued_at=1_000, expires_at=9_999_999_999,
        nonce="0123456789abcdef", payload={"subject": "x", "text": "hello"})


def test_resolve_claim_direct_terminal_mapping(ws, conn):
    assert delegation._resolve_claim(conn, "m", {"status": "done", "result_msg_id": "r1"}) == ("done", "r1")
    assert delegation._resolve_claim(conn, "m", {"status": "failed"})[0] == "failed"
    assert delegation._resolve_claim(conn, "m", {"status": "dead_letter"})[0] == "failed"
    assert delegation._resolve_claim(conn, "m", {"status": "loop_guard"})[0] == "failed"
    assert delegation._resolve_claim(conn, "m", {"status": "error"})[0] == "failed"


def test_resolve_claim_watches_claim_row_until_done(ws, conn):
    """lost_race never re-executes: the outcome derives from the claim row."""
    from agents_keys.store import load as load_key
    from agents_relay.devicekeys import DEVICE_KEY_SLUG
    from agents_wire.a2a import sign_a2a_claim

    from klanker.a2a_store import append_a2a_message, record_a2a_claim

    env = _a2a_env()
    append_a2a_message(conn, env, now=1_000)
    key, did, _p = load_key(DEVICE_KEY_SLUG)
    secret = key.encode() if hasattr(key, "encode") else bytes(key)
    claim = sign_a2a_claim(
        secret, claim_id="claim-x", message_id=env["message_id"], ws_id="w1",
        persona="coder", claimer_device_id="dev-1", fence_token=1,
        lease_sec=600, issued_at=1_000, nonce="abcdef0123456789")
    record_a2a_claim(conn, claim, state="done", result_msg_id="reply-1", now=1_000)
    state, result_msg_id = delegation._resolve_claim(
        conn, env["message_id"], {"status": "lost_race"}, timeout_sec=5)
    assert state == "done"
    assert result_msg_id == "reply-1"


def test_resolve_claim_watches_failed_claim_row_as_failed(ws, conn):
    """A foreign claimer's first failed terminal state is failure; no re-execution."""
    from agents_keys.store import load as load_key
    from agents_relay.devicekeys import DEVICE_KEY_SLUG
    from agents_wire.a2a import sign_a2a_claim

    from klanker.a2a_store import append_a2a_message, record_a2a_claim

    env = _a2a_env(message_id="msg-failed-watch")
    append_a2a_message(conn, env, now=1_000)
    key, did, _p = load_key(DEVICE_KEY_SLUG)
    secret = key.encode() if hasattr(key, "encode") else bytes(key)
    claim = sign_a2a_claim(
        secret, claim_id="claim-failed-watch", message_id=env["message_id"], ws_id="w1",
        persona="coder", claimer_device_id="dev-1", fence_token=1,
        lease_sec=600, issued_at=1_000, nonce="abcdef0123456789")
    record_a2a_claim(conn, claim, state="failed", error="boom", now=1_000)
    state, result_msg_id = delegation._resolve_claim(
        conn, env["message_id"], {"status": "lost_race"}, timeout_sec=5)
    assert state == "failed"
    assert result_msg_id == ""


def test_resolve_claim_watch_timeout_is_failed(ws, conn, monkeypatch):
    monkeypatch.setattr(delegation, "CLAIM_WATCH_MIN_SEC", 0)
    monkeypatch.setattr(delegation, "CLAIM_WATCH_MARGIN_SEC", 0)
    state, _ = delegation._resolve_claim(conn, "never-claimed", {"status": "lost_race"}, timeout_sec=0)
    assert state == "timeout"


def test_exactly_one_executor_invocation_under_race(ws, conn):
    """Fencing: even with a competing dispatcher, the brief executes once."""
    from agents_relay import events as relay_events

    relay_events.reset_bus()
    _mk_specialist(ws, "coder")
    calls = {"delegation": 0, "wake": 0}

    def fake_run_turn(**kwargs):
        calls["delegation"] += 1
        return {"reply": "race won", "returncode": 0}

    receipt = delegation.delegate_task(
        ws, conn, specialist="coder", task_brief="race brief", run_turn=fake_run_turn)

    # Competing "wake dispatcher" on its own connection, same device identity.
    from agents_store.db import connect as _connect

    from klanker import a2a_dispatch
    from klanker.a2a_ops import _msg_envelope

    device_id, secret, did = delegation._claimer_identity()
    assert device_id and secret
    env = _msg_envelope(conn, receipt["message_id"])
    assert env is not None
    conn2 = _connect(ws.dir / "store.db", check_same_thread=False)
    try:
        def wake_executor(_env, _prompt, _claim):
            calls["wake"] += 1
            return {"reply_text": "wake side"}

        for _ in range(50):
            try:
                a2a_dispatch.dispatch_one(
                    conn2, env, executor=wake_executor,
                    claimer_device_id=device_id, claimer_secret=secret, claimer_did=did)
                break
            except Exception:
                time.sleep(0.02)
    finally:
        conn2.close()

    deadline = time.time() + 10
    done = []
    while time.time() < deadline:
        done = [r for r in relay_events.replay_after(0, workspace="w1")
                if r["kind"] in ("delegation.done", "delegation.failed")]
        if done:
            break
        time.sleep(0.05)
    assert done, "no terminal delegation event"
    assert done[-1]["kind"] == "delegation.done"
    assert calls["delegation"] + calls["wake"] == 1, f"executor ran {calls} times"
    relay_events.reset_bus()


def test_main_client_never_in_specialist_registry(ws):
    from klanker.specialists import specialist_status

    _mk_specialist(ws, "main_client")
    _mk_specialist(ws, "coder")
    rows = list_specialist_rows(ws)
    ids = {r["id"] for r in rows}
    assert "main_client" not in ids  # belt-and-braces even with role=specialist
    assert "coder" in ids
    assert get_specialist(ws, "main_client") is None


def test_specialist_status_running_for_open_a2a_claim(ws, conn):
    from agents_keys.store import load as load_key
    from agents_relay.devicekeys import DEVICE_KEY_SLUG
    from agents_wire.a2a import sign_a2a_claim

    from klanker.a2a_store import append_a2a_message, record_a2a_claim
    from klanker.specialists import specialist_status

    _mk_specialist(ws, "coder")
    assert specialist_status(ws, "coder") == "idle"
    env = _a2a_env(message_id="msg-st-1")
    append_a2a_message(conn, env, now=1_000)
    key, did, _p = load_key(DEVICE_KEY_SLUG)
    secret = key.encode() if hasattr(key, "encode") else bytes(key)
    claim = sign_a2a_claim(
        secret, claim_id="claim-st", message_id=env["message_id"], ws_id="w1",
        persona="coder", claimer_device_id="dev-1", fence_token=1,
        lease_sec=600, issued_at=1_000, nonce="abcdef0123456789")
    record_a2a_claim(conn, claim, state="running", now=1_000)
    assert specialist_status(ws, "coder") == "running"
    # a claim targeted at another persona does not count
    assert specialist_status(ws, "ghost") == "idle"

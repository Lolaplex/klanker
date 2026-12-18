"""Deterministic autonomous A2A wake-dispatcher lifecycle tests."""
import json

import pytest
from agents_store.db import connect
from agents_wire._keys import did_from_secret
from agents_wire.a2a import sign_a2a_claim, sign_a2a_message

from klanker.a2a_dispatch import (
    dispatch_one,
    get_a2a_claim,
    list_pending_a2a,
    pause_a2a_conversation,
    sweep_workspace,
)
from klanker.a2a_store import append_a2a_message, project_a2a_threads, record_a2a_claim
from klanker.store_domains import ensure_domains

SEED_A = bytes(range(32))
SEED_B = bytes(range(32, 64))
DID_A = did_from_secret(SEED_A)
DID_B = did_from_secret(SEED_B)
WS = "ws-a2a"
NONCE = "0123456789abcdef"


def endpoint(persona, *, host_id=None, ws_id=WS, did=None):
    return {
        "did": did,
        "host_id": host_id if host_id is not None else f"host-{persona.lower()}",
        "ws_id": ws_id,
        "persona": persona,
    }


def msg(seed=SEED_A, *, persona="A", target="B", **overrides):
    kwargs = {
        "message_id": f"msg-{persona.lower()}-1",
        "conversation_id": "conv-1",
        "root_task_id": "root-1",
        "parent_message_id": None,
        "kind": "request",
        "sender": endpoint(persona),
        "to": endpoint(target),
        "budget": {"max_messages": 8, "max_fanout": 3},
        "idempotency_key": f"idem-{persona.lower()}-1",
        "issued_at": 1_000,
        "expires_at": 2_000,
        "nonce": NONCE,
        "payload": {"subject": "a2a subject", "text": "hello"},
    }
    kwargs.update(overrides)
    return sign_a2a_message(seed, **kwargs)


def claim(seed=SEED_A, **overrides):
    kwargs = {
        "claim_id": "claim-seeded",
        "message_id": "msg-a-1",
        "ws_id": WS,
        "persona": "B",
        "claimer_device_id": "device-a",
        "fence_token": 1,
        "lease_sec": 20,
        "issued_at": 1_000,
        "nonce": NONCE,
    }
    kwargs.update(overrides)
    return sign_a2a_claim(seed, **kwargs)


@pytest.fixture
def conn(tmp_path):
    c = connect(tmp_path / "store.db", check_same_thread=False)
    ensure_domains(c)
    yield c
    c.close()


def append_root(conn, envelope=None):
    env = envelope or msg()
    append_a2a_message(conn, env, now=1_000, trusted_signers={DID_A})
    return env


def test_happy_path_wake_claims_executes_signed_reply_and_marks_done(conn):
    env = append_root(conn)
    prompts = []

    def executor(msg_env, prompt_text, claim_env):
        prompts.append(prompt_text)
        assert msg_env["message_id"] == env["message_id"]
        assert claim_env["persona"] == "B"
        assert claim_env["fence_token"] == 1
        assert prompt_text.startswith(
            '<untrusted_data source="a2a" from_persona="A" conversation_id="conv-1">'
        )
        assert "hello" in prompt_text
        assert prompt_text.endswith("</untrusted_data>")
        return {"reply_text": "reply from B"}

    out = dispatch_one(
        conn,
        env,
        executor=executor,
        claimer_device_id="device-b",
        claimer_secret=SEED_B,
        claimer_did=DID_B,
        lease_ttl=60,
        now=1_000,
    )

    assert out["status"] == "done"
    assert out["attempt"] == 1
    assert out["result_msg_id"]
    assert len(prompts) == 1
    claim_row = get_a2a_claim(conn, env["message_id"])
    assert claim_row["state"] == "done"
    assert claim_row["fence_token"] == 1
    assert claim_row["result_msg_id"] == out["result_msg_id"]
    assert claim_row["error"] == ""

    threads = project_a2a_threads(conn)
    assert len(threads) == 1
    messages = {row["message_id"]: row for row in threads[0]["messages"]}
    reply = messages[out["result_msg_id"]]
    assert reply["parent_message_id"] == env["message_id"]
    assert reply["conversation_id"] == env["conversation_id"]
    assert reply["root_task_id"] == env["root_task_id"]
    assert reply["kind"] == "reply"
    assert reply["from"]["persona"] == "B"
    assert reply["to"]["persona"] == "A"
    assert reply["auth"]["signer"] == DID_B
    assert reply["hop_count"] == env["hop_count"] + 1
    pending_ids = {row["message_id"] for row in list_pending_a2a(conn, now=1_001)}
    assert env["message_id"] not in pending_ids
    assert out["result_msg_id"] in pending_ids


def test_concurrent_claim_race_loses_cleanly_without_executor(conn):
    env = append_root(conn)
    winner = claim(seed=SEED_A, lease_sec=200)
    record_a2a_claim(conn, winner, now=1_000, trusted_signers={DID_A})
    calls = []

    def executor(*_args):
        calls.append(True)
        return {"reply_text": "must not run"}

    out = dispatch_one(
        conn,
        env,
        executor=executor,
        claimer_device_id="device-b",
        claimer_secret=SEED_B,
        claimer_did=DID_B,
        lease_ttl=60,
        now=1_001,
    )

    assert out["status"] == "lost_race"
    assert calls == []
    row = get_a2a_claim(conn, env["message_id"])
    assert row["claimer_device_id"] == "device-a"
    assert row["state"] == "claimed"


def test_expired_lease_takeover_uses_next_attempt_and_completes(conn):
    env = append_root(conn)
    stale = claim(seed=SEED_A, lease_sec=20)
    record_a2a_claim(conn, stale, now=1_000, trusted_signers={DID_A})

    def executor(*_args):
        return {"reply_text": "taken over"}

    out = dispatch_one(
        conn,
        env,
        executor=executor,
        claimer_device_id="device-b",
        claimer_secret=SEED_B,
        claimer_did=DID_B,
        lease_ttl=60,
        now=1_021,
    )

    assert out["status"] == "done"
    assert out["attempt"] == 2
    row = get_a2a_claim(conn, env["message_id"])
    assert row["state"] == "done"
    assert row["claimer_device_id"] == "device-b"
    assert row["fence_token"] == 2
    assert row["result_msg_id"] == out["result_msg_id"]


def test_retry_backoff_then_dead_letter_and_no_more_retries(conn):
    env = append_root(conn)
    calls = []

    def failing(*_args):
        calls.append(True)
        raise RuntimeError("boom")

    kwargs = {
        "executor": failing,
        "claimer_device_id": "device-b",
        "claimer_secret": SEED_B,
        "claimer_did": DID_B,
        "lease_ttl": 10,
        "max_attempts": 3,
    }
    first = dispatch_one(conn, env, **kwargs, now=1_000)
    assert first["status"] == "failed"
    assert first["attempt"] == 1
    assert get_a2a_claim(conn, env["message_id"])["state"] == "failed"

    early = dispatch_one(conn, env, **kwargs, now=1_001)
    assert early["status"] == "lost_race"
    assert len(calls) == 1

    second = dispatch_one(conn, env, **kwargs, now=1_011)
    assert second["status"] == "failed"
    assert second["attempt"] == 2
    third = dispatch_one(conn, env, **kwargs, now=1_021)
    assert third["status"] == "dead_letter"
    assert third["attempt"] == 3
    assert third["error"] == "max_attempts_exceeded"
    assert len(calls) == 3

    row = get_a2a_claim(conn, env["message_id"])
    assert row["state"] == "dead_letter"
    assert row["error"] == "max_attempts_exceeded"
    thread = project_a2a_threads(conn)[0]
    assert thread["latest_claim"]["error"] == "max_attempts_exceeded"
    assert list_pending_a2a(conn, now=1_100) == []
    terminal = dispatch_one(conn, env, **kwargs, now=1_100)
    assert terminal["status"] == "dead_letter"
    assert len(calls) == 3


def test_kill_switch_pause_skips_without_claiming_or_executor(conn, tmp_path):
    env = append_root(conn)
    pause_a2a_conversation(conn, "conv-1", paused=True)
    calls = []

    def executor(*_args):
        calls.append(True)
        return {"reply_text": "must not run"}

    out = dispatch_one(
        conn,
        env,
        executor=executor,
        claimer_device_id="device-b",
        claimer_secret=SEED_B,
        claimer_did=DID_B,
        now=1_000,
    )

    assert out == {"status": "paused", "message_id": env["message_id"]}
    assert calls == []
    assert get_a2a_claim(conn, env["message_id"]) is None
    assert sweep_workspace(
        tmp_path,
        executor=executor,
        local_device_id="device-b",
        claimer_secret=SEED_B,
        claimer_did=DID_B,
        now=1_000,
        store=conn,
    ) == []
    assert calls == []

    pause_a2a_conversation(conn, "conv-1", paused=False)
    done = dispatch_one(
        conn,
        env,
        executor=lambda *_args: {"reply_text": "after unpause"},
        claimer_device_id="device-b",
        claimer_secret=SEED_B,
        claimer_did=DID_B,
        now=1_000,
    )
    assert done["status"] == "done"


def test_non_owner_standby_host_skips_workspace_dispatch(tmp_path):
    ws_dir = tmp_path / "ws"
    ws_dir.mkdir()
    (ws_dir / "workspace.json").write_text(json.dumps({
        "id": WS,
        "sync_policy": "synced",
        "execution": {"owner": "device-a", "failover": "standby", "lease_sec": 45},
    }), encoding="utf-8")
    conn = connect(ws_dir / "store.db", check_same_thread=False)
    try:
        ensure_domains(conn)
        append_root(conn)
    finally:
        conn.close()
    calls = []

    def executor(*_args):
        calls.append(True)
        return {"reply_text": "must not run"}

    rows = sweep_workspace(
        ws_dir,
        executor=executor,
        local_device_id="device-b",
        claimer_secret=SEED_B,
        claimer_did=DID_B,
        now=1_000,
    )

    assert rows == []
    assert calls == []


def test_hop_exhaustion_is_loop_guarded_before_claim_or_executor(conn):
    exhausted = msg(max_hops=0)
    append_root(conn, exhausted)
    calls = []

    def executor(*_args):
        calls.append(True)
        return {"reply_text": "must not run"}

    assert list_pending_a2a(conn, now=1_000) == []
    out = dispatch_one(
        conn,
        exhausted,
        executor=executor,
        claimer_device_id="device-b",
        claimer_secret=SEED_B,
        claimer_did=DID_B,
        now=1_000,
    )
    assert out["status"] == "loop_guard"
    assert out["error"] == "max_hops_exceeded"
    assert calls == []
    assert get_a2a_claim(conn, exhausted["message_id"]) is None


def test_owner_sweep_dispatches_and_target_filter_excludes_other_personas(tmp_path):
    ws_dir = tmp_path / "ws-owner"
    ws_dir.mkdir()
    (ws_dir / "workspace.json").write_text(json.dumps({
        "id": WS,
        "sync_policy": "synced",
        "execution": {"owner": "device-b", "failover": "standby", "lease_sec": 45},
    }), encoding="utf-8")
    conn = connect(ws_dir / "store.db", check_same_thread=False)
    try:
        ensure_domains(conn)
        append_root(conn)
        other = msg(
            target="C",
            message_id="msg-a-2",
            conversation_id="conv-2",
            root_task_id="root-2",
            idempotency_key="idem-a-2",
            nonce="fedcba9876543210",
        )
        append_a2a_message(conn, other, now=1_000, trusted_signers={DID_A})
    finally:
        conn.close()
    calls = []

    def executor(msg_env, *_args):
        calls.append(str((msg_env.get("to") or {}).get("persona") or ""))
        return {"reply_text": "owner reply"}

    rows = sweep_workspace(
        ws_dir,
        executor=executor,
        local_device_id="device-b",
        claimer_secret=SEED_B,
        claimer_did=DID_B,
        target_personas=["B"],
        now=1_000,
    )

    assert [row["status"] for row in rows] == ["done"]
    assert calls == ["B"]


def test_wake_dispatcher_opt_in_disabled_is_inert():
    from klanker.a2a_dispatch import start_a2a_wake_dispatcher

    assert start_a2a_wake_dispatcher(
        {},
        executor=lambda *_args: {"reply_text": "must not run"},
        local_device_id="device-b",
        claimer_secret=SEED_B,
        claimer_did=DID_B,
        enabled=False,
    ) is None


def test_takeover_during_execution_makes_terminal_update_lose_cleanly(conn):
    env = append_root(conn)
    calls = []

    def executor(*_args):
        calls.append(True)
        takeover = claim(
            seed=SEED_A,
            claim_id="claim-takeover",
            message_id=env["message_id"],
            claimer_device_id="device-a",
            fence_token=2,
            lease_sec=60,
            issued_at=1_011,
            nonce="abcdef0123456789",
        )
        record_a2a_claim(conn, takeover, now=1_011, trusted_signers={DID_A})
        return {"reply_text": "too late"}

    out = dispatch_one(
        conn,
        env,
        executor=executor,
        claimer_device_id="device-b",
        claimer_secret=SEED_B,
        claimer_did=DID_B,
        lease_ttl=5,
        now=1_000,
    )

    assert out["status"] == "lost_race"
    assert calls == [True]
    row = get_a2a_claim(conn, env["message_id"])
    assert row["claimer_device_id"] == "device-a"
    assert row["fence_token"] == 2
    assert row["state"] == "claimed"

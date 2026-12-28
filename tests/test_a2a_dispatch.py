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


def test_another_computer_leaves_the_message_alone(tmp_path):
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


def test_sweep_dispatches_and_target_filter_excludes_other_personas(tmp_path):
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
        local_host_id="host-a",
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


def _dispatch(conn, env, executor, now=1_000):
    return dispatch_one(conn, env, executor=executor, claimer_device_id="device-b",
                        claimer_secret=SEED_B, claimer_did=DID_B, lease_ttl=60, now=now)


def test_two_agents_that_always_answer_stop_after_one_question_and_one_answer(conn):
    append_root(conn)
    turns = []

    def talkative(env, *_args):
        turns.append(str(env["to"]["persona"]))
        return {"reply_text": f"and what do you think? {len(turns)}"}

    for round_no in range(10):
        pending = list_pending_a2a(conn, now=1_000 + round_no)
        if not pending:
            break
        for env in pending:
            assert _dispatch(conn, env, talkative, now=1_000 + round_no)["status"] == "done"
    assert turns == ["B", "A"]


def test_expired_messages_wake_nobody(conn):
    env = append_root(conn)
    assert [row["message_id"] for row in list_pending_a2a(conn, now=1_999)] == [env["message_id"]]
    assert list_pending_a2a(conn, now=2_000) == []


def test_jobs_and_their_results_are_left_to_the_job(conn):
    payload = {"subject": "job", "text": "do it", "metadata": {"delegation": True}}
    env = append_root(conn, msg(payload=payload))
    assert list_pending_a2a(conn, now=1_000) == []
    out = _dispatch(conn, env, lambda *_a: {"reply_text": "done"})
    assert out["status"] == "done" and out["result_msg_id"]
    assert list_pending_a2a(conn, now=1_001) == []


def test_the_computer_where_a_message_was_written_answers_it(tmp_path):
    from klanker.a2a_dispatch import answered_here

    (tmp_path / "workspace.json").write_text(
        '{"id": "w", "sync_policy": "synced", "execution": {"owner": "switched-off"}}', encoding="utf-8")
    env = {"from": {"persona": "A", "host_id": "mac"}}
    assert answered_here(tmp_path, env, local_ids={"mac", ""})
    assert not answered_here(tmp_path, env, local_ids={"server"})
    assert not answered_here(tmp_path, {"from": {}}, local_ids={"mac"})


def test_a_long_answer_in_one_workspace_does_not_hold_up_another(monkeypatch):
    import threading

    from klanker import a2a_dispatch as mod

    release, quick = threading.Event(), threading.Event()

    def sweep(ws_dir, **_kwargs):
        if str(ws_dir) == "slow":
            release.wait(10)
        elif str(ws_dir) == "quick":
            quick.set()
        return []

    monkeypatch.setattr(mod, "sweep_workspace", sweep)
    handle = mod.start_a2a_wake_dispatcher(
        lambda: [("slow", "slow"), ("quick", "quick")], executor=lambda *_a: {},
        local_device_id="device-b", claimer_secret=SEED_B, claimer_did=DID_B)
    try:
        assert quick.wait(5)
    finally:
        release.set()
        handle.stop()


def test_an_agent_without_a_model_answers_with_the_one_the_owner_uses(tmp_path, monkeypatch):
    import agents_relay.loop_client as loop_client
    import agents_relay.providers_api as providers_api
    from agents_workspace import Host

    from klanker.a2a_dispatch import make_loop_turn_executor

    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    ws = Host.from_env().create("w1")
    for name, extra in (("plain", {}), ("own", {"provider": "p-own", "model": "m-own"})):
        folder = ws.personas / name
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "persona.json").write_text(json.dumps({"id": name, "name": name, **extra}), encoding="utf-8")
    monkeypatch.setattr(providers_api, "user_pick", lambda _user: {"provider": "p", "model": "m"})
    seen = {}

    class Result:
        returncode, reply, stderr = 0, "ok", ""

    def turn(**kwargs):
        seen[kwargs["persona"]] = (kwargs.get("provider"), kwargs.get("model"))
        return Result()

    monkeypatch.setattr(loop_client, "run_loop_turn", turn)
    for name in ("plain", "own"):
        make_loop_turn_executor(workspace="w1")(msg(target=name), "hi", {})
    assert seen == {"plain": ("p", "m"), "own": (None, None)}

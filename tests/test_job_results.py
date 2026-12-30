"""Jobs report back to the chat that ordered them; the lead loop has limits."""
import json
import time

import pytest
from agents_keys.store import mint
from agents_store import mission_store
from agents_store.db import connect
from agents_workspace import Host

from klanker import delegation, job_cmd, job_results, orchestrator_home, staff
from klanker.jobs import finish_job, supervisor_for
from klanker.store_domains import ensure_domains


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    row = Host.from_env()
    row.create("w1")
    mint("device")
    return row


@pytest.fixture
def ws(host):
    return host.workspace("w1")


@pytest.fixture
def conn(ws):
    c = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(c)
    yield c
    c.close()


def _turn(ws, session="ses_lead", text="build the importer", **extra):
    path = ws.relay_state / "runs" / f"run_{session}" / "request.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"session": session, "text": text, "workspace": "w1",
                                "provider": "p1", "model": "m1", "reasoning": "high",
                                "started_at": time.time(), **extra}), "utf-8")


def _order(ws, conn, specialist="helper", brief="do the parser", **kw):
    return delegation.delegate_task(ws, conn, specialist=specialist, task_brief=brief,
                                    supervise=False, origin_session="ses_lead", **kw)


def _metadata(conn, receipt):
    from klanker.a2a_ops import _msg_envelope

    return _msg_envelope(conn, receipt["message_id"])["payload"]


def test_all_results_come_back_in_one_turn_and_only_when_all_are_done(host, ws, conn):
    _turn(ws)
    one, two = _order(ws, conn), _order(ws, conn, "reviewer", "check it")
    sent = []
    send = lambda origin, text: sent.append((origin, text)) or 200  # noqa: E731
    delegation.finalize_delegation(conn, ws, mission_id=one["mission_id"], task_id=one["task_id"],
                                   specialist="helper", state="done", reply="parser ready")
    assert job_results.deliver_ready(host, send) == 0 and not sent
    delegation.finalize_delegation(conn, ws, mission_id=two["mission_id"], task_id=two["task_id"],
                                   specialist="reviewer", state="failed", reply="no access")
    assert job_results.deliver_ready(host, send) == 1
    origin, text = sent[0]
    assert origin["session"] == "ses_lead" and origin["model"] == "m1"
    assert text.startswith("[job-results] round 1")
    assert "parser ready" in text and "no access" in text
    assert job_results.deliver_ready(host, send) == 0, "a delivered result never comes twice"


def test_busy_chat_keeps_the_result_for_later(host, ws, conn):
    _turn(ws)
    job = _order(ws, conn)
    finish_job(ws, job["task_id"], status="done", step_summary="ok")
    assert job_results.deliver_ready(host, lambda *_a: 409) == 0
    assert job_results.deliver_ready(host, lambda *_a: 200) == 1


def test_stopped_jobs_do_not_wake_the_lead_and_dead_ones_do(host, ws, conn, monkeypatch):
    _turn(ws)
    job = _order(ws, conn)
    finish_job(ws, job["task_id"], status="canceled")
    assert job_results.deliver_ready(host, lambda *_a: pytest.fail("woken")) == 0
    dead = _order(ws, conn)
    monkeypatch.setattr(job_results, "_SPAWN_GRACE_SEC", 0)
    sent = []
    assert job_results.deliver_ready(host, lambda _o, text: sent.append(text) or 200) == 1
    assert "ended before it could report" in sent[0]
    assert supervisor_for(ws).get_run(dead["task_id"])["status"] == "failed"


def test_both_jobs_of_one_chat_share_its_ordering_chat(ws, conn):
    from klanker.jobs import origin_request_for

    _turn(ws)
    one, two = _order(ws, conn), _order(ws, conn, brief="something else entirely")
    assert one["mission_id"] == two["mission_id"] == ""
    assert mission_store.list_missions(conn) == []
    assert origin_request_for(ws, one["task_id"])["session"] == "ses_lead"
    assert origin_request_for(ws, two["task_id"])["session"] == "ses_lead"


def test_home_chat_job_never_creates_a_topic(ws, conn):
    home = orchestrator_home.home_session_id("u1")
    _turn(ws, session=home)
    job = delegation.delegate_task(ws, conn, specialist="helper", task_brief="x", supervise=False,
                                   origin_session=home)
    assert job["mission_id"] == ""
    assert mission_store.list_missions(conn) == []


def test_a_helper_keeps_its_model_when_the_person_writes_to_it(ws, conn, monkeypatch):
    from klanker import waiting
    from klanker.jobs import origin_request_for

    _turn(ws)
    plain, asked = _order(ws, conn), _order(ws, conn, provider="p3", model="big")
    for job in (plain, asked):
        delegation.finalize_delegation(conn, ws, mission_id="", task_id=job["task_id"],
                                       specialist="helper", state="done", reply="ready")
    # No turn of the chat runs any more; its last answer came from p1/m1.
    (ws.relay_state / "runs" / "run_ses_lead" / "request.json").unlink()
    monkeypatch.setattr(waiting, "_last_model", lambda ws, session: {"provider": "p1", "model": "m1"})
    more = _order(ws, conn, brief="shorter", continue_task=plain["task_id"])
    assert _metadata(conn, more)["metadata"]["model"] == "m1"
    assert origin_request_for(ws, more["task_id"])["model"] == "m1", "the chat goes on with its own model"
    more = _order(ws, conn, brief="shorter", continue_task=asked["task_id"])
    meta = _metadata(conn, more)["metadata"]
    assert (meta["provider"], meta["model"]) == ("p3", "big")


def test_model_comes_from_call_then_role_then_lead(ws, conn):
    _turn(ws)
    meta = _metadata(conn, _order(ws, conn))["metadata"]
    assert (meta["provider"], meta["model"], meta["reasoning"]) == ("p1", "m1", "high")
    path = ws.personas / "helper" / "persona.json"
    path.write_text(json.dumps({**json.loads(path.read_text()), "provider": "p2", "model": "m2"}))
    meta = _metadata(conn, _order(ws, conn))["metadata"]
    assert (meta["provider"], meta["model"]) == ("p2", "m2")
    meta = _metadata(conn, _order(ws, conn, model="m3", reasoning="low"))["metadata"]
    assert (meta["provider"], meta["model"], meta["reasoning"]) == ("p2", "m3", "low")


def test_next_round_keeps_the_conversation_and_is_limited(ws, conn, monkeypatch):
    _turn(ws)
    monkeypatch.setenv("KLANKER_MAX_JOB_ROUNDS", "2")
    first = _order(ws, conn)
    with pytest.raises(delegation.DelegationError, match="still running"):
        _order(ws, conn, continue_task=first["task_id"])
    finish_job(ws, first["task_id"], status="done")
    second = _order(ws, conn, "", "now the tests", continue_task=first["task_id"])
    rows = supervisor_for(ws)
    assert rows.get_run(second["task_id"])["session_id"] == rows.get_run(first["task_id"])["session_id"]
    assert second["mission_id"] == first["mission_id"] and second["round"] == 2
    finish_job(ws, second["task_id"], status="done")
    with pytest.raises(delegation.DelegationError, match="used up"):
        _order(ws, conn, continue_task=second["task_id"])
    with pytest.raises(delegation.DelegationError, match="belongs to"):
        _order(ws, conn, "reviewer", continue_task=first["task_id"])


def test_chat_and_round_limits_refuse_loudly(ws, conn, monkeypatch):
    _turn(ws)
    monkeypatch.setenv("KLANKER_MAX_CHAT_JOBS", "1")
    _order(ws, conn)
    with pytest.raises(delegation.DelegationError, match="already open"):
        _order(ws, conn)
    _turn(ws, text="[job-results] round 8\nx")
    with pytest.raises(delegation.DelegationError, match="without the user"):
        _order(ws, conn)


def test_open_job_limit_counts_each_ordering_chat(ws, conn, monkeypatch):
    monkeypatch.setenv("KLANKER_MAX_CHAT_JOBS", "1")
    _turn(ws, session="ses_one")
    delegation.delegate_task(ws, conn, specialist="helper", task_brief="first",
                             supervise=False, origin_session="ses_one")
    _turn(ws, session="ses_two")
    delegation.delegate_task(ws, conn, specialist="helper", task_brief="other chat",
                             supervise=False, origin_session="ses_two")
    with pytest.raises(delegation.DelegationError, match="jobs of this chat"):
        delegation.delegate_task(ws, conn, specialist="helper", task_brief="too much",
                                 supervise=False, origin_session="ses_one")


def test_role_learns_without_topic_context(ws, conn):
    _turn(ws)
    job = _order(ws, conn, title="Importer")
    delegation.finalize_delegation(conn, ws, mission_id=job["mission_id"], task_id=job["task_id"],
                                   specialist="helper", state="done",
                                   reply="done\nLEARNED: tests run with make check")
    row = supervisor_for(ws).get_run(job["task_id"])
    assert job_results.result_text(row) == "done"
    assert staff.learned(ws, "helper") == ["tests run with make check"]
    text = _metadata(conn, _order(ws, conn))["text"]
    assert "[topic]" not in text, text
    assert "tests run with make check" in text, text


def test_a_specialist_cannot_hand_out_work(ws, monkeypatch, capsys):
    from klanker import delegate_tool

    monkeypatch.setenv("AGENTS_JOB_TASK_ID", "task-1")
    assert delegate_tool.main(["helper", "x", "--workspace-id", "w1"]) != 0
    assert "does not hand out work" in "".join(capsys.readouterr())


def test_job_command_lists_shows_and_cancels(ws, conn):
    _turn(ws)
    job = _order(ws, conn)["task_id"]
    assert [row["job_id"] for row in job_cmd.run(ws, ["list"])["jobs"]] == [job]
    assert job_cmd.run(ws, ["cancel", job])["status"] == "canceled"
    with pytest.raises(SystemExit, match="already canceled"):
        job_cmd.run(ws, ["cancel", job])


def test_running_job_shows_its_step_question_and_tokens(ws, conn):
    from agents_relay.turn import SIDEBAND_PREFIX

    _turn(ws)
    job = _order(ws, conn)["task_id"]
    watch = delegation.JobWatch(ws, job)

    def line(**event):
        watch.on_status(SIDEBAND_PREFIX + json.dumps(event))

    line(type="usage", tokens_in=10, tokens_out=5)
    line(type="tool_start", tool="call_job", args_preview=json.dumps(
        {"name": "persona.ask", "arguments": {"to": "reviewer", "prompt": "which port?"}}))
    watch.on_status("plain noise")
    row = supervisor_for(ws).get_run(job)
    assert watch.tokens == 15 and row["step_summary"] == "persona.ask"
    assert (row["turns"][-1]["to"], row["turns"][-1]["text"]) == ("reviewer", "which port?")


def test_built_in_roles_come_once(ws):
    staff.introduce(ws)
    path = ws.personas / "reviewer" / "persona.json"
    assert path.is_file()
    path.unlink()
    staff.introduce(ws)
    assert not path.exists(), "a deleted role stays deleted"


def test_helpers_run_on_the_model_a_person_set_for_them(host, ws, conn, monkeypatch):
    from agents_relay import providers_api

    user = providers_api.resolve_pick_user("")
    _turn(ws, user_id=user)
    assert _metadata(conn, _order(ws, conn))["metadata"]["model"] == "m1"
    providers_api.set_user_pick(providers_api.helper_key(user), "p2", "small", options={"reasoning": "low"})
    job = _order(ws, conn, brief="something else")
    sent = _metadata(conn, job)["metadata"]
    assert (sent["provider"], sent["model"], sent["reasoning"]) == ("p2", "small", "low")
    order = supervisor_for(ws).get_run(job["task_id"])["turns"][0]
    assert order["model"] == "small", "the job says what it runs on"
    asked = _order(ws, conn, brief="a hard one", provider="p3", model="big")
    assert _metadata(conn, asked)["metadata"]["model"] == "big", "the call wins"
    providers_api.set_user_pick(providers_api.helper_key(user), "acp.devin", "swe", options={
        "thought_level": "high", "speed": "standard"})
    sent = _metadata(conn, _order(ws, conn, brief="and another"))["metadata"]
    assert (sent["provider"], sent["thought_level"], sent["speed"]) == ("acp.devin", "high", "standard")


def test_a_newer_wording_reaches_a_role_nobody_changed(ws):
    staff.introduce(ws)
    path = ws.personas / "reviewer" / "persona.json"
    row = json.loads(path.read_text())
    for text, wanted in ((staff._OLD_REVIEWER, staff.BUILTIN["reviewer"][1]), ("my own rules", "my own rules")):
        path.write_text(json.dumps({**row, "system_append": text}))
        (ws.personas / ".staff").write_text("")
        staff.introduce(ws)
        assert json.loads(path.read_text())["system_append"] == wanted

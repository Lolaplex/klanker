"""Tell me when this changes: a routine that runs only after a change."""
from __future__ import annotations

import os

import pytest
from agents_workspace import Host

from klanker import routine, watch


@pytest.fixture
def ws(tmp_path, monkeypatch):
    (tmp_path / "host").mkdir()
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setenv("AGENTS_WORKSPACE", "w")
    monkeypatch.setattr(routine, "execution_owner_allows", lambda _ws: True)
    host = Host.from_env()
    host.create("w", label="w")
    space = host.workspace("w")
    space.workdir.mkdir(parents=True, exist_ok=True)
    return space


class Runs:
    """Stands for the model: keeps the prompts and gives set answers."""

    def __init__(self) -> None:
        self.prompts: list[str] = []
        self.answer = (0, "The price fell.")
        self.told: list[str] = []

    def tick(self, name, ws):
        job = routine.load_routine(name, ws)
        return routine.perform_routine(
            job, turn=self._turn, deliver=lambda _user, text: self.told.append(text),
            force=True, under_harness=True, workspace=ws)

    def _turn(self, job):
        self.prompts.append(job["prompt"])
        return self.answer


def test_one_message_per_real_change(ws):
    page = ws.workdir / "price.txt"
    page.write_bytes(b"Lamp\r\n20 EUR\r\n")
    row = routine.add_routine(name="lamp", prompt="only the price", user="web", ws=ws, watch="price.txt", session="ses_1")
    assert (row["cron"], row["session"], row["one_shot"]) == (watch.DEFAULT_CRON, "ses_1", False)
    runs = Runs()
    assert runs.tick("lamp", ws)["status"] == "SUCCESS"
    assert not runs.prompts and not runs.told

    page.write_bytes(b"Lamp\r\n15 EUR\r\n")
    runs.tick("lamp", ws)
    assert len(runs.prompts) == 1 and runs.told == ["The price fell."]
    assert "-20 EUR" in runs.prompts[0] and "+15 EUR" in runs.prompts[0] and "only the price" in runs.prompts[0]
    runs.tick("lamp", ws)
    assert len(runs.prompts) == 1


def test_a_failed_run_sees_the_change_again_and_silence_counts_as_done(ws):
    page = ws.workdir / "a.txt"
    page.write_text("one")
    routine.add_routine(name="a", user="web", ws=ws, watch="a.txt")
    runs = Runs()
    page.write_text("two")
    runs.answer = (1, "model down")
    runs.tick("a", ws)
    runs.answer = (0, "NO_UPDATE")
    runs.tick("a", ws)
    runs.tick("a", ws)
    assert len(runs.prompts) == 2 and not runs.told


def test_a_wrong_target_fails_when_it_is_added(ws, tmp_path):
    (tmp_path / "secret").write_text("x")
    for target in (str(tmp_path / "secret"), "../../../secret", "ftp://example.com/x", "http://127.0.0.1:1/", "http://localhost/",
                   "http://169.254.169.254/latest", "http://[::1]/", "http://user:pw@example.com/"):
        with pytest.raises(watch.WatchError):
            routine.add_routine(name="bad", user="web", ws=ws, watch=target)
    assert not (ws.schedules / "bad.json").exists()


def test_a_file_is_only_watched_where_the_schedules_run(ws, monkeypatch):
    (ws.workdir / "a.txt").write_text("one")
    monkeypatch.setattr(routine, "execution_owner_allows", lambda _ws: False)
    monkeypatch.setattr(watch, "_get", lambda url: ("one", "text/plain"))
    with pytest.raises(ValueError, match="does not see this file"):
        routine.add_routine(name="a", user="web", ws=ws, watch="a.txt")
    assert routine.add_routine(name="b", user="web", ws=ws, watch="https://example.com")["watch"]


def test_removing_a_watch_forgets_what_it_saw(ws):
    (ws.workdir / "a.txt").write_text("one")
    routine.add_routine(name="a", user="web", ws=ws, watch="a.txt")
    seen = ws.dir / "routine-runs" / "watch" / "a.txt"
    assert seen.exists() and routine.remove_routine("a", ws) and not seen.exists()


def test_a_redirect_into_this_network_is_refused(monkeypatch):
    seen = []

    def public(host, port):
        seen.append(host)
        if host != "example.com":
            raise watch.WatchError("a watch reads public web pages, not addresses of this network")
        return "192.0.2.1"

    class Answer:
        status = 302

        def getheader(self, name):
            return "http://10.0.0.1/admin" if name == "Location" else ""

    monkeypatch.setattr(watch, "_public_address", public)
    monkeypatch.setattr(watch.socket, "create_connection", lambda *a, **k: None)
    monkeypatch.setattr(watch.http.client.HTTPConnection, "request", lambda *a, **k: None)
    monkeypatch.setattr(watch.http.client.HTTPConnection, "getresponse", lambda self: Answer())
    monkeypatch.setattr(watch.http.client.HTTPConnection, "close", lambda self: None)
    with pytest.raises(watch.WatchError):
        watch._get("http://example.com/")
    assert seen == ["example.com", "10.0.0.1"]


def test_only_the_readable_text_of_a_page_counts(ws, monkeypatch):
    page = "<html><style>a{}</style><h1>News &amp; more</h1><script>token=%s</script><p>One</p></html>"
    monkeypatch.setattr(watch, "_get", lambda url: (page % "abc", "text/html; charset=utf-8"))
    first = watch.read_target("https://example.com", ws)
    monkeypatch.setattr(watch, "_get", lambda url: (page % "xyz", "text/html"))
    assert first == watch.read_target("https://example.com", ws) == "News & more\nOne"


def test_an_unreadable_target_is_reported_once_after_a_day(ws, monkeypatch):
    (ws.workdir / "a.txt").write_text("one")
    routine.add_routine(name="a", user="web", ws=ws, watch="a.txt")
    told = []
    monkeypatch.setattr(routine, "_emit_routine_failure", lambda job, text, *rest: told.append(text))

    def broken(target, space):
        raise watch.WatchError("the page answered 404")

    monkeypatch.setattr(watch, "read_target", broken)
    runs = Runs()
    assert runs.tick("a", ws)["status"] == "SUCCESS"
    assert not told
    mark = ws.dir / "routine-runs" / "watch" / "a.error"
    os.utime(mark, (1, 1))
    runs.tick("a", ws)
    runs.tick("a", ws)
    assert len(told) == 1 and "404" in told[0] and not runs.prompts


def test_the_address_reaches_the_command(ws):
    from klanker.shim import extend_schedule_argv

    out = extend_schedule_argv(["--user", "web"], {"arguments": {"watch": "https://example.com"}})
    assert out[out.index("--watch") + 1] == "https://example.com" and "--timeout" in out


def test_a_scheduled_run_uses_the_model_of_the_chat_that_asked(ws, monkeypatch, capsys):
    import agents_workspace.runtime as runtime
    from klanker import remind

    monkeypatch.setenv("LLM_PROVIDER", "some.provider")
    monkeypatch.setenv("LLM_MODEL", "some-model")
    monkeypatch.setenv("AGENTS_SESSION_ID", "ses_chat")
    monkeypatch.setattr(watch, "_get", lambda url: ("one", "text/plain"))
    assert remind.main(["add", "--name", "m", "--user", "web", "--watch", "https://example.com"]) == 0
    capsys.readouterr()
    commands = []

    class Done:
        returncode, stdout = 0, ""

    monkeypatch.setattr(runtime, "run", lambda _ws, cmd, env, **_kw: commands.append(cmd) or Done())
    routine.default_turn(routine.load_routine("m", ws), ws)
    line = " ".join(commands[0])
    assert "--provider some.provider" in line and "--model some-model" in line and "--session ses_chat" in line


def test_a_run_without_a_chat_gets_a_session_the_history_accepts(ws):
    from agents_traces.identity import IdentityStore

    job = routine.add_routine(name="tea", prompt="tea", user="web", cron="* * * * *", ws=ws)
    kept = IdentityStore(workspace=ws).resolve(channel="local", user="web", session=job["session"])
    assert kept.session.id == job["session"]


def test_a_run_without_a_chat_uses_the_model_chosen_in_the_app(ws, monkeypatch):
    import agents_workspace.runtime as runtime
    from runner.model import use

    use("openai", "picked-model", workspace=ws)
    commands = []

    class Done:
        returncode, stdout, stderr = 0, "", ""

    monkeypatch.setenv("LOOP_PROVIDER", "openai.default")
    monkeypatch.setattr(runtime, "run", lambda _ws, cmd, env, **_kw: commands.append(cmd) or Done())
    job = routine.add_routine(name="tea", prompt="tea", user="web", cron="* * * * *", ws=ws)
    routine.default_turn(job, ws)
    line = " ".join(commands[0])
    assert "--provider openai " in line and "--model picked-model" in line


def test_an_external_agent_can_run_a_reminder(ws, monkeypatch):
    import agents_relay.turn as relay_turn

    asked = {}

    def run(**kwargs):
        asked.update(kwargs)
        return relay_turn.LoopTurnResult(
            reply="done", session="", user_id="", alias="", returncode=0, stderr="", reactions=())

    monkeypatch.setattr(relay_turn, "run_loop_turn", run)
    job = routine.add_routine(
        name="tea", prompt="make tea", user="web", cron="* * * * *", ws=ws, provider="acp.some", model="m")
    assert routine.default_turn(job, ws) == (0, "done")
    assert (asked["provider"], asked["model"], asked["message"]) == ("acp.some", "m", "make tea")
    assert asked["workspace"] == ws.id and asked["session"] == job["session"]


def test_a_failed_run_says_why(ws, monkeypatch):
    import agents_workspace.runtime as runtime

    class Broken:
        returncode, stdout = 1, ""
        stderr = "Traceback (most recent call last):\nValueError: no such model\n"

    monkeypatch.setattr(runtime, "run", lambda *_a, **_kw: Broken())
    job = routine.add_routine(name="tea", prompt="tea", user="web", cron="* * * * *", ws=ws)
    result = routine.perform_routine(dict(job), force=True, workspace=ws)
    assert result["status"] == "failed"
    assert result["reply"] == "ValueError: no such model"
    from pathlib import Path

    assert "no such model" in Path(result["artifact"]).read_text(encoding="utf-8")


def test_the_answer_says_when_another_computer_must_be_on(ws, monkeypatch, capsys):
    from klanker import remind

    args = ["add", "--at", "+10m", "--text", "tea", "--user", "web"]
    assert remind.main(args) == 0 and '"note"' not in capsys.readouterr().out
    monkeypatch.setattr(routine, "execution_owner_allows", lambda _ws: False)
    assert remind.main(args) == 0 and "another of their computers" in capsys.readouterr().out

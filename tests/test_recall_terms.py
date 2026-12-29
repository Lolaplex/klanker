"""What Klanker remembers by itself before a turn."""
import json
import time

import pytest
from agents_workspace import Host
from runner.recall import RecallRequest

from klanker import recall, side_model


@pytest.fixture
def memory(tmp_path, monkeypatch):
    host = Host(dir=tmp_path / "host")
    host.dir.mkdir()
    ws = host.create("demo")
    clone = tmp_path / "shop"
    notes = clone / ".agents" / "memory" / "notes"
    notes.mkdir(parents=True)
    (notes / "deploy.md").write_text("# Deploy\n\nThe liability insurance is with Acme.\n", encoding="utf-8")
    for name in ("AGENTS_MEMORY_PATH", "AGENTS_RECALL_MODEL", "AGENTS_USER", "AGENTS_USER_DIR"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host.dir))
    monkeypatch.setenv("AGENTS_WORKSPACE", ws.id)
    from agents_memory import store

    table = "| slug | path | role | stack | status |\n|---|---|---|---|---|\n" f"| shop | `{clone}` | r | py | active |\n"
    store.memory_store().memory.mkdir(parents=True, exist_ok=True)
    (store.memory_store().memory / "PROJECTS.md").write_text("# Projects\n\n" + table, encoding="utf-8")
    store.clear_memory_cache()
    return ws


def ask(text: str) -> list[str]:
    return [hit["text"] for hit in recall.remember(RecallRequest(query=text, limit=5))]


def test_other_words_and_other_projects_are_found(memory, monkeypatch):
    monkeypatch.setattr(side_model, "ask", lambda *_a, **_k: "Haftpflicht, liability insurance")
    assert any("Acme" in text for text in ask("wo bin ich haftpflichtversichert"))


def test_small_talk_finds_nothing(memory, monkeypatch):
    monkeypatch.setattr(side_model, "ask", lambda *_a, **_k: "NONE")
    assert ask("the insurance made me laugh today") == []


def test_a_word_or_two_ask_no_model(memory, monkeypatch):
    def never(*_a, **_k):
        raise AssertionError("asked a model")

    monkeypatch.setattr(side_model, "ask", never)
    assert ask("ja bitte") == []


@pytest.mark.parametrize("answer", ["slow", "broken"])
def test_the_turn_does_not_wait_for_a_slow_or_broken_model(memory, monkeypatch, answer):
    def ask_model(*_a, **_k):
        if answer == "broken":
            raise RuntimeError("down")
        time.sleep(5)

    monkeypatch.setattr(recall, "WAIT_S", 0.1)
    monkeypatch.setattr(side_model, "ask", ask_model)
    started = time.monotonic()
    assert ask("where is the liability insurance") == []
    assert time.monotonic() - started < 2


def test_the_model_can_be_chosen(memory, monkeypatch):
    used = []
    monkeypatch.setattr(side_model, "ask", lambda *_a, **k: used.append((k["provider"], k["model"])) or "NONE")
    monkeypatch.setenv("AGENTS_TURN_PROVIDER", "chat-provider")
    monkeypatch.setenv("AGENTS_TURN_MODEL", "big")
    ask("where is the liability insurance")
    memory.config.write_text(json.dumps({"recall": {"model": "small", "provider": "cheap"}}), encoding="utf-8")
    ask("where is the liability insurance")
    assert used == [("chat-provider", "big"), ("cheap", "small")]

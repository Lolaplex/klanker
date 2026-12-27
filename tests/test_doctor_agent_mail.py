"""The doctor names agent messages that nobody will answer."""
import pytest

pytest.importorskip("agents_store")

from agents_store.db import connect
from agents_workspace import Host

from klanker import a2a_dispatch, doctor


def test_waiting_mail_is_a_warning_while_answers_are_off(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.delenv("KLANKER_A2A_DISPATCH", raising=False)
    connect(Host.from_env().create("w1").store_db).close()
    assert doctor._check_a2a_dispatch().status == "pass"

    monkeypatch.setattr(a2a_dispatch, "list_pending_a2a", lambda _conn: [{}, {}])
    check = doctor._check_a2a_dispatch()
    assert check.status == "warn"
    assert "2 message" in check.detail

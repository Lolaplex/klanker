"""RunSupervisor completion wiring for kernel-backed legacy turns, and the
interactive-row exclusion on the workspace jobs surface."""
from __future__ import annotations

import threading
from types import SimpleNamespace

import pytest

from klanker.legacy_turns import _finalize_kernel_run
from klanker.mgmt import _supervised_workspace_jobs


class _FakeJournal:
    def __init__(self, seq: int = 0, *, raises: bool = False):
        self._seq = seq
        self._raises = raises

    def latest_seq(self, run_id: str) -> int:
        if self._raises:
            raise RuntimeError("journal exploded")
        return self._seq


class _FakeSupervisor:
    def __init__(self):
        self.calls: list[dict] = []

    def mark_finished(self, run, *, status, exit_code, last_seq):
        self.calls.append(
            {"run": run, "status": status, "exit_code": exit_code, "last_seq": last_seq}
        )


def _entry(supervisor=None, journal=None) -> dict:
    return {
        "cond": threading.Condition(),
        "cancel": threading.Event(),
        "supervisor": supervisor,
        "journal": journal,
    }


@pytest.mark.parametrize(
    "status,exit_code",
    [("done", 0), ("canceled", 1), ("failed", 1)],
)
def test_finalize_kernel_run_marks_supervisor(status, exit_code):
    supervisor = _FakeSupervisor()
    entry = _entry(supervisor=supervisor, journal=_FakeJournal(seq=7))
    _finalize_kernel_run("run-1", entry, status=status)
    assert len(supervisor.calls) == 1
    call = supervisor.calls[0]
    assert call["run"] == "run-1"
    assert call["status"] == status
    assert call["exit_code"] == exit_code
    assert call["last_seq"] == 7


def test_finalize_kernel_run_defaults_to_done():
    supervisor = _FakeSupervisor()
    entry = _entry(supervisor=supervisor, journal=_FakeJournal(seq=3))
    _finalize_kernel_run("run-2", entry)
    assert supervisor.calls[0]["status"] == "done"
    assert supervisor.calls[0]["exit_code"] == 0


def test_finalize_kernel_run_journal_failure_falls_back_to_zero():
    supervisor = _FakeSupervisor()
    entry = _entry(supervisor=supervisor, journal=_FakeJournal(raises=True))
    _finalize_kernel_run("run-3", entry, status="failed")
    assert supervisor.calls[0]["last_seq"] == 0


def test_finalize_kernel_run_without_journal_uses_zero():
    supervisor = _FakeSupervisor()
    entry = _entry(supervisor=supervisor, journal=None)
    _finalize_kernel_run("run-4", entry, status="done")
    assert supervisor.calls[0]["last_seq"] == 0


def test_finalize_kernel_run_supervisor_failure_does_not_raise():
    class _Boom:
        def mark_finished(self, *a, **k):
            raise RuntimeError("nope")

    entry = _entry(supervisor=_Boom(), journal=_FakeJournal(seq=1))
    _finalize_kernel_run("run-5", entry, status="done")  # must not raise
    assert entry["done"] is True


def test_finalize_kernel_run_without_supervisor_is_noop():
    entry = _entry(supervisor=None, journal=None)
    _finalize_kernel_run("run-6", entry, status="done")
    assert entry["done"] is True


# --- _supervised_workspace_jobs interactive filtering -----------------------


def _ws(tmp_path, ws_id: str = "ws-jobs"):
    return SimpleNamespace(relay_state=tmp_path, id=ws_id)


def _register(runs_dir, ws_id: str, run_id: str, **kwargs) -> None:
    from agents_relay.run_supervisor import RunSupervisor

    supervisor = RunSupervisor(runs_dir)
    supervisor.register(run_id, pid=99999999, ws_id=ws_id, **kwargs)


def test_jobs_excludes_plain_interactive_rows(tmp_path):
    ws_id = "ws-jobs"
    _register(tmp_path / "runs", ws_id, "run-interactive", mode="interactive")
    rows = _supervised_workspace_jobs(_ws(tmp_path, ws_id))
    assert rows == []


def test_jobs_includes_interactive_rows_when_flag_set(tmp_path):
    ws_id = "ws-jobs"
    _register(tmp_path / "runs", ws_id, "run-interactive", mode="interactive")
    rows = _supervised_workspace_jobs(_ws(tmp_path, ws_id), include_interactive=True)
    assert [row["run_id"] for row in rows] == ["run-interactive"]


def test_jobs_keeps_background_rows(tmp_path):
    ws_id = "ws-jobs"
    _register(tmp_path / "runs", ws_id, "run-bg", mode="background")
    rows = _supervised_workspace_jobs(_ws(tmp_path, ws_id))
    assert [row["run_id"] for row in rows] == ["run-bg"]


def test_jobs_keeps_mission_rows(tmp_path):
    ws_id = "ws-jobs"
    _register(tmp_path / "runs", ws_id, "run-mission", mode="interactive", mission_id="mis-1")
    rows = _supervised_workspace_jobs(_ws(tmp_path, ws_id))
    assert [row["run_id"] for row in rows] == ["run-mission"]


def test_jobs_keeps_specialist_rows(tmp_path):
    ws_id = "ws-jobs"
    _register(tmp_path / "runs", ws_id, "run-spec", mode="interactive", specialist_id="spec-1")
    rows = _supervised_workspace_jobs(_ws(tmp_path, ws_id))
    assert [row["run_id"] for row in rows] == ["run-spec"]


def test_jobs_keeps_trigger_rows(tmp_path):
    ws_id = "ws-jobs"
    _register(tmp_path / "runs", ws_id, "run-trig", mode="interactive", trigger_id="trig-1")
    rows = _supervised_workspace_jobs(_ws(tmp_path, ws_id))
    assert [row["run_id"] for row in rows] == ["run-trig"]


def test_jobs_mixed_rows_filtering(tmp_path):
    ws_id = "ws-jobs"
    _register(tmp_path / "runs", ws_id, "run-plain", mode="interactive")
    _register(tmp_path / "runs", ws_id, "run-mission", mode="interactive", mission_id="mis-1")
    _register(tmp_path / "runs", ws_id, "run-bg", mode="background")
    rows = _supervised_workspace_jobs(_ws(tmp_path, ws_id))
    ids = sorted(row["run_id"] for row in rows)
    assert ids == ["run-bg", "run-mission"]
    all_rows = _supervised_workspace_jobs(_ws(tmp_path, ws_id), include_interactive=True)
    assert sorted(row["run_id"] for row in all_rows) == ["run-bg", "run-mission", "run-plain"]


def test_the_journal_of_an_ended_run_is_closed(tmp_path):
    """An open file keeps Windows from moving the workspace folder."""
    from agents_relay.run_journal import RunJournal

    from klanker.legacy_turns import _drive_kernel_chat_run

    class Sub:
        def next_event(self, timeout_ms):
            raise RuntimeError("closed")

        def close(self):
            pass

    journal = RunJournal(tmp_path)
    journal.mark_active("run-5")
    entry = {**_entry(journal=journal), "events": [], "run_id": "run-5"}
    _drive_kernel_chat_run("run-5", entry, sub=Sub(), submit_response={"ok": True}, operation_id="op-1")
    assert [row["event"] for row in journal.read_after("run-5")]
    assert all(state.writer is None for state in journal._states.values())
    assert not (tmp_path / "run-5" / "active").exists()

"""board_mirror drift oracle: pin parsing, drift matrix, loud infra failures.

Network is never touched — login and card fetches are monkeypatched. The
drift matrix is the contract: card closed + slot open (and inverse) is a
failure; matching openness is clean; a 404 pin is a failure. Infrastructure
errors exit 2 — a mirror check that cannot see the board says nothing.
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import board_mirror  # noqa: E402

ENTRY = """---
name: {slot}
area: wire
needs: []
accept: x
surface: any
status: {status}
evidence: D
board: klanker#{card}
provenance: test
---
"""


def fixture_tree(tmp_path: Path, rows: list[tuple[str, str, int]]) -> None:
    ch = tmp_path / "challenges"
    for slot, status, card in rows:
        d = ch / slot
        d.mkdir(parents=True)
        (d / "entry.md").write_text(
            ENTRY.format(slot=slot, status=status, card=card),
            encoding="utf-8")


def run_mirror(monkeypatch, tmp_path, rows, statuses: dict[int, str | None]):
    fixture_tree(tmp_path, rows)
    monkeypatch.setattr(board_mirror, "ROOT", tmp_path)
    monkeypatch.setattr(board_mirror, "login", lambda slug: object())
    monkeypatch.setattr(board_mirror, "key_slugs", lambda: ["test"])
    monkeypatch.setattr(
        board_mirror, "card_status",
        lambda opener, project, number: statuses[number])
    monkeypatch.setattr(sys, "argv", ["board_mirror.py"])
    return board_mirror.main()


def test_parses_pins(monkeypatch, tmp_path):
    fixture_tree(tmp_path, [("slot-a", "open", 245)])
    monkeypatch.setattr(board_mirror, "ROOT", tmp_path)
    rows = board_mirror.pins()
    assert rows == [("slot-a", "klanker", 245, "open")]


def test_clean_when_openness_matches(monkeypatch, tmp_path):
    rc = run_mirror(monkeypatch, tmp_path,
                    [("slot-a", "open", 245)], {245: "backlog"})
    assert rc == 0


def test_drift_card_done_slot_open(monkeypatch, tmp_path):
    rc = run_mirror(monkeypatch, tmp_path,
                    [("slot-a", "open", 245)], {245: "done"})
    assert rc == 1


def test_drift_card_canceled_slot_claimed(monkeypatch, tmp_path):
    rc = run_mirror(monkeypatch, tmp_path,
                    [("slot-a", "claimed", 245)], {245: "canceled"})
    assert rc == 1


def test_drift_slot_landed_card_open(monkeypatch, tmp_path):
    rc = run_mirror(monkeypatch, tmp_path,
                    [("slot-a", "landed", 245)], {245: "in_progress"})
    assert rc == 1


def test_clean_when_both_closed(monkeypatch, tmp_path):
    rc = run_mirror(monkeypatch, tmp_path,
                    [("slot-a", "landed", 245)], {245: "done"})
    assert rc == 0


def test_missing_card_is_drift(monkeypatch, tmp_path):
    rc = run_mirror(monkeypatch, tmp_path,
                    [("slot-a", "open", 999)], {999: None})
    assert rc == 1


def test_login_failure_is_loud_exit2(monkeypatch, tmp_path):
    fixture_tree(tmp_path, [("slot-a", "open", 245)])
    monkeypatch.setattr(board_mirror, "ROOT", tmp_path)
    monkeypatch.setattr(board_mirror, "key_slugs", lambda: ["x"])
    monkeypatch.setattr(
        board_mirror, "login",
        lambda slug: (_ for _ in ()).throw(RuntimeError("refused")))
    monkeypatch.setattr(sys, "argv", ["board_mirror.py"])
    assert board_mirror.main() == 2


def test_fetch_error_is_loud_exit2(monkeypatch, tmp_path):
    fixture_tree(tmp_path, [("slot-a", "open", 245)])
    monkeypatch.setattr(board_mirror, "ROOT", tmp_path)
    monkeypatch.setattr(board_mirror, "login", lambda slug: object())
    monkeypatch.setattr(board_mirror, "key_slugs", lambda: ["x"])

    def boom(opener, project, number):
        raise OSError("network down")

    monkeypatch.setattr(board_mirror, "card_status", boom)
    monkeypatch.setattr(sys, "argv", ["board_mirror.py"])
    assert board_mirror.main() == 2


def test_no_pins_is_clean_noop(monkeypatch, tmp_path):
    (tmp_path / "challenges").mkdir()
    monkeypatch.setattr(board_mirror, "ROOT", tmp_path)
    monkeypatch.setattr(sys, "argv", ["board_mirror.py"])
    assert board_mirror.main() == 0


@pytest.mark.parametrize("bad", ["KLANKER#245", "klanker#x", "#245", "klanker"])
def test_pin_regex_rejects_bad_shapes(bad):
    assert board_mirror.PIN_RE.search(f"board: {bad}\n") is None


def test_pin_regex_accepts_shape():
    m = board_mirror.PIN_RE.search("board: agents-relay#45\n")
    assert m and m.group(1) == "agents-relay" and m.group(2) == "45"

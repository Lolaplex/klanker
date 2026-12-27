"""A user's memory files end up the same on every device."""
from __future__ import annotations

from pathlib import Path

import pytest
from agents_store import connect

from klanker.migrate import current_rows, project_memory
from tests.test_usersync import FakeUserLink

FILLED = "# Me\n\n## Who\n- Name: Ada\n- Work: engines\n"
BLANK = "# Agent profile\n\n## Who\n- Name:\n- Work:\n"


class Devices:
    def __init__(self, tmp_path):
        self.link = FakeUserLink("u_test", tmp_path / "laptop", tmp_path / "hub")
        self.laptop, self.hub = self.link.a.user_dir, self.link.b.user_dir

    def write(self, device: Path, text: str, name: str = "USER.md") -> None:
        path = device / "memory" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def read(self, device: Path, name: str = "USER.md") -> str:
        return (device / "memory" / name).read_text(encoding="utf-8")

    def scan(self, device: Path) -> int:
        node = "nodeA" if device == self.laptop else "nodeHub"
        conn = connect(device / "store.db")
        try:
            return project_memory(conn, device, node=node, follow=True)["projected"]
        finally:
            conn.close()

    def deliver(self) -> None:
        self.link.a.drain()
        self.link.b.drain()
        self.link.pump()

    def settle(self) -> None:
        """Sync until nothing moves any more; endless writing fails here."""
        for _ in range(6):
            written = self.scan(self.laptop) + self.scan(self.hub)
            self.deliver()
            if not written:
                return
        pytest.fail("the devices keep writing")

    def conflicts(self, device: Path) -> list[str]:
        """Kept versions a device knows of, wherever they were written."""
        conn = connect(device / "store.db")
        try:
            return sorted(v for _e, a, v in current_rows(conn, "mem:conflicts/")
                          if a == "mem:text")
        finally:
            conn.close()


@pytest.fixture
def devices(tmp_path):
    pair = Devices(tmp_path)
    yield pair
    pair.link.close()


@pytest.mark.parametrize("first", ["laptop", "hub"])
def test_a_new_device_with_a_blank_profile_gets_the_filled_one(devices, first):
    devices.write(devices.hub, FILLED)
    devices.write(devices.laptop, BLANK)
    devices.scan(getattr(devices, first))
    devices.deliver()
    devices.settle()
    assert devices.read(devices.laptop) == devices.read(devices.hub) == FILLED


def test_a_rule_added_to_the_blank_profile_is_kept(devices):
    devices.write(devices.hub, FILLED)
    devices.write(devices.laptop, BLANK + "- my own rule\n")
    devices.settle()
    assert devices.read(devices.laptop) == devices.read(devices.hub) == FILLED
    assert devices.conflicts(devices.laptop) == devices.conflicts(devices.hub) == [
        BLANK + "- my own rule\n"]


def test_edits_travel_in_both_directions_without_conflicts(devices):
    devices.write(devices.hub, FILLED)
    devices.write(devices.laptop, BLANK)
    devices.settle()
    known = devices.conflicts(devices.hub)
    for device, text in ((devices.laptop, FILLED + "- from laptop\n"),
                         (devices.hub, FILLED + "- from hub\n"),
                         (devices.laptop, FILLED)):  # back to an earlier version
        devices.write(device, text)
        devices.settle()
        assert devices.read(devices.laptop) == devices.read(devices.hub) == text
    assert devices.conflicts(devices.hub) == known


def test_several_edits_while_the_other_device_was_away_are_no_conflict(devices):
    devices.write(devices.hub, FILLED)
    devices.write(devices.laptop, FILLED)
    devices.settle()
    for n in range(3):
        devices.write(devices.laptop, FILLED + f"- edit {n}\n")
        devices.scan(devices.laptop)
    devices.deliver()
    devices.settle()
    assert devices.read(devices.hub) == FILLED + "- edit 2\n"
    assert devices.conflicts(devices.hub) == []


def test_two_filled_versions_lose_nothing(devices):
    other = FILLED.replace("engines", "poems")
    devices.write(devices.hub, FILLED)
    devices.write(devices.laptop, other)
    devices.settle()
    winner = devices.read(devices.hub)
    assert devices.read(devices.laptop) == winner
    assert {winner, *devices.conflicts(devices.hub)} == {FILLED, other}
    assert devices.conflicts(devices.laptop) == devices.conflicts(devices.hub)


def test_a_file_with_a_secret_is_never_overwritten(devices):
    secret = FILLED + "api_key: hunter2hunter2\n"
    devices.write(devices.laptop, secret)
    devices.write(devices.hub, FILLED)
    devices.settle()
    assert devices.read(devices.laptop) == secret
    assert "hunter2" not in devices.read(devices.hub)


def test_a_blank_project_list_gets_the_filled_one(devices):
    head = "# Projects\n\n| slug | path |\n|------|------|\n"
    devices.write(devices.laptop, head, "PROJECTS.md")
    devices.write(devices.hub, head + "| klanker | ~/klanker |\n", "PROJECTS.md")
    devices.settle()
    assert "| klanker |" in devices.read(devices.laptop, "PROJECTS.md")

"""klanker#312: read-side junction/reparse residuals.

Windows directory junctions are reparse points, not symlinks — scan paths
guarding only ``is_symlink()`` descend into them and leak out-of-tree
content into consumable surfaces.  These tests pin the residual sweep for
the evidence/briefing scanner and the management memory listing.
"""
import subprocess
import sys
from pathlib import Path

import pytest


def _mklink_junction(link: Path, target: Path) -> None:
    if sys.platform != "win32":
        try:
            link.symlink_to(target, target_is_directory=True)
            return
        except OSError:
            pytest.skip("cannot create directory link on this host")
    rc = subprocess.run(
        ["cmd", "/c", "mklink", "/J", str(link), str(target)],
        capture_output=True)
    if rc.returncode != 0:
        pytest.skip(f"mklink /J unavailable: {rc.stdout!r} {rc.stderr!r}")


@pytest.fixture
def junction_tree(tmp_path):
    root = tmp_path / "scan-root"
    root.mkdir()
    (root / "local.md").write_text("# local\nin-tree content\n", encoding="utf-8")
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.md").write_text(
        "# secret\nout-of-tree-junction-leak\n", encoding="utf-8")
    _mklink_junction(root / "linked", outside)
    return root, outside


def test_evidence_scanner_never_reads_through_junctions(junction_tree):
    from klanker.evidence import enumerate_tree

    root, outside = junction_tree
    artifacts, _capped = enumerate_tree(root, source="test")
    paths = [str(getattr(a, "path", "")) for a in artifacts]
    # exactly the in-tree file — a descended junction adds secret.md
    # (note: the scanner normalizes through the junction, so the leak
    # shows as the TARGET path, not as a "linked" component)
    assert len(paths) == 1
    assert not any("outside" in p for p in paths)
    assert not any("secret" in p.lower() for p in paths)


def test_mgmt_memory_rows_skip_junctioned_content(junction_tree):
    from klanker.mgmt import _memory_rows_root

    root, outside = junction_tree
    rows = _memory_rows_root(root)
    assert rows, "in-tree memory file should list"
    assert not any("linked" in row["path"] for row in rows)
    assert all("secret" not in row["path"] for row in rows)

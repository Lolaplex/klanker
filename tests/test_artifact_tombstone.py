"""klanker#293: artifact deletion propagates as a tombstone.

Pre-fix the artifact lane replicated only live index rows — deleting an
artifact on the producing host left the metadata row (and therefore the
listing/download surface) alive on every peer forever.  The lane now
mirrors the ufile deleted-flag pattern: the owning host retracts the
live facets and asserts ``artifact:deleted=true``; concurrent versions
resolve as one whole artifact version; a re-created artifact resurrects
in one tx.

Bytes note: the tombstone covers the metadata/index surface only.
Payload bytes are content-addressed immutable blobs — peers that already
fetched them keep the local copy until cache GC (klanker#292) evicts it;
there is deliberately no remote byte-erasure channel in the metadata
tombstone.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest
from agents_store import connect
from agents_store.code_hash import code_hash_for_impl_ref
from agents_store.grant import grant

from klanker.wssync import WsSync

_IMPL = "agents_store.wrappers.markdown.MarkdownWrapper"
_CODE_HASH = code_hash_for_impl_ref(_IMPL)
ART_ID = "art_0123456789abcdef"


def _seed_grants(ws_dir: Path) -> None:
    ws_dir.mkdir(parents=True, exist_ok=True)
    conn = connect(ws_dir / "store.db")
    conn.execute(
        "INSERT INTO wrapper (id, namespace, impl_ref) VALUES ('test', 'test', ?)",
        (_IMPL,))
    cert = conn.execute(
        "INSERT INTO certificate (tier, subject, ref, result, code_hash)"
        " VALUES ('witness', 'wrapper:test', 't', 'pass', ?)",
        (_CODE_HASH,)).lastrowid
    for attr in ("title", "status"):
        grant(conn, "test", attr, cert)
    conn.close()


class FakeLink:
    """Spoke A <-> hub B over in-memory channel frames."""

    def __init__(self, ws_id: str, dir_a: Path, dir_b: Path):
        _seed_grants(dir_a)
        _seed_grants(dir_b)
        self.a2b, self.b2a = [], []
        self.a = WsSync(ws_id, dir_a, "nodeA", "hub",
                        lambda kind, payload: self.a2b.append((kind, payload)),
                        origin_only=True)
        self.b = WsSync(ws_id, dir_b, "nodeB", "nodeA",
                        lambda kind, payload: self.b2a.append((kind, payload)))

    def pump(self) -> None:
        rounds = 0
        while self.a2b or self.b2a:
            assert rounds < 10, "frame storm — ack/echo loop"
            rounds += 1
            a2b, self.a2b = self.a2b, []
            b2a, self.b2a = self.b2a, []
            for kind, payload in a2b:
                getattr(self.b, f"on_{kind}")(payload)
            for kind, payload in b2a:
                getattr(self.a, f"on_{kind}")(payload)

    def close(self) -> None:
        self.a.conn.close()
        self.b.conn.close()


@pytest.fixture
def link(tmp_path):
    fl = FakeLink("w1", tmp_path / "a", tmp_path / "b")
    yield fl
    fl.close()


def _write_index(ws_dir: Path, rows: dict) -> None:
    root = ws_dir / "artifacts"
    root.mkdir(parents=True, exist_ok=True)
    (root / "index.json").write_text(
        json.dumps({"version": 1, "artifacts": rows}), encoding="utf-8")


def _artifact_row(ws_dir: Path) -> dict:
    data = b"artifact-bytes"
    sha = hashlib.sha256(data).hexdigest()
    files = ws_dir / "artifacts" / "files"
    files.mkdir(parents=True, exist_ok=True)
    (files / f"{ART_ID}.png").write_bytes(data)
    return {
        "rel_path": f"artifacts/files/{ART_ID}.png",
        "name": "shot.png",
        "mime": "image/png",
        "size": len(data),
        "sha256": sha,
    }


def _store_index_ids(ws_dir: Path) -> list[str]:
    import agents_relay.artifacts as relay_artifacts
    from types import SimpleNamespace

    ws = SimpleNamespace(id="w1", dir=ws_dir)
    return sorted(row["id"] for row in relay_artifacts.list_workspace_artifacts(ws))


def test_artifact_delete_tombstone_converges(link):
    from klanker.artifactsync import project_artifacts

    row = _artifact_row(link.a.ws_dir)
    _write_index(link.a.ws_dir, {ART_ID: row})
    stats = project_artifacts(link.a.conn, link.a.ws_dir, node="nodeA")
    assert stats["projected"] == 1
    link.a.drain()
    link.pump()
    assert _store_index_ids(link.b.ws_dir) == [ART_ID]

    # delete on host A: file + index row vanish, projector tombstones
    (link.a.ws_dir / "artifacts" / "files" / f"{ART_ID}.png").unlink()
    _write_index(link.a.ws_dir, {})
    stats = project_artifacts(link.a.conn, link.a.ws_dir, node="nodeA")
    assert stats["deleted"] == 1
    # idempotent: a second scan does not re-tombstone
    stats = project_artifacts(link.a.conn, link.a.ws_dir, node="nodeA")
    assert stats["deleted"] == 0
    link.a.drain()
    link.pump()

    # host B: row no longer listed, no longer resolvable
    assert _store_index_ids(link.b.ws_dir) == []
    entity = f"artifact:{ART_ID}"
    current = {
        a: v for a, v in link.b.conn.execute(
            "SELECT a, v FROM v_current WHERE e = ?", (entity,))}
    assert current.get("artifact:deleted") == "true"
    assert "artifact:row" not in current

    import agents_relay.artifacts as relay_artifacts
    from types import SimpleNamespace

    peer_ws = SimpleNamespace(id="w1", dir=link.b.ws_dir)
    assert relay_artifacts.resolve_workspace_artifact(peer_ws, ART_ID) is None


def test_peer_without_index_never_tombstones_foreign_rows(link):
    """Ownership pin: B replicated the rows but has no index.json — its
    projector run must not delete artifacts the producer still serves."""
    from klanker.artifactsync import project_artifacts

    row = _artifact_row(link.a.ws_dir)
    _write_index(link.a.ws_dir, {ART_ID: row})
    project_artifacts(link.a.conn, link.a.ws_dir, node="nodeA")
    link.a.drain()
    link.pump()
    assert _store_index_ids(link.b.ws_dir) == [ART_ID]

    stats = project_artifacts(link.b.conn, link.b.ws_dir, node="nodeB")
    assert stats["deleted"] == 0
    link.b.drain()
    link.pump()
    # nothing changed on A either — no tombstone echo
    assert _store_index_ids(link.a.ws_dir) == [ART_ID]


def test_artifact_resurrects_after_recreate(link):
    from klanker.artifactsync import project_artifacts

    row = _artifact_row(link.a.ws_dir)
    _write_index(link.a.ws_dir, {ART_ID: row})
    project_artifacts(link.a.conn, link.a.ws_dir, node="nodeA")
    link.a.drain()
    link.pump()

    _write_index(link.a.ws_dir, {})
    project_artifacts(link.a.conn, link.a.ws_dir, node="nodeA")
    link.a.drain()
    link.pump()
    assert _store_index_ids(link.b.ws_dir) == []

    # recreate: the live write lifts the tombstone in the same tx
    _write_index(link.a.ws_dir, {ART_ID: row})
    stats = project_artifacts(link.a.conn, link.a.ws_dir, node="nodeA")
    assert stats["projected"] == 1
    link.a.drain()
    link.pump()
    assert _store_index_ids(link.b.ws_dir) == [ART_ID]
    current = {
        a: v for a, v in link.b.conn.execute(
            "SELECT a, v FROM v_current WHERE e = ?", (f"artifact:{ART_ID}",))}
    assert current.get("artifact:deleted") == "false"
    assert "artifact:row" in current


def test_new_artifact_ws_id_wires_mission(tmp_path):
    """With explicit ws_id, a first-projected artifact routes+distills."""
    from agents_store.db import connect
    from agents_store import mission_store

    from klanker.artifactsync import project_artifacts
    from klanker.store_domains import ensure_domains

    ws_dir = tmp_path / "ws"
    ws_dir.mkdir()
    conn = connect(ws_dir / "store.db", check_same_thread=False)
    ensure_domains(conn)
    row = _artifact_row(ws_dir)
    row["session"] = "ses-x"
    _write_index(ws_dir, {ART_ID: row})
    stats = project_artifacts(conn, ws_dir, node="nodeA", ws_id="w1")
    assert stats["projected"] == 1
    missions = mission_store.list_missions(conn)
    assert len(missions) == 1
    links = {(l["kind"], l["ref"]) for l in missions[0]["links"]}
    assert ("artifact", ART_ID) in links
    assert any(m["evidence_ref"] == ART_ID for m in missions[0]["milestones"])
    # re-run: no duplicate missions
    project_artifacts(conn, ws_dir, node="nodeA", ws_id="w1")
    assert len(mission_store.list_missions(conn)) == 1
    # without ws_id nothing is wired (direct-use contract)
    ws_dir2 = tmp_path / "ws2"
    ws_dir2.mkdir()
    conn2 = connect(ws_dir2 / "store.db", check_same_thread=False)
    ensure_domains(conn2)
    _write_index(ws_dir2, {ART_ID: _artifact_row(ws_dir2)})
    project_artifacts(conn2, ws_dir2, node="nodeA")
    assert mission_store.list_missions(conn2) == []
    conn.close()
    conn2.close()

"""klanker#327 probe: does a session tombstone minted with actor
``relay@<node>:<session>`` on a spoke drain upstream?

Answer pre-fix: NO.  ``agents_relay.storeproj.tombstone_session`` ingests
the ``session:deleted`` datom under an already-origined ``relay@`` actor;
the spoke's upstream drain is ``origin_only=True`` with ``local_origins``
limited to klanker's LOCAL_ACTOR_KINDS prefixes (proj/import/bind/
notif/map/board/state) — ``relay@`` matches neither NULL-origin nor any
prefix, so ops_since filters it out and the tombstone never reaches the
hub or other spokes.  The persona lifecycle lane already worked around
exactly this (''relay@ writes do not [drain upstream]'' in storeproj).
The fix adds ``relay`` to the local-origin contract: relay-minted ops
ARE locally minted on their host, so they drain upstream once and dedupe
everywhere on their travelling origin identity.
"""
import pytest
from agents_store import connect
from agents_store.code_hash import code_hash_for_impl_ref
from agents_store.grant import grant

from klanker.wssync import WsSync

_IMPL = "agents_store.wrappers.markdown.MarkdownWrapper"
_CODE_HASH = code_hash_for_impl_ref(_IMPL)


def _seed_grants(ws_dir):
    ws_dir.mkdir(parents=True, exist_ok=True)
    conn = connect(ws_dir / "store.db")
    conn.execute(
        "INSERT INTO wrapper (id, namespace, impl_ref) VALUES ('test', 'test', ?)",
        (_IMPL,))
    cert = conn.execute(
        "INSERT INTO certificate (tier, subject, ref, result, code_hash)"
        " VALUES ('witness', 'wrapper:test', 't', 'pass', ?)",
        (_CODE_HASH,)).lastrowid
    for a in ("title", "status"):
        grant(conn, "test", a, cert)
    conn.close()


class FakeLink:
    def __init__(self, ws_id, dir_a, dir_b):
        _seed_grants(dir_a)
        _seed_grants(dir_b)
        self.a2b, self.b2a = [], []
        self.a = WsSync(ws_id, dir_a, "nodeA", "hub",
                        lambda k, p: self.a2b.append((k, p)),
                        origin_only=True)
        self.b = WsSync(ws_id, dir_b, "nodeB", "nodeA",
                        lambda k, p: self.b2a.append((k, p)))

    def pump(self):
        rounds = 0
        while self.a2b or self.b2a:
            assert rounds < 10, "frame storm — ack/echo loop"
            rounds += 1
            a2b, self.a2b = self.a2b, []
            b2a, self.b2a = self.b2a, []
            for kind, p in a2b:
                getattr(self.b, f"on_{kind}")(p)
            for kind, p in b2a:
                getattr(self.a, f"on_{kind}")(p)


@pytest.fixture
def link(tmp_path):
    fl = FakeLink("w1", tmp_path / "a", tmp_path / "b")
    yield fl
    fl.a.conn.close()
    fl.b.conn.close()


def _mint_relay_tombstone(conn, node: str, session: str):
    """Mirror agents_relay.storeproj.tombstone_session's exact ingest."""
    from agents_store.ingest import ingest

    conn.execute(
        "INSERT OR IGNORE INTO attr"
        " (name, value_type, cardinality, doc)"
        " VALUES ('session:deleted', 'bool', 'one', 'session tombstone')")
    conn.commit()
    origin = f"relay@{node}:{session}"
    row = conn.execute(
        "SELECT MAX(origin_seq) FROM tx WHERE origin_actor = ?",
        (origin,)).fetchone()
    seq = int(row[0] or 0) + 1 if row else 1
    hlc = f"0000000000100.00000.{node}"
    return ingest(conn, origin, seq, hlc,
                  [(f"session:{session}", "session:deleted", "true", True)])


def test_relay_session_tombstone_drains_upstream(link):
    res = _mint_relay_tombstone(link.a.conn, "nodeA", "ses_x")
    assert res.applied == 1
    link.a.drain()
    link.pump()
    rows = list(link.b.conn.execute(
        "SELECT v FROM v_current WHERE e = 'session:ses_x'"
        " AND a = 'session:deleted'"))
    assert rows == [("true",)], \
        "relay@-minted session tombstone must drain spoke -> hub"

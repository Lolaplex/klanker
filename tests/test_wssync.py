"""WsSync end-to-end: store tail -> op frames -> remote ingest -> ack.

Simulates the relay channel as in-memory queues — the wire format and
ack discipline are the contract under test, not the transport.
"""
import json

import pytest
from agents_store import Change, connect
from agents_store.code_hash import code_hash_for_impl_ref
from agents_store.grant import grant
from agents_store.store import Store

from klanker.wssync import WsSync

_IMPL = "agents_store.wrappers.markdown.MarkdownWrapper"
_CODE_HASH = code_hash_for_impl_ref(_IMPL)


def _seed_grants(ws_dir):
    """test wrapper gets write grants before WsSync opens its own conn."""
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
    """Two WsSync workers (spoke A <-> hub B) on one workspace."""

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
        """Deliver every queued frame until the link is silent."""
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
    fl = FakeLink("ws1", tmp_path / "a", tmp_path / "b")
    yield fl
    fl.a.conn.close()
    fl.b.conn.close()


def _view(store: Store, e: str) -> dict:
    return store.view(e)


def test_spoke_to_hub_convergence(link):
    res = link.a.store.transact(
        [Change(e=None, a="title", v="hello")], wrapper="test")
    e = res.entity
    link.a.drain()
    link.pump()
    assert _view(link.b.store, e)["title"] == "hello"
    # B acked the batch cursor; A's cursor moved only on ack
    assert link.a.book.acked("hub") > 0


def test_hub_to_spoke_convergence(link):
    res = link.b.store.transact(
        [Change(e=None, a="status", v="open")], wrapper="test")
    e = res.entity
    link.b.drain()
    link.pump()
    assert _view(link.a.store, e)["status"] == "open"


def test_bidirectional_no_echo_storm(link):
    ea = link.a.store.transact(
        [Change(e=None, a="title", v="a")], wrapper="test").entity
    link.a.drain()
    link.pump()
    # B holds A's op (origin preserved); draining B must NOT re-emit it
    # back to A — exclude_origin drops it. Only B's ack frame should fly.
    link.b.drain()
    link.pump()  # would assert-frame-storm if echo leaked
    assert _view(link.b.store, ea)["title"] == "a"


def test_lost_frame_redelivers_on_next_drain(link):
    res = link.a.store.transact(
        [Change(e=None, a="title", v="retry")], wrapper="test")
    link.a.drain()
    link.a2b.clear()            # simulate transport loss before ingest
    link.b.drain(); link.pump()
    assert link.a.book.acked("hub") == 0   # no ack arrived
    link.a.drain()                         # redelivers from acked floor
    link.pump()
    assert _view(link.b.store, res.entity)["title"] == "retry"


def _trace_event(event_id="evt_1", **overrides):
    row = {
        "ts": "2026-01-01T00:00:00Z",
        "session": "ses_room",
        "type": "chat_reaction",
        "origin_class": "first_party",
        "transport": "local",
        "sync_scope": "room",
        "event_id": event_id,
        "metadata": {"action": "add"},
    }
    row.update(overrides)
    return row


def _append_trace(ws_dir, rows):
    traces = ws_dir / "traces"
    traces.mkdir(parents=True, exist_ok=True)
    path = traces / "2026-01-01.jsonl"
    with path.open("a", encoding="utf-8") as fh:
        for row in rows:
            fh.write(json.dumps(row) + "\n")
    return path


def _trace_rows(ws_dir):
    out = []
    for path in sorted((ws_dir / "traces").glob("*.jsonl")):
        out.extend(json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip())
    return out


def test_syncable_trace_events_converge_and_ack(link):
    _append_trace(link.a.ws_dir, [
        _trace_event(),
        _trace_event(event_id="evt_private", sync_scope="none"),
    ])
    seq = link.a.drain_events()
    assert seq == 1
    assert len(link.a2b) == 1
    kind, payload = link.a2b[0]
    assert kind == "op"
    assert payload["v"] == 2
    assert payload["op"] == "events"
    assert len(payload["envelopes"][0]["events"]) == 1

    link.pump()
    rows = _trace_rows(link.b.ws_dir)
    assert [row["event_id"] for row in rows] == ["evt_1"]
    assert rows[0]["transport"] == "replicated"
    assert link.a._event_pending_path().is_file() is False
    state = json.loads(link.a._event_state_path().read_text(encoding="utf-8"))
    assert state["next_seq"] == 2
    assert state["files"]["2026-01-01.jsonl"] > 0

    # A second drain has nothing new to send.
    link.a2b.clear()
    assert link.a.drain_events() == 0
    assert link.a2b == []


def test_chat_messages_travel_in_the_op_log_only(link):
    message = {"type": "message", "content": "hello",
               "metadata": {"role": "user"}}
    _append_trace(link.a.ws_dir, [
        _trace_event(event_id="evt_chat", sync_scope="workspace", **message),
        _trace_event(event_id="evt_tool", sync_scope="workspace",
                     type="tool_call"),
        _trace_event(event_id="evt_room", **message),
    ])
    link.a.drain_events()
    link.pump()
    assert [row["event_id"] for row in _trace_rows(link.b.ws_dir)] == [
        "evt_tool", "evt_room"]

    # The skipped row is consumed, not retried on every drain.
    assert link.a.drain_events() == 0


def test_trace_event_redelivery_dedupes_then_acks(link):
    _append_trace(link.a.ws_dir, [_trace_event(event_id="evt_retry")])
    assert link.a.drain_events() == 1
    link.a2b.clear()  # lost before ingest/ack
    assert link.a.drain_events() == 1
    link.pump()
    rows = _trace_rows(link.b.ws_dir)
    assert [row["event_id"] for row in rows] == ["evt_retry"]
    assert link.a._event_pending_path().is_file() is False


def test_scrub_tombstone_propagates(link):
    from agents_store.scrub import scrub_entity

    res = link.a.store.transact(
        [Change(e=None, a="title", v="gone")], wrapper="test")
    e = res.entity
    link.a.drain(); link.pump()
    assert _view(link.b.store, e)["title"] == "gone"
    scrub_entity(link.a.conn, e, reason="test", ord_key=link.a.store._clock.tick())
    link.a.conn.commit()
    link.a.drain(); link.pump()
    assert _view(link.b.store, e) == {}


def _ws_policy_supported() -> bool:
    """agents-workspace feat/sync-policy fields present?"""
    import inspect

    from agents_workspace import Host

    return "sync_policy" in inspect.signature(
        Host.update_workspace).parameters


_POLICY = pytest.mark.skipif(
    not _ws_policy_supported(),
    reason="agents-workspace without sync_policy fields (feat/sync-policy)")


@_POLICY
def test_sync_workspaces_excludes_local_policy(tmp_path, monkeypatch):
    """ws#43: sync_policy=local -> zero ops on the wire, ever."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    a = host.create("a")
    b = host.create("b")
    # W05: create defaults to local — synced must be explicit, and
    # local + non-empty sync_hosts raises.
    host.update_workspace(str(a.id), sync_policy="synced")
    from klanker.wssync import sync_workspaces

    m = sync_workspaces()
    assert str(a.id) in m
    assert str(b.id) not in m
    assert m[str(a.id)]["hosts"] == frozenset()


@_POLICY
def test_sync_workspaces_host_allowlist(tmp_path, monkeypatch):
    """sync_hosts narrows hub fan-out to the listed devices (ws#43)."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    a = host.create("a")
    host.update_workspace(
        str(a.id), sync_policy="synced", sync_hosts=["dev-b"])
    from klanker.wssync import sync_workspaces

    m = sync_workspaces()
    assert m[str(a.id)]["hosts"] == frozenset({"dev-b"})


def test_hub_drops_ops_from_non_member_device(tmp_path, monkeypatch):
    """R1 write ACL: ops for a ws from a device outside sync_hosts are
    dropped before ingest — no worker, no datoms, no fan-out."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws = host.create("ws1")
    hub_dir = ws.dir
    _seed_grants(hub_dir)
    host.update_workspace(
        "ws1", sync_policy="synced", sync_hosts=["dev-a", "dev-b"])
    rt = SyncRuntime()

    class FakeHub:
        def __init__(self):
            self.op_handler = None
            self.published = []
        def set_op_handler(self, h): self.op_handler = h
        def set_ack_handler(self, h): pass
        def set_ws_handler(self, h): pass
        def set_connect_handler(self, h): pass
        def connected_devices(self):
            return ["dev-a", "dev-b", "evil"]
        def publish(self, device_id, kind, payload):
            self.published.append((device_id, kind, payload))

    hub = FakeHub()
    rt.attach_hub(
        hub,
        {"ws1": {"dir": hub_dir, "hosts": frozenset({"dev-a", "dev-b"})}},
        "hubNode")

    # mint a real op frame on a foreign store, sent by a non-member
    src_dir = tmp_path / "src"
    _seed_grants(src_dir)
    src = WsSync("ws1", src_dir, "evilNode", "hub",
                 lambda k, p: None, local_node="evilNode")
    res = src.store.transact([Change(e=None, a="title", v="forged")],
                             wrapper="test")
    frames = []
    src._send = lambda kind, p: frames.append((kind, p))
    src.drain()
    op_payload = next(p for k, p in frames if k == "op")

    hub.op_handler("evil", op_payload)
    assert ("ws1", "evil") not in rt._hub_workers   # no worker spawned
    hconn = connect(hub_dir / "store.db", check_same_thread=False)
    assert Store(hconn).view(res.entity) == {}
    assert [p for p in hub.published if p[1] == "op"] == []

    # same op from a member: ingested on the hub, then fanned out as a
    # hub-local batch (never the spoke's raw batch_cursor, klanker#146)
    hub.op_handler("dev-a", op_payload)
    assert Store(hconn).view(res.entity) != {}
    fan = [p for p in hub.published
           if p[0] == "dev-b" and p[1] == "op"]
    assert fan, "member worker never drained to the other member"
    # the forwarded frame is a NEW hub-minted batch (own batch_cursor),
    # never the spoke's raw payload object (klanker#146)
    assert fan[0][2] is not op_payload
    assert fan[0][2]["envelopes"] == op_payload["envelopes"]
    # the spoke itself never gets its own op echoed back
    assert [p for p in hub.published
            if p[0] == "dev-a" and p[1] == "op"
            and p[2].get("envelopes") == op_payload.get("envelopes")] == []
    hconn.close()


class _FakeShareHub:
    """Minimal hub channel double for ws-share control frames."""

    def __init__(self):
        self.ws_handler = None
        self.op_handler = None
        self.published = []   # (device, kind, payload)

    def set_op_handler(self, h): self.op_handler = h
    def set_ack_handler(self, h): pass
    def set_ws_handler(self, h): self.ws_handler = h
    def broadcast(self, kind, payload, skip=frozenset()): pass
    def connected_devices(self): return []
    def publish(self, device_id, kind, payload):
        self.published.append((device_id, kind, payload))


@_POLICY
def test_hub_announce_provisions_and_fans_out(tmp_path, monkeypatch):
    """ws:announce from a device provisions the ws on the hub, records
    ownership, and pushes announce+backfill to newly added members."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")

    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "label": "shared-ws",
        "sync_hosts": ["dev-b"], "seq": 1})
    ws = host.workspace("w1")
    assert ws.dir.is_dir()                       # provisioned on hub
    assert set(ws.sync_hosts) == {"dev-a", "dev-b"}
    assert (ws.execution or {}).get("owner") == "dev-a"
    assert ("dev-b", "ws:announce") in [
        (d, k) for d, k, _ in hub.published]
    assert ("w1", "dev-b") in rt._hub_workers    # backfill worker exists
    # owner cannot be displaced by another device
    hub.ws_handler("dev-b", "ws:announce", {
        "ws": "w1", "sync_hosts": ["dev-b", "evil"], "seq": 2})
    ws = host.workspace("w1")
    assert set(ws.sync_hosts) == {"dev-a", "dev-b"}   # unchanged


@_POLICY
def test_hub_announce_revokes_removed_member(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")

    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "sync_hosts": ["dev-b", "dev-c"], "seq": 1})
    hub.published.clear()
    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "sync_hosts": ["dev-b"], "seq": 2})
    assert ("dev-c", "ws:revoke") in [
        (d, k) for d, k, _ in hub.published]
    assert set(host.workspace("w1").sync_hosts) == {"dev-a", "dev-b"}


@_POLICY
def test_owner_announce_from_before_an_invite_keeps_the_new_member(
        tmp_path, monkeypatch):
    """The owner's list is complete only for what the owner knew. A frame
    written before a guest joined must not throw that guest out again."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime, ws_grant_apply

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")
    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "sync_hosts": ["dev-a"], "seq": 1})
    ws_grant_apply("dev-guest", "w1", "dev-a")
    hub.published.clear()

    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "sync_hosts": ["dev-a"], "seq": 2})
    assert set(host.workspace("w1").sync_hosts) == {"dev-a", "dev-guest"}
    told = [p["sync_hosts"] for d, k, p in hub.published
            if (d, k) == ("dev-a", "ws:announce")]
    assert told[-1] == ["dev-a", "dev-guest"]      # now the owner knows
    assert ("dev-guest", "ws:announce") in [
        (d, k) for d, k, _ in hub.published]

    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "sync_hosts": ["dev-a"], "seq": 3})
    assert set(host.workspace("w1").sync_hosts) == {"dev-a"}
    assert ("dev-guest", "ws:revoke") in [
        (d, k) for d, k, _ in hub.published]


class _OfflineShareHub(_FakeShareHub):
    """Share hub whose link to chosen devices is down: publish() -1."""

    def __init__(self):
        super().__init__()
        self.offline = set()

    def publish(self, device_id, kind, payload):
        if device_id in self.offline:
            return -1
        self.published.append((device_id, kind, payload))
        return 1

    def connected_devices(self):
        return []


@_POLICY
def test_reconcile_announce_to_offline_member_retries(
        tmp_path, monkeypatch):
    """Member-diff announce dropped while the device link is down must
    stay unmarked — the _ensure_announced sweep re-announces on next
    contact. Regression: grant lands between ticks; reconcile published
    the announce before the channel link came up and marked it sent —
    the new member never heard of the ws (two-host gate flake)."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime, ws_grant_apply

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    rt = SyncRuntime()
    hub = _OfflineShareHub()
    rt.attach_hub(hub, {}, "hubNode")

    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "sync_hosts": ["dev-a"], "seq": 1})
    hub.published.clear()
    # ws invite redeemed: grant widens the set while dev-b's link is down
    ws_grant_apply("dev-b", "w1", "dev-a")
    hub.offline.add("dev-b")
    rt._reconcile_shares()
    assert set(host.workspace("w1").sync_hosts) == {"dev-a", "dev-b"}
    assert ("dev-b", "w1") not in rt._announce_sent  # retried, not lost
    assert ("dev-a", "w1") in rt._announce_sent
    # device link comes up: the sweep delivers the missed announce
    hub.offline.discard("dev-b")
    rt._ensure_announced(hub, "dev-b")
    frames = [p for p in hub.published
              if p[0] == "dev-b" and p[1] == "ws:announce"]
    assert frames and frames[-1][2]["sync_hosts"] == ["dev-a", "dev-b"]
    # fingerprint shape: (member-set, label) — klanker#186
    assert rt._announce_sent[("dev-b", "w1")][0] == {"dev-a", "dev-b"}


@_POLICY
def test_spoke_announce_provisions_and_revoke_freezes(
        tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    rt = SyncRuntime()

    class FakeClient:
        hub_id = "hub1"
        device_id = "dev-b"
        def __init__(self):
            self.sent = []
            self.on_ws = None
            self.on_op = None
            self.on_ack = None
            self.on_hello = None
        def send(self, kind, payload): self.sent.append((kind, payload))

    client = FakeClient()
    rt.attach_client(client, [])       # spoke with no local ws yet
    client.on_ws("ws:announce", {
        "ws": "w1", "label": "shared-ws", "owner": "dev-a",
        "sync_hosts": ["dev-a", "dev-b"], "seq": 1})
    assert host.workspace_exists("w1")
    workers = rt._client_workers["hub1"]
    assert [w.ws_id for w in workers] == ["w1"]
    workers[0].conn.close()
    client.on_ws("ws:revoke", {"ws": "w1", "seq": 2})
    assert rt._client_workers["hub1"] == []
    assert host.workspace("w1").sync_policy == "local"


def _local_origins_supported() -> bool:
    import inspect

    from agents_store import ingest as _ing

    return "local_origins" in inspect.signature(_ing.ops_since).parameters


@pytest.mark.skipif(
    not _local_origins_supported(),
    reason="agents-store without ops_since(local_origins) "
           "(feat/ingest-local-origins)")
def test_msgs_project_and_sync(link, tmp_path):
    from session_projection import project_session

    from klanker.msgsync import message_entity

    class Ev:
        def __init__(self, ts, role, content):
            self.ts, self.type, self.session = ts, "message", "s1"
            self.metadata = {"role": role, "content": content}

    ws_a_dir = tmp_path / "ws_a"
    ws_a_dir.mkdir()
    project_session(link.a.conn, ws_a_dir, "s1", [
        Ev("2026-11-22T10:00:00Z", "user", "hallo welt"),
        Ev("2026-11-22T10:00:05Z", "assistant", "moin"),
    ], node=link.a.local_node)
    link.a.drain(); link.pump()
    view = link.b.store.view(
        message_entity("s1", "2026-11-22T10:00:00Z", "user", "hallo welt"))
    assert view["msg:role"] == "user"
    assert view["msg:text"] == "hallo welt"
    link.b.drain()
    link.pump()  # no frame storm


@pytest.mark.skipif(
    not _local_origins_supported(),
    reason="agents-store without ops_since(local_origins) "
           "(feat/ingest-local-origins)")
def test_peer_projection_not_echoed_by_spoke(link, tmp_path):
    """Hub-side projection (proj@nodeB) reaches spoke A; A's origin_only
    drain must not treat it as local and echo it back."""
    from session_projection import project_session

    class Ev:
        def __init__(self, ts, role, content):
            self.ts, self.type, self.session = ts, "message", "s9"
            self.metadata = {"role": role, "content": content}

    project_session(link.b.conn, tmp_path, "s9", [
        Ev("2026-11-22T11:00:00Z", "user", "from hub")],
        node=link.b.local_node)
    link.b.drain(); link.pump()
    link.a2b.clear()
    link.a.drain()
    assert [k for k, _ in link.a2b if k == "op"] == []


def test_tick_projects_once_per_ws_dir_and_drains(tmp_path):
    from klanker.msgsync import session_messages
    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    ws_dir = tmp_path / "ws"
    (ws_dir / "traces").mkdir(parents=True)
    (ws_dir / "traces" / "2026-11-22.jsonl").write_text(json.dumps({
        "ts": "2026-11-22T10:00:00Z", "session": "s1", "type": "message",
        "metadata": {"role": "user", "content": "hi"}}) + "\n")
    sent = []
    w1 = WsSync("ws1", ws_dir, "nodeA", "dev1",
                lambda k, p: sent.append(("dev1", k)), local_node="nodeA")
    w2 = WsSync("ws1", ws_dir, "nodeA", "dev2",
                lambda k, p: sent.append(("dev2", k)), local_node="nodeA")
    rt._hub_workers = {("ws1", "dev1"): w1, ("ws1", "dev2"): w2}
    rt.tick()
    assert [m["text"] for m in session_messages(w1.conn, "s1")] == ["hi"]
    n = w1.conn.execute(
        "SELECT COUNT(*) FROM tx WHERE origin_actor = 'proj@nodeA:s1'"
    ).fetchone()[0]
    # tx 1: msg datoms; tx 2: session:title/last_active refresh — both
    # exactly once across both workers on the same ws_dir
    assert n == 2
    assert ("dev1", "op") in sent and ("dev2", "op") in sent
    w1.conn.close(); w2.conn.close()


def test_session_attrs_seed(link):
    names = {r[0] for r in link.a.conn.execute("SELECT name FROM attr")}
    assert "session:host" in names
    assert "msg:text" in names


# ---------- klanker#146 hardening ------------------------------------------


@_POLICY
def test_hub_announce_rejects_unowned_existing_ws(tmp_path, monkeypatch):
    """Hijack guard: a ws that exists on the hub with no recorded owner
    can never be claimed over the wire — explicit share required."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws = host.create("w1")
    host.update_workspace("w1", sync_policy="synced",
                          sync_hosts=["localdev"])
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {"w1": {"dir": ws.dir,
                             "hosts": frozenset({"localdev"})}},
                  "hubNode")
    hub.ws_handler("dev-x", "ws:announce", {
        "ws": "w1", "sync_hosts": ["dev-x"], "seq": 1})
    ws = host.workspace("w1")
    assert (ws.execution or {}).get("owner") in (None, "")
    assert "dev-x" not in (ws.sync_hosts or ())
    assert ("w1", "dev-x") not in rt._hub_workers


@_POLICY
def test_hub_announce_rejects_local_policy_ws(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    host.create("w1")  # default: local
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")
    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "sync_hosts": ["dev-a"], "seq": 1})
    ws = host.workspace("w1")
    assert ws.sync_policy == "local"
    assert not (ws.sync_hosts or ())
    assert ("w1", "dev-a") not in rt._hub_workers


@_POLICY
def test_live_acl_evicts_worker_on_member_removal(tmp_path, monkeypatch):
    """Removing a device from sync_hosts must kill its hub worker — a
    stale worker would keep acking/ingesting for a revoked member."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws = host.create("w1")
    host.update_workspace(
        "w1", sync_policy="synced", sync_hosts=["dev-a", "dev-b"],
        execution={"owner": "dev-a"})
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {"w1": {"dir": ws.dir,
                             "hosts": frozenset({"dev-a", "dev-b"})}},
                  "hubNode")
    w = rt._hub_worker("dev-b", "w1")
    assert w is not None
    host.update_workspace("w1", sync_hosts=["dev-a"])
    assert rt._hub_worker("dev-b", "w1") is None  # live gate, no spawn
    # reconcile sweep also evicts the stale worker entry
    rt._hub_workers[("w1", "dev-b")] = w
    rt._reconcile_shares()
    assert ("w1", "dev-b") not in rt._hub_workers


def test_shared_peerbook_per_workspace(tmp_path):
    """Two workers on the same ws dir share one PeerBook — sibling
    instances clobbered each other's acked cursors (klanker#146)."""
    ws_dir = tmp_path / "ws"
    rt = __import__("klanker.wssync", fromlist=["SyncRuntime"]).SyncRuntime()
    w1 = WsSync("w1", ws_dir, "n", "dev-a", lambda k, p: None,
                book=rt._book_for(ws_dir))
    w2 = WsSync("w1", ws_dir, "n", "dev-b", lambda k, p: None,
                book=rt._book_for(ws_dir))
    assert w1.book is w2.book
    w1.close()
    w2.close()


@_POLICY
def test_share_state_survives_restart(tmp_path, monkeypatch):
    """Persisted share state: a runtime restart must not re-announce
    member sets it already delivered (klanker#146)."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    rt = SyncRuntime()
    rt._announce_sent[("dev-a", "w1")] = (
        frozenset({"dev-a", "dev-b"}), "online", "synced")
    rt._share_state[("spoke", "hub1", "w1")] = (
        frozenset({"dev-a"}), "online", "synced")
    rt._save_share_state()
    rt2 = SyncRuntime()
    assert rt2._announce_sent[("dev-a", "w1")] == (
        frozenset({"dev-a", "dev-b"}), "online", "synced", "")
    assert rt2._share_state[("spoke", "hub1", "w1")] == (
        frozenset({"dev-a"}), "online", "synced", "")


def test_tick_sec_clamped(monkeypatch):
    monkeypatch.setenv("KLANKER_SYNC_TICK_SEC", "0.01")
    import importlib

    import klanker.wssync as wsmod
    try:
        importlib.reload(wsmod)
        assert wsmod.TICK_SEC >= 1.0
    finally:
        monkeypatch.delenv("KLANKER_SYNC_TICK_SEC", raising=False)
        importlib.reload(wsmod)


def test_on_op_never_raises_on_channel_thread(tmp_path):
    """A malformed op frame must not propagate into the channel reader
    thread — it logs and swallows."""
    w = WsSync("w1", tmp_path / "ws", "n", "peer",
               lambda k, p: None)
    w.on_op({"envelopes": [{"v": 1, "actor": "x", "seq": "notanint",
                            "datoms": "garbage"}]})
    w.on_op({"envelopes": "notalist"})
    w.close()


def test_migrated_datoms_sync_across_hosts(link, tmp_path):
    """W13: persona:* and mem:* registered on BOTH ends of the wire —
    import txs on A must converge on B with 0 refusals."""
    from klanker.migrate import _Importer

    imp = _Importer(link.a.conn, link.a.local_node)
    imp.submit("personas", "personas/coder/persona.json", "coder",
               [("persona:coder", "persona:id", "coder", True),
                ("persona:coder", "persona:name", "Coder", True)])
    imp.submit("memory", "memory/N.md", "N",
               [("mem:N", "mem:file", "N.md", True),
                ("mem:N", "mem:title", "Notes", True),
                ("mem:N", "mem:text", "# Notes\n\n- remember me", True)])
    imp.flush()
    link.a.drain()
    link.pump()
    assert _view(link.b.store, "persona:coder")["persona:name"] == "Coder"
    assert "remember me" in _view(link.b.store, "mem:N")["mem:text"]
    refused = link.b.conn.execute(
        "SELECT COUNT(*) FROM refusal").fetchone()[0]
    assert refused == 0


def test_migrate_attrs_seed_on_wssync(link):
    names = {r[0] for r in link.a.conn.execute("SELECT name FROM attr")}
    for a in ("persona:id", "persona:role", "persona:prompt",
              "persona:model", "persona:provider", "persona:archived",
              "persona:deleted", "cfg:key", "cfg:value", "mem:text"):
        assert a in names


def _synced_personas_supported() -> bool:
    try:
        from agents_relay.storeproj import synced_personas  # noqa: F401
    except Exception:  # noqa: BLE001
        return False
    return True


@pytest.mark.skipif(
    not _synced_personas_supported(),
    reason="agents-relay without synced_personas (land Part A first)")
def test_synced_persona_end_to_end_listing_and_delete(link):
    """W15-03 acceptance: A's file crosses WsSync and is visible through
    agents-relay's read union on B; A's delete removes it there."""
    from types import SimpleNamespace

    from agents_relay.workspaces import list_personas
    from klanker.migrate import project_personas

    path = link.a.ws_dir / "personas" / "ops" / "persona.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({
        "name": "Ops", "role": "operations", "system_append": "be terse",
    }), encoding="utf-8")
    project_personas(link.a.conn, link.a.ws_dir, node="nodeA")
    link.a.drain()
    link.pump()
    ws_b = SimpleNamespace(
        id="ws1", dir=link.b.ws_dir, personas=link.b.ws_dir / "personas",
        store_db=link.b.ws_dir / "store.db")
    row = next((r for r in list_personas(ws_b) if r.get("id") == "ops"), None)
    assert row is not None
    assert row["synced"] is True
    assert row["role"] == "operations"
    assert row["prompt"] == "be terse"
    assert row["system_append"] == "be terse"
    assert not (link.b.ws_dir / "personas" / "ops" / "persona.json").exists()

    # The peer write surface is a local override: a partial edit on B keeps
    # the synced portable fields, projects under B's own actor, and wins
    # newer-mtime LWW back on A without a file write-back loop.
    from agents_relay.workspaces import create_persona

    edited = create_persona(ws_b, "ops", {"role": "local ops"})
    assert edited["name"] == "Ops"
    assert edited["system_append"] == "be terse"
    assert project_personas(
        link.b.conn, link.b.ws_dir, node="nodeB")["projected"] == 1
    link.b.drain()
    link.pump()
    view_a = _view(link.a.store, "persona:ops")
    assert view_a["persona:role"] == "local ops"
    assert view_a["persona:name"] == "Ops"
    assert view_a["persona:prompt"] == "be terse"

    path.unlink()
    project_personas(link.a.conn, link.a.ws_dir, node="nodeA")
    link.a.drain()
    link.pump()
    assert [r for r in list_personas(ws_b) if r.get("id") == "ops"] == []

    # B's next live tick still sees the override file it wrote, but its
    # cursor is unchanged — the tombstone must not re-project it back.
    n_tx_b = link.b.conn.execute("SELECT COUNT(*) FROM tx").fetchone()[0]
    assert project_personas(
        link.b.conn, link.b.ws_dir, node="nodeB")["projected"] == 0
    link.b.drain()
    link.pump()
    assert link.b.conn.execute("SELECT COUNT(*) FROM tx").fetchone()[0] == \
        n_tx_b


@pytest.mark.skipif(
    not _synced_personas_supported(),
    reason="agents-relay without synced_personas (land Part A first)")
def test_archived_persona_visible_and_restorable_across_hosts(link):
    """klanker#261: archive is datom state, not a host-local file move.

    A archives after the content projection converged. B sees the same
    archived row without owning the manifest, then B initiates the restore.
    The retraction crosses back and A's active list shows the persona.
    """
    from types import SimpleNamespace

    from agents_relay.workspaces import (
        create_persona, delete_persona, list_archived_personas,
        list_personas, restore_persona)
    from klanker.migrate import project_personas

    ws_a = SimpleNamespace(
        id="ws1", dir=link.a.ws_dir, personas=link.a.ws_dir / "personas",
        store_db=link.a.ws_dir / "store.db",
        host=SimpleNamespace(host_id=lambda: "nodeA"))
    ws_b = SimpleNamespace(
        id="ws1", dir=link.b.ws_dir, personas=link.b.ws_dir / "personas",
        store_db=link.b.ws_dir / "store.db",
        host=SimpleNamespace(host_id=lambda: "nodeB"))

    created = create_persona(ws_a, "ops", {})
    assert created["name"] == "Klanker #1"
    assert project_personas(link.a.conn, link.a.ws_dir, node="nodeA")["projected"] == 1
    link.a.drain()
    link.pump()
    row_b = next((r for r in list_personas(ws_b) if r.get("id") == "ops"), None)
    assert row_b is not None
    assert row_b["name"] == "Klanker #1", "materialized name must sync as a real name"

    assert delete_persona(ws_a, "ops") == "archived"
    # Archive state must not move the manifest into a host-local trash dir.
    assert (link.a.ws_dir / "personas" / "ops" / "persona.json").is_file()
    assert not (link.a.ws_dir / "personas" / ".trash").exists()
    link.a.drain()
    link.pump()

    assert [r for r in list_personas(ws_a) if r.get("id") == "ops"] == []
    assert [r for r in list_personas(ws_b) if r.get("id") == "ops"] == []
    rows_b = list_archived_personas(ws_b)
    row_b = next((r for r in rows_b if r.get("id") == "ops"), None)
    assert row_b is not None
    assert row_b["archive_id"] == "ops"
    assert row_b["name"] == "Klanker #1"
    assert not (link.b.ws_dir / "personas" / "ops" / "persona.json").exists()

    restored = restore_persona(ws_b, "ops")
    assert restored["id"] == "ops"
    link.b.drain()
    link.pump()
    assert any(r.get("id") == "ops" for r in list_personas(ws_a))
    assert any(r.get("id") == "ops" for r in list_personas(ws_b))
    assert list_archived_personas(ws_a) == []
    assert list_archived_personas(ws_b) == []


def test_persona_projection_spoke_to_hub_converges_without_echo_storm(link):
    """A's persona file projects under proj@nodeA, crosses WsSync once,
    and its delete tombstone converges on B without an op-frame storm."""
    from klanker.migrate import project_personas

    path = link.a.ws_dir / "personas" / "ops" / "persona.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({
        "name": "Ops", "role": "operations", "system_append": "be terse",
    }), encoding="utf-8")
    assert project_personas(
        link.a.conn, link.a.ws_dir, node="nodeA")["projected"] == 1
    link.a.drain()
    link.pump()
    view = _view(link.b.store, "persona:ops")
    assert view["persona:name"] == "Ops"
    assert view["persona:role"] == "operations"
    assert view["persona:prompt"] == "be terse"
    n_tx_b = link.b.conn.execute("SELECT COUNT(*) FROM tx").fetchone()[0]
    link.b.drain()
    link.pump()   # FakeLink.pump asserts before ten echo rounds
    assert link.b.conn.execute("SELECT COUNT(*) FROM tx").fetchone()[0] == \
        n_tx_b

    path.unlink()
    assert project_personas(
        link.a.conn, link.a.ws_dir, node="nodeA")["deleted"] == 1
    link.a.drain()
    link.pump()
    assert _view(link.b.store, "persona:ops")[
        "persona:deleted"] is True

    # Restore after the tombstone: the newer live projection retracts it on
    # the peer instead of leaving a permanent zombie suppression.
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({
        "name": "Ops", "role": "operations", "system_append": "be terse",
    }), encoding="utf-8")
    assert project_personas(
        link.a.conn, link.a.ws_dir, node="nodeA")["projected"] == 1
    link.a.drain()
    link.pump()
    assert "persona:deleted" not in _view(link.b.store, "persona:ops")


# ---------- klanker#184: SSE reactivity on incoming sync -------------------


@pytest.fixture
def open_bus():
    """Re-open the relay event bus: serve shutdown tests close the
    module-level singleton (shutdown_all), and suite ordering would
    otherwise strand these tests on a dead bus. Production keeps the bus
    open for the serve lifetime — reset restores that invariant."""
    from agents_relay import events as relay_events

    relay_events.reset_bus()
    yield


def _drain_bus(sub):
    out = []
    while True:
        try:
            item = sub.queue.get_nowait()
        except Exception:  # noqa: BLE001 - empty queue
            break
        if item is None:
            break
        out.append(item)
    return out


@pytest.mark.skipif(
    not _local_origins_supported(),
    reason="agents-store without ops_since(local_origins) "
           "(feat/ingest-local-origins)")
def test_on_op_msg_batch_emits_session_and_store_changed(link, tmp_path, open_bus):
    """Incoming msg:* datoms must fan out on the local SSE bus — connected
    UIs re-render instead of waiting for Ctrl+R (klanker#184)."""
    from agents_relay import events as relay_events

    from session_projection import project_session

    class Ev:
        def __init__(self, ts, role, content):
            self.ts, self.type, self.session = ts, "message", "s1"
            self.metadata = {"role": role, "content": content}

    ws_dir = tmp_path / "ws_a"
    ws_dir.mkdir()
    project_session(link.a.conn, ws_dir, "s1", [
        Ev("2026-11-22T12:00:00Z", "user", "sync me"),
    ], node=link.a.local_node)
    sub = relay_events.subscribe()
    try:
        link.a.drain()
        link.pump()
        bus = _drain_bus(sub)
    finally:
        relay_events.unsubscribe(sub)
    session_evs = [e for e in bus if e["kind"] == "session.changed"]
    store_evs = [e for e in bus if e["kind"] == "store.changed"]
    assert session_evs, "msg datoms ingested without session.changed"
    assert store_evs, "op batch ingested without store.changed"
    assert session_evs[0]["workspace"] == "ws1"
    assert session_evs[0]["payload"]["source"] == "sync"
    assert store_evs[0]["workspace"] == "ws1"
    assert store_evs[0]["payload"]["source"] == "sync"
    assert store_evs[0]["payload"]["applied"] > 0


@pytest.mark.skipif(
    not _local_origins_supported(),
    reason="agents-store without ops_since(local_origins) "
           "(feat/ingest-local-origins)")
def test_on_op_a2a_batch_emits_a2a_changed(link, open_bus, monkeypatch):
    """Inbound signed ``a2a_msg:*`` datoms wake the local dispatcher lane
    without blocking the sync worker on persona execution (klanker#348)."""
    import time

    from agents_wire.a2a import sign_a2a_message
    from agents_wire._keys import did_from_secret
    from agents_relay import events as relay_events

    from klanker.a2a_store import append_a2a_message

    seed = bytes(range(32))
    now = time.time()
    env = sign_a2a_message(
        seed,
        message_id="msg-wake-1",
        conversation_id="conv-wake-1",
        root_task_id="root-wake-1",
        parent_message_id=None,
        kind="request",
        sender={"did": did_from_secret(seed), "host_id": "host-a", "ws_id": "ws1", "persona": "A"},
        to={"did": None, "host_id": "host-b", "ws_id": "ws1", "persona": "B"},
        budget={"max_messages": 8, "max_fanout": 3},
        idempotency_key="idem-wake-1",
        issued_at=now,
        expires_at=now + 300,
        nonce="0123456789abcdef",
        payload={"subject": "wake", "text": "hello"},
    )
    monkeypatch.setattr("klanker.a2a_store.local_node_id", lambda: link.a.local_node)
    # A2A is correctly privileged on the op lane: legacy unsigned frames
    # refuse, so this wiring probe uses a real device-signed op frame and
    # pins the embedded persona signer through the fleet-key trust lane.
    from agents_relay.devicekeys import ensure_device_key

    frame_did = ensure_device_key()
    monkeypatch.setattr(
        "klanker.oplog_auth.store_fleet_key_directory",
        lambda _conn: {
            did_from_secret(seed): {"active": True, "role": "host"},
            frame_did: {"active": True, "role": "host"},
        },
    )
    append_a2a_message(link.a.conn, env, now=now)
    sub = relay_events.subscribe()
    try:
        link.a.drain()
        link.pump()
        bus = _drain_bus(sub)
    finally:
        relay_events.unsubscribe(sub)
    evs = [e for e in bus if e["kind"] == "a2a.changed"]
    assert evs, "a2a datoms ingested without a2a.changed"
    assert evs[0]["workspace"] == "ws1"
    assert evs[0]["payload"] == {"source": "sync"}
    assert [e for e in bus if e["kind"] == "store.changed"]


def test_on_op_persona_batch_emits_persona_changed(link, open_bus):
    """Incoming persona:* datoms invalidate the persona lane with exactly
    the sync marker payload — UIs re-pull personas without Ctrl+R."""
    from agents_relay import events as relay_events

    from klanker.migrate import project_personas

    path = link.a.ws_dir / "personas" / "ops" / "persona.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"name": "Ops"}), encoding="utf-8")
    project_personas(link.a.conn, link.a.ws_dir, node="nodeA")
    sub = relay_events.subscribe()
    try:
        link.a.drain()
        link.pump()
        bus = _drain_bus(sub)
    finally:
        relay_events.unsubscribe(sub)
    persona_evs = [e for e in bus if e["kind"] == "persona.changed"]
    assert persona_evs, "persona datoms ingested without persona.changed"
    assert persona_evs[0]["workspace"] == "ws1"
    assert persona_evs[0]["payload"] == {"source": "sync"}
    assert [e for e in bus if e["kind"] == "session.changed"] == []
    assert [e for e in bus if e["kind"] == "store.changed"]


def test_on_op_state_batch_emits_uistate_changed(link, open_bus):
    """Incoming ``state:*`` datoms (synced-store chrome) fan out as
    ``uistate.changed`` with the committed entity rows — the kernel folds
    them onto the ui-state topic for connected shells."""
    from agents_relay import events as relay_events
    from agents_store.ingest import ingest

    from klanker.msgsync import _fresh_ord, actor, next_seq

    entity = "state:workspace/shell:chrome"
    origin = actor("state", link.a.local_node, "workspace/shell:chrome")
    ingest(
        link.a.conn, origin, next_seq(link.a.conn, origin),
        _fresh_ord(link.a.conn, link.a.local_node),
        [
            (entity, "state:scope", "workspace", True),
            (entity, "state:key", "shell:chrome", True),
            (entity, "state:value", json.dumps({"activeTabId": "chat"}), True),
            (entity, "state:rev", "1", True),
        ])
    sub = relay_events.subscribe()
    try:
        link.a.drain()
        link.pump()
        bus = _drain_bus(sub)
    finally:
        relay_events.unsubscribe(sub)
    evs = [e for e in bus if e["kind"] == "uistate.changed"]
    assert evs, "state:* datoms ingested without uistate.changed"
    assert evs[0]["workspace"] == "ws1"
    assert evs[0]["payload"]["source"] == "sync"
    entries = evs[0]["payload"]["entries"]
    row = next(e for e in entries if e["key"] == "shell:chrome")
    assert row["scope"] == "workspace"
    assert row["rev"] == 1
    assert row["value"] == {"activeTabId": "chat"}
    assert row["deleted"] is False
    assert [e for e in bus if e["kind"] == "store.changed"]


def test_on_op_non_msg_batch_emits_only_store_changed(link, open_bus):
    """A batch without msg:/session: attrs still invalidates the store
    lane but must not cry session.changed — the sidebar would re-pull
    session rows on every persona/cfg/mem op (klanker#184)."""
    from agents_relay import events as relay_events

    sub = relay_events.subscribe()
    try:
        link.a.store.transact(
            [Change(e=None, a="title", v="plain")], wrapper="test")
        link.a.drain()
        link.pump()
        bus = _drain_bus(sub)
    finally:
        relay_events.unsubscribe(sub)
    assert [e for e in bus if e["kind"] == "store.changed"]
    assert [e for e in bus if e["kind"] == "session.changed"] == []


def test_on_op_zero_applied_emits_nothing(tmp_path, open_bus):
    """A fully-dupe/refused batch applies zero datoms — no SSE noise."""
    from agents_relay import events as relay_events

    w = WsSync("w1", tmp_path / "ws", "n", "peer", lambda k, p: None)
    sub = relay_events.subscribe()
    try:
        w.on_op({"envelopes": [{"v": 1, "actor": "x", "seq": "bad",
                                "datoms": "garbage"}]})
        bus = _drain_bus(sub)
    finally:
        relay_events.unsubscribe(sub)
        w.close()
    assert [e for e in bus if e["kind"] in
            ("store.changed", "session.changed")] == []


def test_batch_touches_defensive():
    from klanker.wssync import _batch_touches

    assert _batch_touches(
        [{"datoms": [{"e": "m", "a": "msg:text", "v": "hi"}]}],
        ("msg:", "session:"))
    assert _batch_touches(
        [{"datoms": [{"e": "s", "a": "session:host", "v": "d"}]}],
        ("msg:", "session:"))
    assert not _batch_touches(
        [{"datoms": [{"e": "x", "a": "title", "v": "t"}]}],
        ("msg:", "session:"))
    # malformed frames never raise and never match
    assert not _batch_touches("notalist", ("msg:",))
    assert not _batch_touches([{"datoms": "garbage"}], ("msg:",))
    assert not _batch_touches([{"datoms": [{"a": 42}]}], ("msg:",))
    assert not _batch_touches([], ("msg:",))


def test_event_run_ignores_sync_echo(tmp_path, open_bus):
    """Feedback-loop prevention (klanker#184): on_op emits store/persona
    change events with source=sync — the runtime's own tick wake must
    ignore them or every ingested batch would re-trigger a drain cycle.
    Foreign/local change events (no sync source) still wake the tick."""
    import threading
    import time

    from agents_relay import events as relay_events

    from klanker.wssync import SyncRuntime

    rt = SyncRuntime()
    rt._ev_sub = relay_events.subscribe(tag="wssync-test")
    t = threading.Thread(target=rt._event_run, daemon=True)
    t.start()
    try:
        relay_events.emit_event(
            "store.changed", {"source": "sync", "applied": 3},
            workspace="w1")
        relay_events.emit_event(
            "persona.changed", {"source": "sync"}, workspace="w1")
        # negative assertion: give the consumer ample time to misbehave
        deadline = time.time() + 0.8
        while time.time() < deadline and not rt._dirty.is_set():
            time.sleep(0.02)
        assert not rt._dirty.is_set(), \
            "sync echo woke the tick — echo/drain feedback loop"
        relay_events.emit_event(
            "persona.changed", {"action": "update"}, workspace="w1")
        deadline = time.time() + 2.0
        while time.time() < deadline and not rt._dirty.is_set():
            time.sleep(0.02)
        assert rt._dirty.is_set(), \
            "local persona.changed does not wake the projection tick"
        rt._dirty.clear()
        relay_events.emit_event(
            "store.changed", {"action": "append"}, workspace="w1")
        deadline = time.time() + 2.0
        while time.time() < deadline and not rt._dirty.is_set():
            time.sleep(0.02)
        assert rt._dirty.is_set(), \
            "foreign store.changed no longer wakes the tick"
        # klanker#186: sync-echo workspace frames never wake; local PATCHes do
        rt._dirty.clear()
        relay_events.emit_event(
            "workspace.changed", {"action": "announce", "source": "sync"},
            workspace="w1")
        deadline = time.time() + 0.8
        while time.time() < deadline and not rt._dirty.is_set():
            time.sleep(0.02)
        assert not rt._dirty.is_set(), \
            "sync workspace.changed echo woke the tick"
        relay_events.emit_event(
            "workspace.changed", {"action": "update"}, workspace="w1")
        deadline = time.time() + 2.0
        while time.time() < deadline and not rt._dirty.is_set():
            time.sleep(0.02)
        assert rt._dirty.is_set(), \
            "local workspace PATCH no longer wakes the share tick"
    finally:
        rt.stop()


@_POLICY
def test_spoke_ws_frames_emit_workspace_changed(tmp_path, monkeypatch, open_bus):
    """ws:announce/ws:revoke applied on the spoke must hit the local SSE
    bus — a newly shared workspace appears without Ctrl+R (klanker#184)."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_relay import events as relay_events
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    rt = SyncRuntime()

    class FakeClient:
        hub_id = "hub1"
        device_id = "dev-b"

        def __init__(self):
            self.sent = []
            self.on_ws = None
            self.on_op = None
            self.on_ack = None
            self.on_hello = None

        def send(self, kind, payload):
            self.sent.append((kind, payload))

    client = FakeClient()
    rt.attach_client(client, [])
    sub = relay_events.subscribe()
    try:
        client.on_ws("ws:announce", {
            "ws": "w1", "label": "shared-ws", "owner": "dev-a",
            "sync_hosts": ["dev-a", "dev-b"], "seq": 1})
        bus = _drain_bus(sub)
        announce = [e for e in bus if e["kind"] == "workspace.changed"]
        assert announce, "ws:announce applied without workspace.changed"
        assert announce[0]["workspace"] == "w1"
        assert announce[0]["payload"]["action"] == "announce"
        assert announce[0]["payload"]["source"] == "sync"
        for w in rt._client_workers.get("hub1", []):
            w.close()
        client.on_ws("ws:revoke", {"ws": "w1", "seq": 2})
        bus = _drain_bus(sub)
        revoke = [e for e in bus if e["kind"] == "workspace.changed"]
        assert revoke, "ws:revoke applied without workspace.changed"
        assert revoke[0]["workspace"] == "w1"
        assert revoke[0]["payload"]["action"] == "revoke"
        assert revoke[0]["payload"]["source"] == "sync"
    finally:
        relay_events.unsubscribe(sub)


# ---------- klanker#186: rename propagation + spoke adopt guard -----------


def _seed_devices(*device_ids):
    """Register devices.json rows on the current AGENTS_HOST_DIR — the
    reconcile sweep evicts workers/announce marks of unpaired devices,
    which is correct in production but unrealistic in a bare test host."""
    from agents_workspace import Host

    host = Host.from_env()
    host.clients.mkdir(parents=True, exist_ok=True)
    rows = {d: {"label": d, "host_id": f"host-{d}", "role": "host",
                "created_at": 0, "last_seen": 0} for d in device_ids}
    (host.clients / "devices.json").write_text(
        json.dumps({"devices": rows}), encoding="utf-8")


class _SpokeClient:
    """Channel-client double for spoke-side ws frames (mirror of the
    FakeClient pattern in the klanker#184 tests)."""

    hub_id = "hub1"
    device_id = "dev-b"

    def __init__(self):
        self.sent = []
        self.on_ws = None
        self.on_op = None
        self.on_ack = None
        self.on_hello = None

    def send(self, kind, payload):
        self.sent.append((kind, payload))


def _close_runtime(rt):
    for w in rt._workers():
        try:
            w.close()
        except Exception:  # noqa: BLE001
            pass


@_POLICY
def test_payload_policy_invalid_values_fail_closed():
    from klanker.wssync import _payload_policy

    assert _payload_policy({"sync_policy": "bogus"}, current="synced") == "shared"
    assert _payload_policy({"sync_policy": "local"}, current="synced") == "shared"
    assert _payload_policy({}, current="shared") == "shared"
    assert _payload_policy({"sync_policy": "synced"}, current="shared") == "shared"
    assert _payload_policy({"sync_policy": "synced"}, current="synced") == "synced"


@_POLICY
def test_shared_policy_fans_out_and_legacy_announce_cannot_downgrade(
        tmp_path, monkeypatch):
    """Invite redemption reclassifies the room as shared on the hub, the
    desired-state announce carries that policy to spokes, and an older
    peer frame without the field cannot silently reopen the boundary."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "hubhost"))
    from agents_relay.devices import mint_device
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime, ws_grant_apply

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws = host.create("w1", label="room")
    host.update_workspace(
        "w1", sync_policy="synced", sync_hosts=["dev-a"],
        execution={"owner": "dev-a", "failover": "none"})
    mint_device("dev-a", role="host")
    mint_device("dev-b", role="ws_member", allowlist=["w1"])
    rt_hub = SyncRuntime()
    hub = _FakeShareHub()
    rt_hub.attach_hub(hub, {"w1": {"dir": ws.dir,
                                   "hosts": frozenset({"dev-a"}),
                                   "label": "room"}}, "hubNode")

    ws_grant_apply("dev-b", "w1", "dev-a")
    assert host.workspace("w1").sync_policy == "shared"
    rt_hub._reconcile_shares()
    frames = [p for p in hub.published
              if p[0] == "dev-b" and p[1] == "ws:announce"]
    assert frames, "grant never fanned out to the guest"
    assert frames[-1][2]["sync_policy"] == "shared"

    # Legacy owner frames simply lack sync_policy.  The hub preserves the
    # current shared state instead of defaulting back to synced.
    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "label": "room", "owner": "dev-a",
        "sync_hosts": ["dev-a", "dev-b"], "seq": 99})
    assert host.workspace("w1").sync_policy == "shared"

    # A stale pre-grant owner frame can explicitly carry synced while the
    # invite redeem is already closing the room. That race must latch shared
    # too; wire policy has no automatic shared -> synced downgrade.
    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "label": "room", "owner": "dev-a",
        "sync_hosts": ["dev-a", "dev-b"], "sync_policy": "synced",
        "seq": 100})
    assert host.workspace("w1").sync_policy == "shared"

    # A spoke applies the carried shared policy, and a later legacy frame
    # missing the field cannot downgrade it either.
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "spokehost"))
    shost = Host.from_env()
    shost.dir.mkdir(parents=True, exist_ok=True)
    rt_spoke = SyncRuntime()
    client = _SpokeClient()
    rt_spoke.attach_client(client, [])
    client.on_ws("ws:announce", dict(frames[-1][2]))
    assert shost.workspace("w1").sync_policy == "shared"
    legacy = dict(frames[-1][2])
    legacy.pop("sync_policy", None)
    legacy["seq"] = int(legacy.get("seq") or 0) + 1
    client.on_ws("ws:announce", legacy)
    assert shost.workspace("w1").sync_policy == "shared"
    _close_runtime(rt_hub)
    _close_runtime(rt_spoke)


@_POLICY
def test_privacy_reconcile_runs_only_without_upstream_hub_authority(
        tmp_path, monkeypatch):
    """The legacy-guest heal reads the LOCAL paired-device registry. On a
    spoke those ids belong to the upstream hub's namespace, so running the
    heal there would mark every owner-fleet host as unknown and wrongly turn
    private synced workspaces shared. Pure hubs keep the strict reconcile."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    import agents_relay.channel_client as channel_client
    import klanker.wssync as wssync

    calls = []
    monkeypatch.setattr(
        wssync, "reconcile_workspace_privacy",
        lambda: calls.append(True) or {})
    monkeypatch.setattr(wssync, "sync_workspaces", lambda: {})
    monkeypatch.setattr(
        wssync.SyncRuntime, "_attach_new_hubs", lambda _self: None)
    monkeypatch.setattr(
        wssync.SyncRuntime, "_adopt_ready_collisions", lambda _self: None)

    rt = wssync.SyncRuntime()
    rt._hub = _FakeShareHub()

    monkeypatch.setattr(channel_client, "_load_hubs", lambda: {})
    rt._reconcile_shares()
    assert calls == [True]

    calls.clear()
    monkeypatch.setattr(
        channel_client, "_load_hubs", lambda: {"upstream-hub": {}})
    rt._reconcile_shares()
    assert calls == []


@_POLICY
def test_rename_on_hub_propagates_to_spoke(tmp_path, monkeypatch):
    """W15-04 acceptance: renaming the shared ws on the hub re-fires
    ws:announce within the existing reconcile discipline, and the spoke
    applies the new label in place — no other ws field is reset."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "hubhost"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    # -- hub side: shared ws labeled "default", initial announce -------
    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws = host.create("w1", label="default")
    host.update_workspace(
        "w1", sync_policy="synced", sync_hosts=["dev-a", "dev-b"],
        execution={"owner": "dev-a"})
    _seed_devices("dev-a", "dev-b")
    rt_hub = SyncRuntime()
    hub = _FakeShareHub()
    rt_hub.attach_hub(hub, {"w1": {"dir": ws.dir,
                                   "hosts": frozenset({"dev-a", "dev-b"}),
                                   "label": "default"}}, "hubNode")
    rt_hub._ensure_announced(hub, "dev-b")
    first = [p for p in hub.published
             if p[0] == "dev-b" and p[1] == "ws:announce"]
    assert len(first) == 1
    assert first[0][2]["label"] == "default"

    # -- spoke side: adopt the share ----------------------------------
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "spokehost"))
    shost = Host.from_env()
    shost.dir.mkdir(parents=True, exist_ok=True)
    rt_spoke = SyncRuntime()
    client = _SpokeClient()
    rt_spoke.attach_client(client, [])
    client.on_ws("ws:announce", dict(first[0][2]))
    assert shost.workspace("w1").label == "default"

    # -- rename on the hub: reconcile must re-emit exactly one frame --
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "hubhost"))
    Host.from_env().update_workspace("w1", label="online")
    hub.published.clear()
    rt_hub._reconcile_shares()
    reannounce = [p for p in hub.published
                  if p[0] == "dev-b" and p[1] == "ws:announce"]
    assert len(reannounce) == 1
    assert reannounce[0][2]["label"] == "online"
    assert reannounce[0][2]["sync_hosts"] == ["dev-a", "dev-b"]

    # unchanged label: no duplicate frames on further reconciles/sweeps
    hub.published.clear()
    rt_hub._reconcile_shares()
    rt_hub._ensure_announced(hub, "dev-b")
    assert [p for p in hub.published if p[1] == "ws:announce"] == []

    # -- spoke applies the rename in place; nothing else resets -------
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "spokehost"))
    before = Host.from_env().workspace("w1")
    client.on_ws("ws:announce", dict(reannounce[0][2]))
    after = Host.from_env().workspace("w1")
    assert after.label == "online"
    assert after.sync_policy == "synced"
    assert set(after.sync_hosts) == {"dev-a", "dev-b"}
    assert (after.execution or {}).get("owner") == "dev-a"
    assert str(getattr(after, "workdir", "") or "") == \
        str(getattr(before, "workdir", "") or "")
    # idempotent: one worker per ws, even after the re-announce
    assert len([w for w in rt_spoke._client_workers["hub1"]
                if w.ws_id == "w1"]) == 1
    _close_runtime(rt_hub)
    _close_runtime(rt_spoke)


@_POLICY
def test_announce_fingerprint_stable_no_duplicate_frames(
        tmp_path, monkeypatch):
    """Unchanged (member-set, label) never re-fires ws:announce — the
    fire-once discipline holds across repeated ensure sweeps."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws = host.create("w1", label="stable")
    host.update_workspace(
        "w1", sync_policy="synced", sync_hosts=["dev-a"],
        execution={"owner": "dev-a"})
    _seed_devices("dev-a", "dev-b")
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {"w1": {"dir": ws.dir,
                               "hosts": frozenset({"dev-a"}),
                               "label": "stable"}}, "hubNode")
    rt._ensure_announced(hub, "dev-a")
    rt._ensure_announced(hub, "dev-a")
    rt._reconcile_shares()
    rt._ensure_announced(hub, "dev-a")
    frames = [p for p in hub.published if p[1] == "ws:announce"]
    assert len(frames) == 1
    # a member-set change still re-fires (regression: fingerprint is not
    # label-only)
    host.update_workspace("w1", sync_hosts=["dev-a", "dev-b"])
    hub.published.clear()
    rt._reconcile_shares()
    frames = [p for p in hub.published if p[1] == "ws:announce"]
    assert len(frames) == 2  # dev-a (widened set) + dev-b (new member)
    _close_runtime(rt)


@_POLICY
def test_spoke_announce_collision_local_ws_not_adopted(
        tmp_path, monkeypatch, open_bus):
    """Spoke adopt guard (klanker#186): ws:announce for an id that exists
    locally with local policy / no share membership is NOT silently
    adopted — loud log + a collision event the UI/CLI can surface."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_relay import events as relay_events
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    local_ws = host.create("default", label="mine")   # local-only, never shared
    _append_trace(local_ws.dir, [_trace_event(event_id="evt_local_default")])
    rt = SyncRuntime()
    client = _SpokeClient()
    rt.attach_client(client, [])
    sub = relay_events.subscribe()
    try:
        client.on_ws("ws:announce", {
            "ws": "default", "label": "online", "owner": "dev-a",
            "sync_hosts": ["dev-a", "dev-b"], "seq": 1})
        bus = _drain_bus(sub)
    finally:
        relay_events.unsubscribe(sub)
    ws = host.workspace("default")
    assert ws.sync_policy == "local"          # NOT adopted
    assert not (ws.sync_hosts or ())
    assert ws.label == "mine"                 # label untouched
    assert (ws.execution or {}).get("owner") in (None, "")
    assert [w for w in rt._client_workers.get("hub1", [])
            if w.ws_id == "default"] == []    # no sync worker spawned
    collision = [e for e in bus
                 if e["kind"] == "workspace.changed"
                 and e["payload"].get("action") == "collision"]
    assert collision, "silent adoption refused without a loud signal"
    assert collision[0]["workspace"] == "default"
    assert collision[0]["payload"]["source"] == "sync"


@_POLICY
def test_spoke_reannounce_idempotent_for_member(tmp_path, monkeypatch):
    """A ws already in the share takes re-announces idempotently: same
    member set, same label, still exactly one worker, policy intact."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    rt = SyncRuntime()
    client = _SpokeClient()
    rt.attach_client(client, [])
    frame = {"ws": "w1", "label": "shared-ws", "owner": "dev-a",
             "sync_hosts": ["dev-a", "dev-b"], "seq": 1}
    client.on_ws("ws:announce", dict(frame))
    client.on_ws("ws:announce", dict(frame, seq=2))
    ws = host.workspace("w1")
    assert ws.sync_policy == "synced"
    assert set(ws.sync_hosts) == {"dev-a", "dev-b"}
    assert ws.label == "shared-ws"
    assert (ws.execution or {}).get("owner") == "dev-a"
    assert len([w for w in rt._client_workers["hub1"]
                if w.ws_id == "w1"]) == 1
    _close_runtime(rt)


@_POLICY
def test_spoke_explicit_optin_after_collision(tmp_path, monkeypatch):
    """Resolution path: once the user explicitly opts the local ws into
    the share (synced policy, as share/join flows write), a re-announce
    applies normally — the guard blocks only SILENT adoption."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    local_ws = host.create("default", label="mine")
    _append_trace(local_ws.dir, [_trace_event(event_id="evt_local_optin")])
    rt = SyncRuntime()
    client = _SpokeClient()
    rt.attach_client(client, [])
    frame = {"ws": "default", "label": "online", "owner": "dev-a",
             "sync_hosts": ["dev-a", "dev-b"], "seq": 1}
    client.on_ws("ws:announce", dict(frame))
    assert host.workspace("default").sync_policy == "local"
    # explicit opt-in (what `workspace share` writes), then re-announce
    host.update_workspace(
        "default", sync_policy="synced", sync_hosts=["dev-b"])
    client.on_ws("ws:announce", dict(frame, seq=2))
    ws = host.workspace("default")
    assert ws.label == "online"
    assert set(ws.sync_hosts) == {"dev-a", "dev-b"}
    assert (ws.execution or {}).get("owner") == "dev-a"
    _close_runtime(rt)


@_POLICY
def test_spoke_empty_stock_default_adopts_announce(tmp_path, monkeypatch):
    """Fresh hosts start with an empty local `default`; that stock shell is
    not independent user data and must adopt guest invites cleanly."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    host.create("default", label="mine")
    rt = SyncRuntime()
    client = _SpokeClient()
    rt.attach_client(client, [])
    client.on_ws("ws:announce", {
        "ws": "default", "label": "online", "owner": "dev-a",
        "sync_hosts": ["dev-a", "dev-b"], "seq": 1})
    ws = host.workspace("default")
    assert ws.sync_policy == "synced"
    assert ws.label == "online"
    assert set(ws.sync_hosts) == {"dev-a", "dev-b"}
    assert (ws.execution or {}).get("owner") == "dev-a"
    assert rt.pending_collisions("default") == []
    _close_runtime(rt)


@_POLICY
def test_spoke_explicit_join_marker_adopts_nonempty_ws(tmp_path, monkeypatch):
    """`workspace join` / `/v1/hub/connect` is explicit consent: its durable
    pending-adopt marker wins even when the same-id ws has local data."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws0 = host.create("default", label="mine")
    _append_trace(ws0.dir, [_trace_event(event_id="evt_join_local")])
    rt = SyncRuntime()
    rt.note_pending_adopt("hub1", "default")
    client = _SpokeClient()
    rt.attach_client(client, [])
    client.on_ws("ws:announce", {
        "ws": "default", "label": "online", "owner": "dev-a",
        "sync_hosts": ["dev-a", "dev-b"], "seq": 1})
    ws = host.workspace("default")
    assert ws.sync_policy == "synced"
    assert ws.label == "online"
    assert (ws.execution or {}).get("owner") == "dev-a"
    assert ("hub1", "default") not in rt._pending_adopts
    _close_runtime(rt)


@_POLICY
def test_spoke_collision_persists_and_explicit_adopt_needs_no_second_frame(
        tmp_path, monkeypatch, open_bus):
    """A genuine independent local ws refuses once, persists the desired
    frame, and an explicit adopt applies that exact frame locally — the hub
    does not need to re-announce (the old deadlock)."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_relay import events as relay_events
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws0 = host.create("default", label="mine")
    _append_trace(ws0.dir, [_trace_event(event_id="evt_collision_local")])
    rt = SyncRuntime()
    client = _SpokeClient()
    rt.attach_client(client, [])
    frame = {"ws": "default", "label": "online", "owner": "dev-a",
             "sync_hosts": ["dev-a", "dev-b"], "seq": 1}
    sub = relay_events.subscribe()
    try:
        client.on_ws("ws:announce", dict(frame))
        bus = _drain_bus(sub)
    finally:
        relay_events.unsubscribe(sub)
    assert host.workspace("default").sync_policy == "local"
    rows = rt.pending_collisions("default")
    assert len(rows) == 1
    assert rows[0]["frame"]["label"] == "online"
    assert rows[0]["frame"]["sync_hosts"] == ["dev-a", "dev-b"]
    collision = [e for e in bus if e["kind"] == "workspace.changed"
                 and e["payload"].get("action") == "collision"]
    assert collision
    assert collision[0]["payload"]["ws"] == "default"
    assert collision[0]["payload"]["label"] == "online"
    assert collision[0]["payload"]["hub"] == "hub1"
    # durable across runtime reconstruction before any explicit adopt
    rt_reloaded = SyncRuntime()
    assert rt_reloaded.pending_collisions("default")

    # apply the stored frame directly — no second inbound ws:announce
    assert rt.adopt_pending_collision("default") is True
    ws = host.workspace("default")
    assert ws.sync_policy == "synced"
    assert ws.label == "online"
    assert set(ws.sync_hosts) == {"dev-a", "dev-b"}
    assert (ws.execution or {}).get("owner") == "dev-a"
    assert rt.pending_collisions("default") == []
    assert len([w for w in rt._client_workers["hub1"]
                if w.ws_id == "default"]) == 1
    _close_runtime(rt)


@_POLICY
def test_spoke_synced_flip_applies_collision_before_owner_normalize(
        tmp_path, monkeypatch):
    """Sharing-tab opt-in applies the stored foreign-owned frame before the
    management hook stamps this device as owner — regression for the re-share
    deadlock and the non-owner upstream announce refusal."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker import mgmt
    from klanker.wssync import SyncRuntime, _set_runtime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws0 = host.create("default", label="mine")
    _append_trace(ws0.dir, [_trace_event(event_id="evt_flip_local")])
    host.clients.mkdir(parents=True, exist_ok=True)
    (host.clients / "hubs.json").write_text(json.dumps({"hubs": {
        "hub1": {"device_id": "dev-b", "hub_url": "http://hub"}}}),
        encoding="utf-8")
    rt = SyncRuntime()
    client = _SpokeClient()
    rt.attach_client(client, [])
    client.on_ws("ws:announce", {
        "ws": "default", "label": "online", "owner": "dev-a",
        "sync_hosts": ["dev-a", "dev-b"], "seq": 1})
    assert rt.pending_collisions("default")
    host.update_workspace(
        "default", sync_policy="synced", sync_hosts=["dev-b"])
    _set_runtime(rt)
    try:
        mgmt.ws_policy_changed("default")
    finally:
        _set_runtime(None)
    ws = host.workspace("default")
    assert ws.sync_policy == "synced"
    assert ws.label == "online"
    assert set(ws.sync_hosts) == {"dev-a", "dev-b"}
    assert (ws.execution or {}).get("owner") == "dev-a"
    assert rt.pending_collisions("default") == []
    _close_runtime(rt)


@_POLICY
def test_spoke_post_revoke_same_owner_reshare_adopts_after_restart(
        tmp_path, monkeypatch):
    """ws:revoke freezes the ws but leaves durable provenance; a later
    same-owner ws:announce re-adopts even across a sync-runtime restart."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    rt = SyncRuntime()
    client = _SpokeClient()
    rt.attach_client(client, [])
    client.on_ws("ws:announce", {
        "ws": "w1", "label": "online", "owner": "dev-a",
        "sync_hosts": ["dev-a", "dev-b"], "seq": 1})
    client.on_ws("ws:revoke", {"ws": "w1", "seq": 2})
    assert host.workspace("w1").sync_policy == "local"
    assert rt._revoked_shares[("hub1", "w1")]["owner"] == "dev-a"
    _close_runtime(rt)

    rt2 = SyncRuntime()
    assert rt2._revoked_shares[("hub1", "w1")]["owner"] == "dev-a"
    client2 = _SpokeClient()
    rt2.attach_client(client2, [])
    client2.on_ws("ws:announce", {
        "ws": "w1", "label": "online-again", "owner": "dev-a",
        "sync_hosts": ["dev-a", "dev-b"], "seq": 3})
    ws = host.workspace("w1")
    assert ws.sync_policy == "synced"
    assert ws.label == "online-again"
    assert (ws.execution or {}).get("owner") == "dev-a"
    assert rt2.pending_collisions("w1") == []
    _close_runtime(rt2)


@_POLICY
def test_legacy_share_state_rows_without_labels_load_cleanly(
        tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.clients.mkdir(parents=True, exist_ok=True)
    (host.clients / "share_state.json").write_text(json.dumps({
        "announce_sent": [
            {"key": ["dev-a", "w1"], "hosts": ["dev-a", "dev-b"]}],
        "share_state": [
            {"key": ["spoke", "hub1", "w1"], "hosts": ["dev-b"]}],
        "pending_revokes": [], "policy_seq": {}, "policy_seen": [],
    }), encoding="utf-8")
    rt = SyncRuntime()
    assert rt._announce_sent[("dev-a", "w1")] == (
        frozenset({"dev-a", "dev-b"}), "", "", "")
    assert rt._share_state[("spoke", "hub1", "w1")] == (
        frozenset({"dev-b"}), "", "", "")
    assert rt._pending_adopts == {}
    assert rt._revoked_shares == {}
    assert rt._collisions == {}


@_POLICY
def test_hub_owner_rapid_renames_no_echo_revert_and_local_sse(
        tmp_path, monkeypatch, open_bus):
    """v1->v2->v3 owner announces fan out to peers, emit hub-local SSE, and
    never echo back to the owner when the hub did not widen membership."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_relay import events as relay_events
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")
    sub = relay_events.subscribe()
    try:
        hub.ws_handler("dev-a", "ws:announce", {
            "ws": "w1", "label": "v1", "owner": "dev-a",
            "sync_hosts": ["dev-a", "dev-b"], "seq": 1})
        _drain_bus(sub)  # provisioning event; assertions below are renames
        hub.published.clear()
        hub.ws_handler("dev-a", "ws:announce", {
            "ws": "w1", "label": "v2", "owner": "dev-a",
            "sync_hosts": ["dev-a", "dev-b"], "seq": 2})
        hub.ws_handler("dev-a", "ws:announce", {
            "ws": "w1", "label": "v3", "owner": "dev-a",
            "sync_hosts": ["dev-a", "dev-b"], "seq": 3})
        bus = _drain_bus(sub)
    finally:
        relay_events.unsubscribe(sub)
    assert host.workspace("w1").label == "v3"
    owner_frames = [p for p in hub.published
                    if p[0] == "dev-a" and p[1] == "ws:announce"]
    assert owner_frames == []
    peer_frames = [p for p in hub.published
                   if p[0] == "dev-b" and p[1] == "ws:announce"]
    assert [p[2]["label"] for p in peer_frames] == ["v2", "v3"]
    events = [e for e in bus if e["kind"] == "workspace.changed"]
    assert len(events) == 2
    assert [e["payload"].get("action") for e in events] == [
        "announce", "announce"]
    assert all(e["payload"].get("source") == "sync" for e in events)
    assert all(e["workspace"] == "w1" for e in events)
    sent = rt._announce_sent[("dev-a", "w1")]
    assert sent[:3] == (frozenset({"dev-a", "dev-b"}), "v3", "synced")
    assert len(sent) == 4 and sent[3]  # metadata digest participates
    _close_runtime(rt)


@_POLICY
def test_hub_echoes_to_sender_when_membership_widened(tmp_path, monkeypatch):
    """The no-echo rule applies ONLY when members == offered. If the hub
    widened the member set (adding owner/sender), the owner MUST get the
    corrected frame back or it keeps an under-set member list."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")
    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "label": "v1", "owner": "dev-a",
        "sync_hosts": ["dev-a", "dev-b"], "seq": 1})
    hub.published.clear()
    # Owner offers a set missing itself — the hub always keeps sender+owner
    # in the member set, so members != offered and the corrected frame MUST
    # echo back to the owner or it keeps an under-set member list.
    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "label": "v2", "owner": "dev-a",
        "sync_hosts": ["dev-b"], "seq": 2})
    owner_frames = [p for p in hub.published
                    if p[0] == "dev-a" and p[1] == "ws:announce"]
    assert len(owner_frames) == 1
    assert sorted(owner_frames[0][2]["sync_hosts"]) == ["dev-a", "dev-b"]
    _close_runtime(rt)


@_POLICY
def test_returning_device_learns_that_the_owner_changed(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker import wssync
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(wssync, "_device_role", lambda _device: "host")
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")
    frame = {"ws": "w1", "label": "v1", "owner": "dev-a", "sync_hosts": ["dev-a", "dev-b"]}
    hub.ws_handler("dev-a", "ws:announce", {**frame, "seq": 1})
    host.update_workspace("w1", execution={"owner": host.host_id()})
    rt._reconcile_shares()  # dev-a is off and never gets this one
    hub.published.clear()
    hub.ws_handler("dev-a", "ws:announce", {
        **frame, "sync_hosts": ["dev-a", "dev-b", host.host_id()], "seq": 2})
    assert host.workspace("w1").execution["owner"] == host.host_id()
    told = [p[2]["owner"] for p in hub.published
            if p[0] == "dev-a" and p[1] == "ws:announce"]
    assert told == [host.host_id()]
    _close_runtime(rt)


# ---------- W16E trace-event sync hardening --------------------------------


def test_trace_events_three_node_fanout_per_peer_and_zero_echo(tmp_path):
    """A -> hub -> B+C: acking B advances only B's per-peer cursor; C can
    still drain the same forwarded row. The origin peer A gets no echo."""
    dir_a = tmp_path / "a"
    dir_hub = tmp_path / "hub"
    out_a, out_ha, out_hb, out_hc = [], [], [], []
    a = WsSync("ws1", dir_a, "nodeA", "hub",
               lambda k, p: out_a.append((k, p)), origin_only=True)
    ha = WsSync("ws1", dir_hub, "nodeHub", "nodeA",
                lambda k, p: out_ha.append((k, p)),
                forward_events=True)
    hb = WsSync("ws1", dir_hub, "nodeHub", "nodeB",
                lambda k, p: out_hb.append((k, p)),
                forward_events=True)
    hc = WsSync("ws1", dir_hub, "nodeHub", "nodeC",
                lambda k, p: out_hc.append((k, p)),
                forward_events=True)
    try:
        _append_trace(dir_a, [_trace_event(event_id="evt_fanout")])
        assert a.drain_events() == 1
        payload = out_a[0][1]
        ha.on_events(payload)
        assert ("ack", {"ws": "ws1", "kind": "event", "cursor": 1}) in out_ha
        out_ha.clear()

        assert hb.drain_events() == 1
        b_payload = out_hb[0][1]
        assert [e["event_id"] for e in b_payload["envelopes"][0]["events"]] == ["evt_fanout"]
        hb.on_ack({"kind": "event", "cursor": b_payload["batch_cursor"]})
        assert not hb._event_pending_path().exists()

        # The crucial multi-peer regression: B's ack must not consume C's
        # cursor or drop the forward-journal row before C drains it.
        assert hc.drain_events() == 1
        c_payload = out_hc[0][1]
        assert [e["event_id"] for e in c_payload["envelopes"][0]["events"]] == ["evt_fanout"]
        assert hb._event_state_path().name != hc._event_state_path().name
        assert hb._event_state_path().exists()
        assert hc._event_pending_path().exists()

        # A -> hub -> A is silent: the origin source is filtered out of the
        # forward journal, and replicated rows in hub traces are not resynced.
        assert ha.drain_events() == 0
        assert [k for k, _ in out_ha if k == "op"] == []
    finally:
        for worker in (a, ha, hb, hc):
            worker.close()


def test_trace_event_batch_cap_and_shrunk_file_offset_reset(tmp_path):
    from klanker.wssync import EVENT_BATCH_MAX_ROWS

    ws_dir = tmp_path / "ws"
    sent = []
    w = WsSync("ws1", ws_dir, "nodeA", "hub",
               lambda k, p: sent.append((k, p)))
    try:
        rows = [_trace_event(event_id=f"evt_cap_{i}") for i in range(EVENT_BATCH_MAX_ROWS + 5)]
        path = _append_trace(ws_dir, rows)
        assert w.drain_events() == 1
        first = sent[-1][1]
        assert len(first["envelopes"][0]["events"]) == EVENT_BATCH_MAX_ROWS
        w.on_ack({"kind": "event", "cursor": first["batch_cursor"]})
        assert w.drain_events() == 2
        second = sent[-1][1]
        assert len(second["envelopes"][0]["events"]) == 5
        w.on_ack({"kind": "event", "cursor": second["batch_cursor"]})
        state = json.loads(w._event_state_path().read_text(encoding="utf-8"))
        assert state["files"][path.name] == path.stat().st_size

        # Rewrite the file shorter than the committed cursor. The next scan
        # must rewind instead of stalling forever at a dead offset.
        padding = "x" * 4096
        _append_trace(ws_dir, [_trace_event(event_id="evt_long", metadata={"pad": padding})])
        assert w.drain_events() == 3
        w.on_ack({"kind": "event", "cursor": 3})
        before = json.loads(w._event_state_path().read_text(encoding="utf-8"))["files"][path.name]
        short = json.dumps(_trace_event(event_id="evt_shrunk")) + "\n"
        path.write_text(short, encoding="utf-8")
        assert path.stat().st_size < before
        sent.clear()
        assert w.drain_events() == 4
        assert sent and sent[-1][1]["envelopes"][0]["events"][0]["event_id"] == "evt_shrunk"
    finally:
        w.close()


def test_trace_event_poison_row_quarantined_valid_row_acked(tmp_path):
    from agents_sync.opdist import pack_events

    ws_dir = tmp_path / "ws"
    sent = []
    w = WsSync("ws1", ws_dir, "nodeHub", "nodeA",
               lambda k, p: sent.append((k, p)))
    try:
        valid = _trace_event(event_id="evt_valid")
        # strict v2 validation refuses a non-canonical hlc — the ISO
        # event ts is not HLC shape, so the wire-correct fixture leaves
        # the envelope hlc empty (klanker#324 contract tightening).
        env = pack_events([valid], "nodeA", seq=1, hlc="")
        env["events"].append({"event_id": "evt_bad", "type": "chat_reaction"})
        w.on_events({
            "v": 2, "ws": "ws1", "op": "events", "batch_cursor": 7,
            "envelopes": [env],
        })
        assert ("ack", {"ws": "ws1", "kind": "event", "cursor": 7}) in sent
        rows = _trace_rows(ws_dir)
        assert [r["event_id"] for r in rows] == ["evt_valid"]
        quarantine = w._event_quarantine_path().read_text(encoding="utf-8")
        assert "evt_bad" in quarantine
        assert "malformed event row" in quarantine
    finally:
        w.close()


def test_on_events_replicated_trace_emits_session_changed(tmp_path, open_bus):
    from agents_relay import events as relay_events

    src_dir = tmp_path / "src"
    dst_dir = tmp_path / "dst"
    out_src = []
    src = WsSync("ws1", src_dir, "nodeA", "hub",
                 lambda k, p: out_src.append((k, p)))
    dst = WsSync("ws1", dst_dir, "nodeHub", "nodeA",
                 lambda k, p: None)
    try:
        _append_trace(src_dir, [_trace_event(event_id="evt_sse")])
        assert src.drain_events() == 1
        payload = out_src[0][1]
        sub = relay_events.subscribe()
        try:
            dst.on_events(payload)
            bus = _drain_bus(sub)
        finally:
            relay_events.unsubscribe(sub)
        events = [e for e in bus if e["kind"] == "session.changed"]
        assert events
        assert events[0]["workspace"] == "ws1"
        assert events[0]["payload"] == {"source": "sync"}
    finally:
        src.close()
        dst.close()


def test_trace_event_legacy_state_and_pending_migrate_to_peer_files(tmp_path):
    ws_dir = tmp_path / "ws"
    state_dir = ws_dir / "sync_events"
    state_dir.mkdir(parents=True)
    legacy_state = {
        "next_seq": 4,
        "files": {"2026-01-01.jsonl": 123},
    }
    (state_dir / "state.json").write_text(json.dumps(legacy_state), encoding="utf-8")
    legacy_pending = {"seq": 3, "files": {"2026-01-01.jsonl": 100}, "envelopes": []}
    (state_dir / "pending.json").write_text(json.dumps(legacy_pending), encoding="utf-8")
    w = WsSync("ws1", ws_dir, "nodeA", "peer/with separators",
               lambda k, p: None)
    try:
        state = w._load_event_state()
        assert state == legacy_state
        assert not w._legacy_event_state_path().exists()
        assert w._event_state_path().name == "peer_with_separators.state.json"
        w._migrate_legacy_event_pending()
        assert not w._legacy_event_pending_path().exists()
        assert json.loads(w._event_pending_path().read_text(encoding="utf-8")) == legacy_pending
    finally:
        w.close()


def test_trace_event_byte_cap_splits_before_large_row(tmp_path, monkeypatch):
    import klanker.wssync as wssync_mod

    monkeypatch.setattr(wssync_mod, "EVENT_BATCH_MAX_ROWS", 1000)
    monkeypatch.setattr(wssync_mod, "EVENT_BATCH_MAX_BYTES", 700)
    ws_dir = tmp_path / "ws"
    sent = []
    w = WsSync("ws1", ws_dir, "nodeA", "hub",
               lambda k, p: sent.append((k, p)))
    try:
        pad = "x" * 260
        rows = [
            _trace_event(event_id=f"evt_bytes_{i}", metadata={"pad": pad})
            for i in range(4)
        ]
        _append_trace(ws_dir, rows)
        assert w.drain_events() == 1
        events = sent[-1][1]["envelopes"][0]["events"]
        assert 0 < len(events) < 4
        wire_bytes = sum(len(json.dumps(e, separators=(",", ":")).encode("utf-8")) for e in events)
        assert wire_bytes <= 700
    finally:
        w.close()


def test_trace_event_capped_batch_preserves_unscanned_file_offsets(tmp_path):
    ws_dir = tmp_path / "ws"
    sent = []
    w = WsSync("ws1", ws_dir, "nodeA", "hub",
               lambda k, p: sent.append((k, p)))
    try:
        traces = ws_dir / "traces"
        traces.mkdir(parents=True)
        day1 = traces / "2026-01-01.jsonl"
        day2 = traces / "2026-01-02.jsonl"
        day2.write_text(json.dumps(_trace_event(event_id="evt_day2_first")) + "\n", encoding="utf-8")
        assert w.drain_events() == 1
        w.on_ack({"kind": "event", "cursor": 1})
        day2_offset = json.loads(w._event_state_path().read_text(encoding="utf-8"))["files"][day2.name]

        day1.write_text("".join(
            json.dumps(_trace_event(event_id=f"evt_day1_{i}")) + "\n"
            for i in range(100)), encoding="utf-8")
        with day2.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(_trace_event(event_id="evt_day2_second")) + "\n")
        sent.clear()
        assert w.drain_events() == 2
        assert len(sent[-1][1]["envelopes"][0]["events"]) == 100
        w.on_ack({"kind": "event", "cursor": 2})
        state = json.loads(w._event_state_path().read_text(encoding="utf-8"))
        assert state["files"][day2.name] == day2_offset
    finally:
        w.close()


# -- w20b: hub/share ACL hardening -----------------------------------------

def _write_devices(host, rows: dict) -> None:
    """Seed <host>/clients/devices.json directly (roles + allowlists)."""
    import json as _json

    cdir = host.dir / "clients"
    cdir.mkdir(parents=True, exist_ok=True)
    norm = {}
    for did, meta in rows.items():
        norm[did] = {"label": did, "host_id": f"h-{did}",
                     "created_at": 1, "last_seen": 1, **meta}
    (cdir / "devices.json").write_text(
        _json.dumps({"devices": norm}), encoding="utf-8")


@_POLICY
def test_hub_announce_ws_member_cannot_mint_workspace(
        tmp_path, monkeypatch):
    """A guest allowlisted to workspace A must NEVER mint workspace X on
    the hub as owner — the announce is refused before provisioning."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    _write_devices(host, {
        "dev-guest": {"role": "ws_member", "allowlist": ["wA"]}})
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")

    hub.ws_handler("dev-guest", "ws:announce", {
        "ws": "w-evil", "label": "minted-by-guest",
        "sync_hosts": ["dev-guest"], "seq": 1})
    assert not host.workspace_exists("w-evil")


@_POLICY
def test_hub_announce_ws_member_cannot_mutate_existing(
        tmp_path, monkeypatch):
    """Even as a listed member, a ws_member announce must never mutate
    ownership, sync_hosts, or label of an existing hub workspace."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    _write_devices(host, {
        "dev-a": {"role": "host"},
        "dev-guest": {"role": "ws_member", "allowlist": ["w1"]}})
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")

    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "label": "shared-ws",
        "sync_hosts": ["dev-a", "dev-guest"], "seq": 1})
    before = host.workspace("w1")
    assert set(before.sync_hosts) == {"dev-a", "dev-guest"}

    hub.ws_handler("dev-guest", "ws:announce", {
        "ws": "w1", "label": "pwned",
        "sync_hosts": ["dev-guest", "evil"], "seq": 2})
    after = host.workspace("w1")
    assert set(after.sync_hosts) == {"dev-a", "dev-guest"}   # unchanged
    assert (after.execution or {}).get("owner") == "dev-a"
    assert str(getattr(after, "label", "") or "") != "pwned"


@_POLICY
def test_a_server_takes_the_schedules_of_a_new_workspace(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setenv("KLANKER_ALWAYS_ON", "1")
    from agents_workspace import Host
    from klanker.routine import execution_owner_allows
    from klanker.wssync import SyncRuntime, ws_invite_auth

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    _write_devices(host, {"dev-a": {"role": "host"}, "dev-b": {"role": "host"}, "dev-guest": {"role": "ws_member"}})
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")
    frame = {"ws": "w1", "label": "new", "owner": "dev-a", "sync_hosts": ["dev-a"]}
    hub.ws_handler("dev-a", "ws:announce", {**frame, "seq": 1})
    assert execution_owner_allows(host.workspace("w1"))
    told = [p[2]["owner"] for p in hub.published if p[:2] == ("dev-a", "ws:announce")]
    assert told == [host.host_id()]  # so the laptop stops running them
    # The laptop still names, changes and shares its workspace. Others do not.
    assert ws_invite_auth("dev-a", "w1")
    assert not ws_invite_auth("dev-guest", "w1") and not ws_invite_auth("dev-b", "w1")
    hub.ws_handler("dev-a", "ws:announce", {
        **frame, "label": "renamed", "owner": host.host_id(), "sync_hosts": ["dev-a", host.host_id()], "seq": 2})
    assert host.workspace("w1").label == "renamed"
    assert execution_owner_allows(host.workspace("w1"))
    _close_runtime(rt)


def test_hub_announce_host_coowner_allowed(tmp_path, monkeypatch):
    """Two of the operator's own paired host devices share ownership
    surface: a non-owner host-role device may announce for a ws whose
    owner is another host/client device of the same fleet."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    _write_devices(host, {
        "dev-a": {"role": "host"}, "dev-b": {"role": "host"}})
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")

    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "label": "shared-ws",
        "sync_hosts": ["dev-a", "dev-b"], "seq": 1})
    assert (host.workspace("w1").execution or {}).get("owner") == "dev-a"
    hub.ws_handler("dev-b", "ws:announce", {
        "ws": "w1", "label": "shared-ws",
        "sync_hosts": ["dev-a", "dev-b"], "seq": 2})
    # accepted: no drop warning means desired state applies cleanly
    assert set(host.workspace("w1").sync_hosts) == {"dev-a", "dev-b"}
    # ownership is never rewritten by the co-owner announce
    assert (host.workspace("w1").execution or {}).get("owner") == "dev-a"


@_POLICY
def test_hub_announce_unknown_device_not_coowner(tmp_path, monkeypatch):
    """An unpaired device (no registry row) is never a co-owner — the
    pre-w20b non-owner drop contract is preserved."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    _write_devices(host, {"dev-a": {"role": "host"}})
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")

    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "sync_hosts": ["dev-a", "dev-x"], "seq": 1})
    hub.ws_handler("dev-x", "ws:announce", {
        "ws": "w1", "sync_hosts": ["dev-x", "evil"], "seq": 2})
    assert set(host.workspace("w1").sync_hosts) == {"dev-a", "dev-x"}


@_POLICY
def test_hub_owner_leave_transfers_to_host_member(tmp_path, monkeypatch):
    """Owner self-leave is the only way out of the share graph (announce
    always re-adds owner+sender). With another host-role member present,
    ownership transfers deterministically and remaining members are
    re-announced with the new ownership."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    _write_devices(host, {
        "dev-a": {"role": "host"}, "dev-b": {"role": "host"},
        "dev-guest": {"role": "ws_member", "allowlist": ["w1"]}})
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")

    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "label": "shared-ws",
        "sync_hosts": ["dev-a", "dev-b", "dev-guest"], "seq": 1})
    assert (host.workspace("w1").execution or {}).get("owner") == "dev-a"
    hub.published.clear()

    hub.ws_handler("dev-a", "ws:revoke", {"ws": "w1", "seq": 2})
    ws = host.workspace("w1")
    assert (ws.execution or {}).get("owner") == "dev-b"      # transferred
    assert set(ws.sync_hosts) == {"dev-b", "dev-guest"}      # a removed
    # leaver got the confirming revoke
    assert ("dev-a", "ws:revoke") in [(d, k) for d, k, _ in hub.published]
    # remaining members re-announced with the new owner in payload
    reann = [p for p in hub.published
             if p[0] == "dev-b" and p[1] == "ws:announce"]
    assert reann and reann[-1][2]["owner"] == "dev-b"


@_POLICY
def test_hub_owner_leave_dissolves_without_successor(
        tmp_path, monkeypatch):
    """No eligible host/client successor: the share dissolves — guests
    are revoked, the member set empties, but the departed owner stays
    recorded so a later re-share passes the ownership check instead of
    dying on the unowned-ws hijack guard."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    _write_devices(host, {
        "dev-a": {"role": "host"},
        "dev-guest": {"role": "ws_member", "allowlist": ["w1"]}})
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")

    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "label": "shared-ws",
        "sync_hosts": ["dev-a", "dev-guest"], "seq": 1})
    hub.published.clear()
    hub.ws_handler("dev-a", "ws:revoke", {"ws": "w1", "seq": 2})

    ws = host.workspace("w1")
    assert set(ws.sync_hosts or ()) == set()                 # dissolved
    assert ("dev-guest", "ws:revoke") in [
        (d, k) for d, k, _ in hub.published]
    assert (ws.execution or {}).get("owner") == "dev-a"      # provenance
    # re-share by the same owner is not hijack-blocked
    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "label": "shared-ws",
        "sync_hosts": ["dev-a"], "seq": 3})
    assert set(host.workspace("w1").sync_hosts) == {"dev-a"}



@_POLICY
def test_hub_member_self_leave_still_works(tmp_path, monkeypatch):
    """Non-owner member self-leave contract unchanged by w20b."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    _write_devices(host, {"dev-a": {"role": "host"},
                          "dev-b": {"role": "host"}})
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")

    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "sync_hosts": ["dev-a", "dev-b"], "seq": 1})
    hub.ws_handler("dev-b", "ws:revoke", {"ws": "w1", "seq": 2})
    ws = host.workspace("w1")
    assert set(ws.sync_hosts) == {"dev-a"}
    assert (ws.execution or {}).get("owner") == "dev-a"


@_POLICY
def test_hub_announce_nonmember_host_cannot_self_add(tmp_path, monkeypatch):
    """A paired role=host device that is NOT in ws.sync_hosts must
    never self-add or overwrite members via a forged ws:announce."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    _write_devices(host, {
        "dev-a": {"role": "host"},
        "dev-b": {"role": "ws_member", "allowlist": ["w1"]},
        "dev-c": {"role": "host"}})
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")

    hub.ws_handler("dev-a", "ws:announce", {
        "ws": "w1", "sync_hosts": ["dev-a", "dev-b"], "seq": 1})
    hub.ws_handler("dev-c", "ws:announce", {
        "ws": "w1", "label": "rogue", "sync_hosts": ["dev-c"], "seq": 2})
    assert set(host.workspace("w1").sync_hosts) == {"dev-a", "dev-b"}


@_POLICY
def test_acks_reach_the_worker_created_after_a_retire(tmp_path, monkeypatch):
    """Archive/restore left the hub link talking to the closed worker, so its
    batches were never acknowledged and were sent again forever."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    host = Host.from_env()
    ws = host.create("w1", label="One")
    rt = SyncRuntime()

    class FakeClient:
        hub_id = "hub1"
        device_id = "dev-b"
        on_ws = None

        def send(self, kind, payload):
            pass

    client = FakeClient()
    rt.attach_client(client, [("w1", ws.dir)])
    assert rt.retire_workspace_workers("w1") == 1

    acked = []

    class NewWorker:
        ws_id = "w1"

        def on_ack(self, payload):
            acked.append(payload["cursor"])

    rt._client_workers["hub1"].append(NewWorker())
    client.on_ack({"ws": "w1", "cursor": 5})
    assert acked == [5]


@_POLICY
def test_ws_announce_hub_forged_sender_rejected(tmp_path, monkeypatch):
    """Hub-forge falsifier: with strict control verification on, a
    ws:announce claiming an owner device sender but carrying no auth — or
    an auth object signed by the wrong key — is refused and the member
    set never changes, while a validly signed announce applies."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setenv("KLANKER_REQUIRE_SIGNED_WS_CONTROL", "1")
    from nacl.signing import SigningKey

    from agents_keys.store import did_key_from_signing_key
    from agents_wire.control import build_control_auth
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    key = SigningKey.generate()
    did = did_key_from_signing_key(key)
    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    _write_devices(host, {"dev-a": {"role": "host", "pubkey_did": did}})
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")

    def sign(payload, signing_key=key):
        out = dict(payload)
        out["auth"] = build_control_auth(
            out, signer_did=did,
            sign_fn=lambda data: bytes(signing_key.sign(bytes(data)).signature))
        return out

    frame = {"ws": "w1", "label": "shared-ws",
             "sync_hosts": ["dev-a"], "seq": 1}
    hub.ws_handler("dev-a", "ws:announce", sign(frame))
    assert host.workspace_exists("w1")
    assert set(host.workspace("w1").sync_hosts) == {"dev-a"}

    # forged by the hub: claims the owner device, no auth object at all
    hub.ws_handler("dev-a", "ws:announce", {
        **frame, "sync_hosts": ["dev-a", "evil"], "seq": 2})
    assert set(host.workspace("w1").sync_hosts) == {"dev-a"}

    # forged with an invalid signature (wrong key under the owner's did)
    evil_key = SigningKey.generate()
    forged = sign({**frame, "sync_hosts": ["dev-a", "evil"], "seq": 3},
                  signing_key=evil_key)
    hub.ws_handler("dev-a", "ws:announce", forged)
    assert set(host.workspace("w1").sync_hosts) == {"dev-a"}

    # validly signed desired state applies
    hub.ws_handler("dev-a", "ws:announce", sign(
        {**frame, "sync_hosts": ["dev-a", "dev-b"], "seq": 4}))
    assert set(host.workspace("w1").sync_hosts) == {"dev-a", "dev-b"}
    _close_runtime(rt)


@_POLICY
def test_a_device_that_signs_cannot_be_impersonated_without_a_signature(tmp_path, monkeypatch):
    """No switch needed: older devices go on unsigned until they sign once."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.delenv("KLANKER_REQUIRE_SIGNED_WS_CONTROL", raising=False)
    from nacl.signing import SigningKey

    from agents_keys.store import did_key_from_signing_key
    from agents_wire.control import build_control_auth
    from agents_workspace import Host
    from klanker.wssync import SyncRuntime

    key = SigningKey.generate()
    did = did_key_from_signing_key(key)
    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    _write_devices(host, {"dev-a": {"role": "host", "pubkey_did": did}})
    rt = SyncRuntime()
    hub = _FakeShareHub()
    rt.attach_hub(hub, {}, "hubNode")

    def members():
        return set(host.workspace("w1").sync_hosts)

    hub.ws_handler("dev-a", "ws:announce", {"ws": "w1", "sync_hosts": ["dev-a", "dev-b"], "seq": 1})
    assert members() == {"dev-a", "dev-b"}

    signed = {"ws": "w1", "sync_hosts": ["dev-a"], "seq": 2}
    signed["auth"] = build_control_auth(
        signed, signer_did=did, sign_fn=lambda data: bytes(key.sign(bytes(data)).signature))
    hub.ws_handler("dev-a", "ws:announce", signed)
    assert members() == {"dev-a"}

    hub.ws_handler("dev-a", "ws:announce", {"ws": "w1", "sync_hosts": ["dev-a", "evil"], "seq": 3})
    assert members() == {"dev-a"}
    _close_runtime(rt)

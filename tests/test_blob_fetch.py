"""Fetch-on-demand content blobs across workspace peers (klanker#278).

The op log carries references and small metadata only.  The tests below use
WsSync's in-memory two-host harness for reference replication and the real
blob frame codec for body transfer.  No test may pass because a background
sync eagerly copied a body.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
from pathlib import Path
from types import SimpleNamespace

import pytest
from agents_store import connect
from agents_store.code_hash import code_hash_for_impl_ref
from agents_store.grant import grant
from agents_traces.assemble import record_message
from agents_traces.store import TraceStore
from agents_workspace import Host

from klanker.wssync import WsSync

_IMPL = "agents_store.wrappers.markdown.MarkdownWrapper"
_CODE_HASH = code_hash_for_impl_ref(_IMPL)
ART_ID = "art_0123456789abcdef"
SESSION = "ses_blob_fetch"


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
def peer_host(tmp_path, monkeypatch):
    """The receiving peer is a real workspace selected through the env."""
    host_dir = tmp_path / "host"
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host_dir))
    monkeypatch.setenv("AGENTS_WORKSPACE", "w1")
    monkeypatch.delenv("AGENTS_TRACES_DIR", raising=False)
    monkeypatch.delenv("AGENTS_CONTENT_DIR", raising=False)
    monkeypatch.delenv("AGENTS_BLOBS_DIR", raising=False)
    monkeypatch.delenv("AGENTS_RELAY_URL", raising=False)
    monkeypatch.delenv("AGENTS_APPROVAL_TOKEN", raising=False)
    host = Host.from_env()
    ws = host.create(
        "w1", "w1", sync_policy="synced", sync_hosts=["dev-a", "dev-b"])
    return SimpleNamespace(host=host, ws=ws, host_dir=host_dir)


def _spilled_message(ws_dir: Path, body: str):
    store = TraceStore(ws_dir / "traces")
    event = record_message(
        SESSION,
        "user",
        body,
        store=store,
        workspace="w1",
        producer="blob-test",
        event_id="evt_spilled_blob",
        sync_scope="workspace",
    )
    return event


def _trace_rows(ws_dir: Path) -> list[dict]:
    rows = []
    for path in sorted((ws_dir / "traces").glob("*.jsonl")):
        rows.extend(
            json.loads(line)
            for line in path.read_text(encoding="utf-8").splitlines()
            if line.strip())
    return rows


def _artifact(ws_dir: Path):
    data = b"\x89PNG\r\n\x1a\n" + b"artifact-body-across-peers" * 8
    sha = hashlib.sha256(data).hexdigest()
    files = ws_dir / "artifacts" / "files"
    files.mkdir(parents=True, exist_ok=True)
    (files / f"{ART_ID}.png").write_bytes(data)
    row = {
        "rel_path": f"artifacts/files/{ART_ID}.png",
        "name": "remote.png",
        "mime": "image/png",
        "kind": "image",
        "size": len(data),
        "sha256": sha,
        "module": "browser",
        "tool": "screenshot",
        "session": SESSION,
        "created_at": "2026-01-01T00:00:00Z",
        # Not part of the artifact-index contract.  The projector must not
        # smuggle embedded byte payloads into the datom lane merely because
        # a corrupt/foreign index carries them.
        "embedded_payload": base64.b64encode(data).decode("ascii"),
    }
    (ws_dir / "artifacts" / "index.json").write_text(
        json.dumps({"version": 1, "artifacts": {ART_ID: row}}),
        encoding="utf-8")
    return row, data


def test_peer_resolves_spilled_trace_ref_end_to_end_and_caches(
        tmp_path, monkeypatch, peer_host):
    from klanker import blobfetch, hooks

    dir_a = tmp_path / "producer"
    dir_b = Path(peer_host.ws.dir)
    link = FakeLink("w1", dir_a, dir_b)
    try:
        body = ("trace body lives on the producing peer\n" * 900) + "tail-only-in-blob"
        event = _spilled_message(dir_a, body)
        full_sha = str(event.metadata["sha256"])
        assert event.metadata["truncated"] is True
        assert (dir_a / "traces" / "content" / full_sha[:2] / full_sha).is_file()

        assert link.a.drain_events() == 1
        link.pump()
        replicated = _trace_rows(dir_b)
        assert len(replicated) == 1
        assert replicated[0]["metadata"]["sha256"] == full_sha
        assert replicated[0]["metadata"]["truncated"] is True
        assert not (dir_b / "traces" / "content" / full_sha[:2] / full_sha).exists()

        # The msg:* projection is metadata continuity only: it carries the
        # digest address, never the eagerly decoded spill body.
        from klanker.msgsync import project_traces

        project_traces(link.a.conn, link.a.ws_dir, node="nodeA")
        link.a.drain()
        link.pump()
        texts = [str(v) for (v,) in link.b.conn.execute(
            "SELECT v FROM v_current WHERE a = 'msg:text'")]
        assert len(texts) == 1
        assert "tail-only-in-blob" not in texts[0]

        # The receiving peer can independently project the replicated spill
        # event.  Because the projection is derived only from replicated
        # inline metadata/ref state, it converges to the same msg entity
        # instead of forking full-vs-prefix rows by host cache state.
        project_traces(link.b.conn, link.b.ws_dir, node="nodeB")
        link.b.drain()
        link.pump()
        texts_after_peer_projection = [str(v) for (v,) in link.b.conn.execute(
            "SELECT v FROM v_current WHERE a = 'msg:text'")]
        assert texts_after_peer_projection == texts

        import re

        marker = re.search(r'digest="([0-9a-f]{12})"', texts[0])
        assert marker is not None, texts[0][-500:]
        ref_digest = marker.group(1)
        assert ref_digest == full_sha[:12]

        fetch_digests: list[str] = []

        def fake_fetch(ws, digest, *, timeout_sec=30.0, requester_device=""):
            fetch_digests.append(digest)
            return blobfetch.receive_blob_frames(
                Path(ws.dir), digest,
                blobfetch.iter_local_blob_frames(dir_a, digest))

        monkeypatch.setattr(blobfetch, "fetch_remote_blob", fake_fetch)

        # The user/model surface is runner.retrieve.read_content, with the
        # klanker backend registered exactly as serve/turn startup does.
        from runner.retrieve import read_content as harness_read_content
        from runner.retrieve import register_content_backend

        register_content_backend(hooks.traces_content_backend)
        try:
            page = harness_read_content(
                SESSION, ref_digest, offset=0, limit=None)
        finally:
            register_content_backend(None)
        assert page["available"] is True
        assert page["text"] == body
        assert page["digest"] == full_sha
        assert page["total_chars"] == len(body)
        assert page["truncated"] is False
        assert page["stored_truncated"] is True
        # The replicated reference metadata carries the full sha256.  Even
        # though the user-visible address is the 12-char digest, the fetch
        # must be pinned to that full content address rather than trusting a
        # peer to choose which prefix collision it serves.
        assert fetch_digests == [full_sha]

        cache_path = dir_b / "blobs" / "objects" / full_sha
        assert cache_path.is_file()
        assert cache_path.read_bytes() == body.encode("utf-8")

        register_content_backend(hooks.traces_content_backend)
        try:
            again = harness_read_content(
                SESSION, full_sha[:12], offset=0, limit=None)
        finally:
            register_content_backend(None)
        assert again["text"] == body
        assert fetch_digests == [full_sha], "cache hit must not re-fetch"

        # Paging is exactly the local traces contract after fetch.
        from agents_traces.content import read_content as local_trace_content

        offset, limit = 997, 1234
        local_page = local_trace_content(
            SESSION, full_sha[:12], offset=offset, limit=limit,
            store=TraceStore(dir_a / "traces")).to_dict()
        peer_page = hooks.traces_content_backend(
            SESSION, full_sha[:12], offset=offset, limit=limit)
        for key in ("text", "digest", "total_chars", "truncated",
                    "offset", "limit", "stored_truncated"):
            assert peer_page[key] == local_page[key], key
        assert fetch_digests == [full_sha], "paging a cached body must not re-fetch"
    finally:
        link.close()


def test_missing_blob_is_a_loud_named_error_through_harness(
        tmp_path, monkeypatch, peer_host):
    from runner.retrieve import read_content, register_content_backend

    from klanker import blobfetch, hooks

    dir_a = tmp_path / "producer"
    dir_b = Path(peer_host.ws.dir)
    link = FakeLink("w1", dir_a, dir_b)
    try:
        body = "missing body\n" * 2200
        event = _spilled_message(dir_a, body)
        full_sha = str(event.metadata["sha256"])
        assert link.a.drain_events() == 1
        link.pump()
        # Delete the producer's body too: the digest exists only as a reference.
        blob_path = dir_a / "traces" / "content" / full_sha[:2] / full_sha
        blob_path.unlink()

        # No hub rows, no live runtime, and no local copy: the real ensure/fetch
        # path itself must conclude blob_missing_everywhere, not merely not_found.
        register_content_backend(hooks.traces_content_backend)
        try:
            page = read_content(SESSION, full_sha[:12], offset=0, limit=None)
        finally:
            register_content_backend(None)
        assert page["available"] is False
        assert page["error"] == "blob_missing_everywhere"
        assert "Do not invent" in page["message"]
        assert not (dir_b / "blobs" / "objects" / full_sha).exists()
    finally:
        link.close()


def test_artifact_projection_skips_oversized_or_invalid_index_rows(tmp_path):
    """artifact:row is small structured metadata, never an amplification vector."""
    from klanker import artifactsync

    ws_dir = tmp_path / "producer"
    root = ws_dir / "artifacts"
    root.mkdir(parents=True, exist_ok=True)
    huge = {
        "rel_path": f"artifacts/files/{ART_ID}.png",
        "name": "x" * 20000,
        "mime": "image/png",
        "size": 4,
        "sha256": hashlib.sha256(b"data").hexdigest(),
    }
    (root / "index.json").write_text(json.dumps({
        "version": 1,
        "artifacts": {
            ART_ID: huge,
            "bad-id": {"name": "invalid"},
        },
    }), encoding="utf-8")
    conn = connect(ws_dir / "store.db")
    try:
        stats = artifactsync.project_artifacts(conn, ws_dir, node="nodeA")
        assert stats["rows"] == 1
        assert stats["skipped"] == 2
        assert stats["projected"] == 0
        assert list(conn.execute(
            "SELECT 1 FROM datom WHERE e LIKE 'artifact:%'")) == []
    finally:
        conn.close()


def test_artifact_projection_portabilizes_absolute_path_rows(tmp_path):
    from agents_store.db import connect
    from klanker.artifactsync import project_artifacts

    ws_dir = tmp_path / "ws"
    files = ws_dir / "artifacts" / "files"
    files.mkdir(parents=True)
    body = b"legacy absolute artifact"
    sha = hashlib.sha256(body).hexdigest()
    artifact_file = files / "art_aaaaaaaaaaaaaaaa.bin"
    artifact_file.write_bytes(body)
    row = {
        "id": "art_aaaaaaaaaaaaaaaa",
        "path": str(artifact_file),
        "name": "legacy.bin",
        "mime": "application/octet-stream",
        "size": len(body),
        "sha256": sha,
    }
    (ws_dir / "artifacts" / "index.json").write_text(
        json.dumps({"version": 1, "artifacts": {row["id"]: row}}),
        encoding="utf-8")

    conn = connect(str(ws_dir / "store.db"))
    try:
        stats = project_artifacts(conn, ws_dir, node="n1")
        assert stats["projected"] == 1
        raw = conn.execute(
            "SELECT v FROM v_current WHERE e = ? AND a = 'artifact:row'",
            (f"artifact:{row['id']}",)).fetchone()[0]
    finally:
        conn.close()
    synced = json.loads(raw)
    assert synced["rel_path"] == "artifacts/files/art_aaaaaaaaaaaaaaaa.bin"
    assert "path" not in synced
    assert str(tmp_path) not in raw


def test_artifact_index_replicates_and_download_uses_blob_cache(
        tmp_path, monkeypatch, peer_host):
    import agents_relay.artifacts as relay_artifacts

    from klanker import artifactsync, blobfetch

    dir_a = tmp_path / "producer"
    dir_b = Path(peer_host.ws.dir)
    link = FakeLink("w1", dir_a, dir_b)
    try:
        row, data = _artifact(dir_a)
        stats = artifactsync.project_artifacts(
            link.a.conn, link.a.ws_dir, node="nodeA")
        assert stats["rows"] == 1
        stats_again = artifactsync.project_artifacts(
            link.a.conn, link.a.ws_dir, node="nodeA")
        assert stats_again["projected"] == 0
        assert stats_again["dupes"] == 1
        link.a.drain()
        link.pump()

        peer_ws = SimpleNamespace(id="w1", dir=dir_b)
        listed = relay_artifacts.list_workspace_artifacts(peer_ws)
        assert [item["id"] for item in listed] == [ART_ID]
        assert listed[0]["sha256"] == row["sha256"]
        canonical = dir_b / "artifacts" / "files" / f"{ART_ID}.png"
        assert not canonical.exists(), "metadata sync must not copy artifact bytes"
        assert not (dir_b / "artifacts" / "index.json").exists(), \
            "synced artifact datoms must not write back to index.json"
        artifact_datoms = [str(v) for (v,) in link.b.conn.execute(
            "SELECT v FROM datom WHERE e LIKE 'artifact:%'")]
        assert artifact_datoms
        encoded_forms = (base64.b64encode(data).decode("ascii"), data.hex())
        assert all(
            encoded not in value
            for value in artifact_datoms
            for encoded in encoded_forms), \
            "artifact payload bytes must never enter op-log datoms"

        fetches: list[str] = []

        def fake_fetch(ws, digest, *, timeout_sec=30.0, requester_device=""):
            fetches.append(digest)
            return blobfetch.receive_blob_frames(
                Path(ws.dir), digest,
                blobfetch.iter_local_blob_frames(dir_a, digest))

        monkeypatch.setattr(blobfetch, "fetch_remote_blob", fake_fetch)
        relay_artifacts.set_artifact_fetch_hook(blobfetch.artifact_fetch_hook)
        server = None
        thread = None
        try:
            # The user-facing acceptance path: the same authenticated artifact
            # URL advertised in stream metadata returns the bytes on this
            # non-producing peer, through the real relay route.
            import threading
            from http.client import HTTPConnection

            from agents_relay.config import RelayConfig
            from agents_relay.http_adapter import serve_http

            cfg = RelayConfig(
                loop_cmd=("python", "-c", "print('skip')"),
                loop_provider="openai.default",
                relay_secret="expected",
                telegram_bot_token="",
                telegram_allowed_chat_ids=(),
                relay_host="127.0.0.1",
                relay_port=0,
                telegram_poll_timeout=1,
                web_token="tok",
                web_user="web",
            )
            server = serve_http(cfg)
            host, port = server.server_address  # type: ignore[misc]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            conn = HTTPConnection(host, port, timeout=6)
            conn.request(
                "GET", f"/v1/workspaces/w1/artifacts/{ART_ID}",
                headers={"Authorization": "Bearer expected"})
            response = conn.getresponse()
            body = response.read()
            status = response.status
            headers = {k.lower(): v for k, v in response.getheaders()}
            conn.close()
            assert status == 200
            assert body == data
            assert headers["x-content-type-options"] == "nosniff"
            assert fetches == [row["sha256"]]

            resolved = relay_artifacts.resolve_workspace_artifact(peer_ws, ART_ID)
            assert resolved is not None
            meta, path = resolved
            assert meta["sha256"] == row["sha256"]
            assert Path(path).read_bytes() == data
            assert Path(path) == dir_b / "blobs" / "objects" / row["sha256"]

            resolved_again = relay_artifacts.resolve_workspace_artifact(
                peer_ws, ART_ID)
            assert resolved_again is not None
            assert fetches == [row["sha256"]], "artifact body cache hit must not re-fetch"
        finally:
            relay_artifacts.set_artifact_fetch_hook(None)
            if server is not None:
                server.shutdown()
                server.server_close()
            if thread is not None:
                thread.join(timeout=2)
    finally:
        link.close()


def test_peer_resolves_harness_content_clip_digest(tmp_path, monkeypatch, peer_host):
    """The second digest space: harness-clipped bodies under <ws>/content."""
    from klanker import blobfetch, hooks

    dir_a = tmp_path / "producer"
    dir_b = Path(peer_host.ws.dir)
    link = FakeLink("w1", dir_a, dir_b)
    try:
        body = "harness clipped body\n" * 300
        full_sha = hashlib.sha256(body.encode("utf-8")).hexdigest()
        clip = dir_a / "content" / full_sha[:2]
        clip.mkdir(parents=True, exist_ok=True)
        (clip / full_sha).write_bytes(body.encode("utf-8"))
        marker = (
            f'<page offset="0" next_offset="100" total="{len(body)}" '
            f'truncated="1" digest="{full_sha[:12]}" sha256="{full_sha}" session="{SESSION}"/>'
        )
        # Harness tool_call rows themselves stay fail-closed when the producer
        # omits sync_scope.  The portable reference is therefore carried by a
        # syncable chat/message event; the blob lane resolves the digest named
        # in that reference without widening the replication boundary.
        record_message(
            SESSION,
            "assistant",
            "prefix\n" + marker,
            store=TraceStore(dir_a / "traces"),
            workspace="w1",
            producer="blob-test",
            event_id="evt_harness_clip_ref",
            sync_scope="workspace",
        )
        assert link.a.drain_events() == 1
        link.pump()

        fetches: list[str] = []

        def fake_fetch(ws, digest, *, timeout_sec=30.0, requester_device=""):
            fetches.append(digest)
            return blobfetch.receive_blob_frames(
                Path(ws.dir), digest,
                blobfetch.iter_local_blob_frames(dir_a, digest))

        monkeypatch.setattr(blobfetch, "fetch_remote_blob", fake_fetch)
        page = hooks.traces_content_backend(
            SESSION, full_sha[:12], offset=0, limit=None)
        assert fetches == [full_sha]
        assert page["text"] == body
        assert page["digest"] == full_sha
        assert (dir_b / "blobs" / "objects" / full_sha).is_file()
    finally:
        link.close()


def test_fetch_remote_blob_uses_live_hub_member_fanout(tmp_path, monkeypatch, peer_host):
    """Production fan-out caller: hub rpc_call -> verified cache object."""
    from klanker import blobfetch
    import klanker.wssync as wssync

    dir_a = tmp_path / "producer"
    body = b"fanout body" * 2000
    full_sha = hashlib.sha256(body).hexdigest()
    clip = dir_a / "content" / full_sha[:2]
    clip.mkdir(parents=True, exist_ok=True)
    (clip / full_sha).write_bytes(body)
    calls: list[dict] = []

    class FakeHub:
        def connected_devices(self):
            return ["dev-a"]

        def rpc_call(self, device_id, method, params, *, timeout_sec=30.0):
            calls.append({"device_id": device_id, "method": method,
                          "params": dict(params), "timeout_sec": timeout_sec})
            return blobfetch.iter_local_blob_frames(dir_a, params["digest"])

    fake_runtime = SimpleNamespace(_hub=FakeHub())
    monkeypatch.setattr(wssync, "_runtime", lambda: fake_runtime)

    result = blobfetch.http_blob_fetch(
        peer_host.ws, full_sha[:12], requester_device="dev-b")
    assert result["ok"] is True
    row_path = Path(result["path"])
    assert result["sha256"] == full_sha
    assert row_path.read_bytes() == body
    assert row_path == Path(peer_host.ws.dir) / "blobs" / "objects" / full_sha
    assert calls[0]["device_id"] == "dev-a"
    assert calls[0]["method"] == "blob.fetch"
    assert calls[0]["params"]["workspace"] == "w1"
    assert calls[0]["params"]["target_device"] == "dev-a"
    assert calls[0]["params"]["src_device"] == "dev-b"


def test_fetch_remote_blob_roundtrips_through_real_http_hub(tmp_path, monkeypatch, peer_host):
    """Spoke transport: authenticated hubs.json row -> real relay blob route."""
    import threading

    import agents_relay.http_adapter as relay_http
    from agents_relay import devices
    from agents_relay.config import RelayConfig
    from agents_relay.http_adapter import serve_http
    from agents_workspace import write_secret

    from klanker import blobfetch

    dir_a = tmp_path / "producer"
    body = b"http hub body" * 3000
    full_sha = hashlib.sha256(body).hexdigest()
    clip = dir_a / "content" / full_sha[:2]
    clip.mkdir(parents=True, exist_ok=True)
    (clip / full_sha).write_bytes(body)

    device = devices.mint_device("dev-b", label="spoke")
    cfg = RelayConfig(
        loop_cmd=("python", "-c", "print('skip')"),
        loop_provider="openai.default",
        relay_secret="expected",
        telegram_bot_token="",
        telegram_allowed_chat_ids=(),
        relay_host="127.0.0.1",
        relay_port=0,
        telegram_poll_timeout=1,
        web_token="tok",
        web_user="web",
    )
    server = serve_http(cfg)
    host, port = server.server_address  # type: ignore[misc]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    calls: list[str] = []

    def producing_hook(ws, digest, *, local_only=False, requester_device=""):
        calls.append(digest)
        row = blobfetch.find_local_blob(dir_a, digest)
        if row is None:
            return {"ok": False, "error": "blob_not_found",
                    "message": "missing", "status": 404}
        return {"ok": True, "path": str(row.path), "sha256": row.sha256,
                "size": row.size, "content_type": row.content_type,
                "cache_hit": False, "source": "test-hub"}

    relay_http.blob_fetch_fn = producing_hook
    try:
        hubs_path = peer_host.host.clients / "hubs.json"
        hubs_path.parent.mkdir(parents=True, exist_ok=True)
        hubs_path.write_text(json.dumps({"hubs": {"hub1": {
            "hub_url": f"http://{host}:{port}",
            "device_id": "dev-b",
            "label": "hub",
            "last_seq": 0,
        }}}), encoding="utf-8")
        write_secret("HUB_HUB1_TOKEN", device["device_token"], scope="host")

        row = blobfetch.fetch_remote_blob(peer_host.ws, full_sha[:12])
        assert row.sha256 == full_sha
        assert row.path.read_bytes() == body
        assert row.path == Path(peer_host.ws.dir) / "blobs" / "objects" / full_sha
        assert calls == [full_sha[:12]]
    finally:
        relay_http.blob_fetch_fn = None
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_turn_sandbox_fetches_through_approval_token_without_vault(
        tmp_path, monkeypatch, peer_host):
    """Turn-secret path: AGENTS_RELAY_URL + approval token, never hub vault."""
    import threading

    import agents_relay.http_adapter as relay_http
    from agents_relay.approvals import mint_approval_token
    from agents_relay.config import RelayConfig
    from agents_relay.http_adapter import serve_http

    from klanker import blobfetch

    dir_a = tmp_path / "producer"
    body = b"turn proxied body" * 2000
    full_sha = hashlib.sha256(body).hexdigest()
    clip = dir_a / "content" / full_sha[:2]
    clip.mkdir(parents=True, exist_ok=True)
    (clip / full_sha).write_bytes(body)

    cfg = RelayConfig(
        loop_cmd=("python", "-c", "print('skip')"),
        loop_provider="openai.default",
        relay_secret="expected",
        telegram_bot_token="",
        telegram_allowed_chat_ids=(),
        relay_host="127.0.0.1",
        relay_port=0,
        telegram_poll_timeout=1,
        web_token="tok",
        web_user="web",
    )
    server = serve_http(cfg)
    host, port = server.server_address  # type: ignore[misc]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    def producing_hook(ws, digest, *, local_only=False, requester_device=""):
        row = blobfetch.find_local_blob(dir_a, digest)
        if row is None:
            return {"ok": False, "error": "blob_not_found",
                    "message": "missing", "status": 404}
        return {"ok": True, "path": str(row.path), "sha256": row.sha256,
                "size": row.size, "content_type": row.content_type,
                "cache_hit": False, "source": "test-turn"}

    token, _token_hash = mint_approval_token("w1")
    relay_http.blob_fetch_fn = producing_hook
    monkeypatch.setenv("AGENTS_RELAY_URL", f"http://{host}:{port}")
    monkeypatch.setenv("AGENTS_APPROVAL_TOKEN", token)
    try:
        row = blobfetch.ensure_blob(peer_host.ws, full_sha[:12])
        assert row.sha256 == full_sha
        assert row.path.read_bytes() == body
        assert row.path == Path(peer_host.ws.dir) / "blobs" / "objects" / full_sha
    finally:
        relay_http.blob_fetch_fn = None
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_idle_sync_transfers_zero_blob_bytes(tmp_path, monkeypatch, peer_host):
    from klanker import artifactsync, blobfetch

    dir_a = tmp_path / "producer"
    dir_b = Path(peer_host.ws.dir)
    link = FakeLink("w1", dir_a, dir_b)
    try:
        body = ("idle body\n" * 2200) + "IDLE_TAIL_ONLY"
        event = _spilled_message(dir_a, body)
        full_sha = str(event.metadata["sha256"])
        _artifact(dir_a)

        def forbidden_fetch(ws, digest, *, timeout_sec=30.0):
            raise AssertionError(f"idle sync fetched blob {digest}")

        monkeypatch.setattr(blobfetch, "fetch_remote_blob", forbidden_fetch)
        artifactsync.project_artifacts(link.a.conn, link.a.ws_dir, node="nodeA")
        from klanker.msgsync import project_traces

        project_traces(link.a.conn, link.a.ws_dir, node="nodeA")
        assert link.a.drain_events() == 1
        link.a.drain()
        link.pump()

        texts = [str(v) for (v,) in link.b.conn.execute(
            "SELECT v FROM v_current WHERE a = 'msg:text'")]
        assert texts and all("IDLE_TAIL_ONLY" not in text for text in texts)
        assert not (dir_b / "traces" / "content" / full_sha[:2] / full_sha).exists()
        assert not (dir_b / "artifacts" / "files" / f"{ART_ID}.png").exists()
        objects = dir_b / "blobs" / "objects"
        assert not objects.exists() or not any(objects.iterdir())
    finally:
        link.close()


def test_blob_rpc_acl_denies_non_member_and_unsynced_target(peer_host, tmp_path):
    from klanker import blobfetch

    body = b"member-only"
    sha = hashlib.sha256(body).hexdigest()
    ws_dir = Path(peer_host.ws.dir)
    content = ws_dir / "content" / sha[:2]
    content.mkdir(parents=True, exist_ok=True)
    (content / sha).write_bytes(body)

    frames = list(blobfetch.rpc_blob_fetch({
        "workspace": "w1",
        "digest": sha[:12],
        "src_device": "dev-intruder",
        "target_device": "dev-a",
    }, None))
    assert len(frames) == 1
    assert frames[0]["error"] == "blob_forbidden"
    assert frames[0]["message"] == "device dev-intruder is not a workspace member"
    assert frames[0]["digest"] == sha[:12]
    assert frames[0]["status"] == 403
    assert frames[0]["done"] is True

    frames = list(blobfetch.rpc_blob_fetch({
        "workspace": "w1",
        "digest": sha[:12],
        "src_device": "dev-b",
        "target_device": "dev-outsider",
    }, None))
    assert frames[0]["error"] == "blob_forbidden"

    # The hub always knows the rpc target; omitting it must not bypass the
    # serving device's own membership re-check.
    frames = list(blobfetch.rpc_blob_fetch({
        "workspace": "w1",
        "digest": sha[:12],
        "src_device": "dev-b",
    }, None))
    assert frames[0]["error"] == "blob_forbidden"

    frames = list(blobfetch.rpc_blob_fetch({
        "workspace": "w1",
        "digest": sha[:12],
        "src_device": "dev-outsider",
        "target_device": "dev-a",
    }, None))
    assert frames[0]["error"] == "blob_forbidden"

    frames = list(blobfetch.rpc_blob_fetch({
        "workspace": "w1",
        "digest": sha[:12],
        "src_device": "dev-b",
        "target_device": "dev-a",
    }, None))
    assert frames[-1]["done"] is True
    payload = b"".join(
        base64.b64decode(frame["data_b64"])
        for frame in frames
        if frame.get("data_b64"))
    assert payload == body
    assert frames[-1]["sha256"] == sha


def test_local_corrupt_blob_is_loud_and_never_silently_replaced(tmp_path, monkeypatch):
    from klanker import blobfetch

    ws = SimpleNamespace(id="w1", dir=tmp_path / "ws")
    sha = hashlib.sha256(b"correct bytes").hexdigest()
    obj = Path(ws.dir) / "blobs" / "objects"
    obj.mkdir(parents=True)
    (obj / sha).write_bytes(b"corrupt bytes")

    def forbidden_fetch(*args, **kwargs):
        raise AssertionError("corrupt local content must not be silently replaced")

    monkeypatch.setattr(blobfetch, "fetch_remote_blob", forbidden_fetch)
    with pytest.raises(blobfetch.BlobFetchError) as err:
        blobfetch.ensure_blob(ws, sha)
    assert err.value.code == "blob_digest_mismatch"
    assert (obj / sha).read_bytes() == b"corrupt bytes"


def test_local_blob_io_errors_do_not_leak_host_paths(tmp_path, monkeypatch):
    from klanker import blobfetch

    ws_dir = tmp_path / "ws"
    sha = hashlib.sha256(b"secretless").hexdigest()
    objects = ws_dir / "blobs" / "objects"
    objects.mkdir(parents=True)
    path = objects / sha
    path.write_bytes(b"secretless")

    calls = []

    def denied(_path):
        calls.append(str(_path))
        raise OSError(13, "Permission denied", str(path))

    monkeypatch.setattr(blobfetch, "_hash_file", denied)
    with pytest.raises(blobfetch.BlobFetchError) as err:
        blobfetch.find_local_blob(ws_dir, sha)
    assert err.value.code == "blob_unreadable"
    assert calls == [str(path)]
    message = str(err.value).replace("\\", "/")
    while "//" in message:
        message = message.replace("//", "/")
    assert str(path).replace("\\", "/") not in message
    assert str(tmp_path).replace("\\", "/") not in message


def test_blob_frames_incomplete_stream_never_caches(tmp_path):
    from klanker import blobfetch

    body = b"partial body"
    sha = hashlib.sha256(body).hexdigest()

    def incomplete():
        yield {"meta": {"sha256": sha, "size": len(body)}}
        yield {"data_b64": base64.b64encode(body).decode("ascii")}

    with pytest.raises(blobfetch.BlobFetchError) as err:
        blobfetch.receive_blob_frames(tmp_path, sha[:12], incomplete())
    assert err.value.code == "blob_incomplete"
    assert not (tmp_path / "blobs" / "objects" / sha).exists()


def test_blob_frames_digest_mismatch_never_caches(tmp_path):
    from klanker import blobfetch

    ws = SimpleNamespace(id="w1", dir=tmp_path / "ws")
    Path(ws.dir).mkdir()
    good = hashlib.sha256(b"good").hexdigest()

    def evil_frames():
        yield {"meta": {"sha256": good, "size": 3, "content_type": "text/plain"}}
        yield {"data_b64": "YmFk", "final": True}
        yield {"done": True, "sha256": good, "size": 3}

    with pytest.raises(blobfetch.BlobFetchError) as err:
        blobfetch.receive_blob_frames(Path(ws.dir), good[:12], evil_frames())
    assert err.value.code == "blob_digest_mismatch"
    assert not (Path(ws.dir) / "blobs" / "objects" / good).exists()


def test_blob_frames_require_meta_before_any_bytes(tmp_path):
    """The wire shape is strict: meta -> data chunks -> done, never done-only."""
    from klanker import blobfetch

    empty_sha = hashlib.sha256(b"").hexdigest()
    with pytest.raises(blobfetch.BlobFetchError) as err:
        blobfetch.receive_blob_frames(
            tmp_path, empty_sha[:12], iter([
                {"done": True, "sha256": empty_sha, "size": 0},
            ]))
    assert err.value.code == "blob_protocol_error"
    assert not (tmp_path / "blobs" / "objects" / empty_sha).exists()

    def data_before_meta():
        yield {"data_b64": ""}
        yield {"meta": {"sha256": empty_sha, "size": 0}}
        yield {"done": True, "sha256": empty_sha, "size": 0}

    with pytest.raises(blobfetch.BlobFetchError) as err:
        blobfetch.receive_blob_frames(tmp_path, empty_sha[:12], data_before_meta())
    assert err.value.code == "blob_protocol_error"

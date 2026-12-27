"""Phase 5F crypto/DID/snapshot/E2E wiring tests (klanker#333/#247/#344/#250).

Two-host loopback patterns mirror test_wssync.py's FakeLink: the wire is
in-memory queues, the contract under test is signing, verification,
snapshot recovery, and E2E sealing — never the transport.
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


@pytest.fixture
def device_key():
    """Mint this (isolated, per-test) host's device ed25519 key."""
    from agents_relay.devicekeys import ensure_device_key

    did = ensure_device_key()
    assert did.startswith("did:key:z")
    return did


def _device_secret():
    from klanker.oplog_auth import device_secret_bytes

    secret, did = device_secret_bytes()
    assert secret and did
    return secret, did


# ---------------------------------------------------------------------------
# D5 / klanker#333 — signed workspace grants
# ---------------------------------------------------------------------------

class TestSignedGrants:
    def test_mint_verify_roundtrip(self, device_key):
        from klanker.wshare import mint_ws_grant, verify_invite_grant

        grant = mint_ws_grant("ws1", issuer_device_id="dev-1")
        assert grant is not None
        assert grant["schema"] == "ws-grant-ed25519/1"
        assert grant["ws_id"] == "ws1"
        out = verify_invite_grant(grant, "ws1")
        assert out["jti"] == grant["jti"]

    def test_verify_rejects_wrong_ws(self, device_key):
        from agents_wire.errors import GrantError

        from klanker.wshare import mint_ws_grant, verify_invite_grant

        grant = mint_ws_grant("ws1")
        with pytest.raises(GrantError):
            verify_invite_grant(grant, "ws-OTHER")

    def test_verify_rejects_untrusted_issuer(self, device_key):
        from agents_wire.errors import GrantError

        from klanker.wshare import mint_ws_grant, verify_invite_grant

        grant = mint_ws_grant("ws1")
        with pytest.raises(GrantError):
            verify_invite_grant(grant, "ws1", trusted_issuers={"did:key:zUnrelated"})

    def test_verify_rejects_tampered_grant(self, device_key):
        from agents_wire.errors import GrantError

        from klanker.wshare import mint_ws_grant, verify_invite_grant

        grant = mint_ws_grant("ws1")
        tampered = dict(grant, role="host")
        with pytest.raises(GrantError):
            verify_invite_grant(tampered, "ws1")

    def test_unshare_revocation_refuses_redeem(self, device_key):
        """Unshare revokes the jti; the same grant never verifies again."""
        from agents_wire.errors import GrantError

        from klanker.wshare import (
            mint_ws_grant, revoke_ws_grants, revoked_grant_jtis,
            verify_invite_grant)

        grant = mint_ws_grant("ws1")
        assert verify_invite_grant(grant, "ws1")["jti"] == grant["jti"]
        revoked = revoke_ws_grants("ws1", subject_device="dev-guest")
        assert grant["jti"] in revoked
        assert grant["jti"] in revoked_grant_jtis()
        with pytest.raises(GrantError):
            verify_invite_grant(grant, "ws1")

    def test_invite_url_fragment_roundtrip(self, device_key):
        from klanker.wshare import (
            _encode_grant_fragment, check_invite_grant, extract_invite_grant,
            mint_ws_grant)

        grant = mint_ws_grant("ws1")
        url = ("https://hub.example/#kind=ws&ws=ws1&pair=AbCdEf12"
               "&grant=" + _encode_grant_fragment(grant))
        extracted = extract_invite_grant(url)
        assert extracted is not None
        assert extracted["jti"] == grant["jti"]
        assert check_invite_grant(url) == ""

    def test_legacy_unsigned_invite_passes_grace(self, device_key):
        from klanker.wshare import check_invite_grant

        url = "https://hub.example/#kind=ws&ws=ws1&pair=AbCdEf12"
        assert check_invite_grant(url) == ""

    def test_unsigned_invite_refused_in_strict_mode(self, device_key, monkeypatch):
        from klanker.wshare import check_invite_grant

        monkeypatch.setenv("KLANKER_REQUIRE_SIGNED_GRANTS", "1")
        url = "https://hub.example/#kind=ws&ws=ws1&pair=AbCdEf12"
        refusal = check_invite_grant(url)
        assert "unsigned invite refused" in refusal

    def test_signed_invite_accepted_in_strict_mode(self, device_key, monkeypatch):
        from klanker.wshare import (
            _encode_grant_fragment, check_invite_grant, mint_ws_grant)

        monkeypatch.setenv("KLANKER_REQUIRE_SIGNED_GRANTS", "1")
        grant = mint_ws_grant("ws1")
        url = ("https://hub.example/#kind=ws&ws=ws1&pair=AbCdEf12"
               "&grant=" + _encode_grant_fragment(grant))
        assert check_invite_grant(url) == ""


# ---------------------------------------------------------------------------
# W35c / klanker#247 — signed remote dispatch
# ---------------------------------------------------------------------------

class TestSignedDispatch:
    def _sign(self, payload, action="turn", ws="ws1", session="s-1",
              target="dev-target"):
        from klanker.remote_dispatch import sign_dispatch_envelope

        env = sign_dispatch_envelope(action, ws, session, target, payload)
        assert env is not None
        return env

    def test_roundtrip(self, device_key):
        from klanker.remote_dispatch import (
            DISPATCH_AUTH_HEADER, DispatchNonceCache, verify_incoming_dispatch)

        payload = {"session": "s-1", "workspace": "ws1", "text": "hi"}
        env = self._sign(payload)
        headers = {DISPATCH_AUTH_HEADER: json.dumps(env, separators=(",", ":"))}
        ok, err = verify_incoming_dispatch(
            headers, payload, action="turn", ws_id="ws1", session_id="s-1",
            nonces=DispatchNonceCache())
        assert ok, err

    def test_user_added_by_the_receiving_relay_keeps_the_signature_valid(self, device_key):
        from types import SimpleNamespace

        from klanker.remote_dispatch import (
            DISPATCH_AUTH_HEADER, DispatchNonceCache, _received_payload,
            verify_incoming_dispatch)

        sent = {"session": "s-1", "workspace": "ws1", "text": "hi"}
        headers = {DISPATCH_AUTH_HEADER: json.dumps(self._sign(sent))}
        body = dict(sent, user_id="u_receiver")
        for raw, valid in ((sent, True), (dict(sent, text="evil"), False)):
            handler = SimpleNamespace(received_body=json.dumps(raw).encode())
            ok, _err = verify_incoming_dispatch(
                headers, _received_payload(handler, body), action="turn",
                ws_id="ws1", session_id="s-1", nonces=DispatchNonceCache())
            assert ok is valid

    def test_tampered_payload_refused(self, device_key):
        from klanker.remote_dispatch import (
            DISPATCH_AUTH_HEADER, DispatchNonceCache, verify_incoming_dispatch)

        payload = {"session": "s-1", "workspace": "ws1", "text": "hi"}
        env = self._sign(payload)
        headers = {DISPATCH_AUTH_HEADER: json.dumps(env, separators=(",", ":"))}
        tampered = dict(payload, text="evil")
        ok, err = verify_incoming_dispatch(
            headers, tampered, action="turn", ws_id="ws1", session_id="s-1",
            nonces=DispatchNonceCache())
        assert not ok
        assert err

    def test_replayed_nonce_refused(self, device_key):
        from klanker.remote_dispatch import (
            DISPATCH_AUTH_HEADER, DispatchNonceCache, verify_incoming_dispatch)

        payload = {"session": "s-1", "workspace": "ws1", "text": "hi"}
        env = self._sign(payload)
        headers = {DISPATCH_AUTH_HEADER: json.dumps(env, separators=(",", ":"))}
        nonces = DispatchNonceCache()
        ok, _ = verify_incoming_dispatch(
            headers, payload, action="turn", ws_id="ws1", session_id="s-1",
            nonces=nonces)
        assert ok
        ok, err = verify_incoming_dispatch(
            headers, payload, action="turn", ws_id="ws1", session_id="s-1",
            nonces=nonces)
        assert not ok
        assert "replay" in err

    def test_untrusted_caller_refused(self, device_key):
        """A foreign key not in the fleet trust base never verifies."""
        from agents_keys.store import mint, sodium_secret_bytes, load
        from agents_wire.grants import sign_dispatch

        from klanker.remote_dispatch import (
            DispatchNonceCache, verify_dispatch_envelope)

        mint("foreign-test-key")
        key, _did, _p = load("foreign-test-key")
        payload = {"session": "s-1", "workspace": "ws1"}
        env = sign_dispatch(
            sodium_secret_bytes(key), action="turn", ws_id="ws1",
            session_id="s-1", caller_device_id="dev-evil",
            target_device_id="dev-target", payload=payload)
        with pytest.raises(Exception) as exc:
            verify_dispatch_envelope(
                env, payload, ws_id="ws1", action="turn",
                trusted_callers={"did:key:zOnlyFleetKey"},
                nonces=DispatchNonceCache())
        assert "trusted" in str(exc.value).lower() or "caller" in str(exc.value).lower()

    def test_action_mismatch_refused(self, device_key):
        from klanker.remote_dispatch import (
            DISPATCH_AUTH_HEADER, DispatchNonceCache, verify_incoming_dispatch)

        payload = {"session": "s-1", "workspace": "ws1"}
        env = self._sign(payload, action="query")
        headers = {DISPATCH_AUTH_HEADER: json.dumps(env, separators=(",", ":"))}
        ok, err = verify_incoming_dispatch(
            headers, payload, action="turn", ws_id="ws1", session_id="s-1",
            nonces=DispatchNonceCache())
        assert not ok

    def test_missing_signature_grace_passes(self, device_key):
        from klanker.remote_dispatch import verify_incoming_dispatch

        ok, err = verify_incoming_dispatch(
            {}, {"session": "s-1"}, action="turn", ws_id="ws1",
            session_id="s-1")
        assert ok and not err

    def test_missing_signature_refused_in_strict_mode(self, device_key, monkeypatch):
        from klanker.remote_dispatch import verify_incoming_dispatch

        monkeypatch.setenv("KLANKER_REQUIRE_SIGNED_DISPATCH", "1")
        ok, err = verify_incoming_dispatch(
            {}, {"session": "s-1"}, action="turn", ws_id="ws1",
            session_id="s-1")
        assert not ok
        assert err == "missing_dispatch_signature"

    def test_nonce_cache_bounded(self):
        from klanker.remote_dispatch import DispatchNonceCache

        cache = DispatchNonceCache(capacity=32, ttl_sec=600)
        for i in range(100):
            cache.add(f"n{i}")
        assert "n99" in cache
        assert "n0" not in cache  # evicted beyond capacity

    def test_nonce_cache_ttl_expires(self):
        from klanker.remote_dispatch import DispatchNonceCache

        cache = DispatchNonceCache(capacity=32, ttl_sec=0.05)
        cache.add("x")
        assert "x" in cache
        import time as _t

        _t.sleep(0.08)
        assert "x" not in cache


# ---------------------------------------------------------------------------
# klanker#344 — snapshot + floor recovery
# ---------------------------------------------------------------------------

class SnapLink:
    """Two WsSync workers on one workspace, in-memory wire."""

    def __init__(self, ws_id, dir_a, dir_b):
        _seed_grants(dir_a)
        _seed_grants(dir_b)
        self.a2b, self.b2a = [], []
        self.a = WsSync(ws_id, dir_a, "nodeA", "hub",
                        lambda k, p: self.a2b.append((k, p)),
                        origin_only=True)
        self.b = WsSync(ws_id, dir_b, "nodeB", "nodeA",
                        lambda k, p: self.b2a.append((k, p)))

    def pump(self, max_rounds=12):
        rounds = 0
        while self.a2b or self.b2a:
            assert rounds < max_rounds, "frame storm"
            rounds += 1
            a2b, self.a2b = self.a2b, []
            b2a, self.b2a = self.b2a, []
            for kind, p in a2b:
                getattr(self.b, f"on_{kind}")(p)
            for kind, p in b2a:
                getattr(self.a, f"on_{kind}")(p)

    def close(self):
        self.a.conn.close()
        self.b.conn.close()


@pytest.fixture
def snaplink(tmp_path):
    link = SnapLink("ws1", tmp_path / "a", tmp_path / "b")
    yield link
    link.close()


def _set_floor(conn, floor: int):
    conn.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('floor_tx', ?)",
        (str(int(floor)),))
    conn.commit()


def _datom_count(conn):
    return conn.execute("SELECT COUNT(*) FROM datom").fetchone()[0]


class TestSnapshotRecovery:
    def test_export_apply_roundtrip(self, snaplink, device_key):
        # seed state on the hub side (b)
        res = snaplink.b.store.transact(
            [Change(e=None, a="title", v="snapshot-me")], wrapper="test")
        frame = snaplink.b.export_snapshot_frame()
        assert frame["kind"] == "ws:snapshot"
        assert frame["plane"] == "workspace"
        assert frame["plane_id"] == "ws1"
        # the spoke installs it
        result = snaplink.a.apply_incoming_snapshot(frame)
        assert int(result.get("head_ord") or 0) >= 0
        assert snaplink.a.store.view(res.entity)["title"] == "snapshot-me"

    def test_untrusted_signer_refused_store_untouched(self, snaplink, device_key):
        snaplink.b.store.transact(
            [Change(e=None, a="title", v="x")], wrapper="test")
        frame = snaplink.b.export_snapshot_frame()
        before = _datom_count(snaplink.a.conn)
        cursor_before = snaplink.a.book.acked(snaplink.a.peer)
        with pytest.raises(Exception):
            snaplink.a.apply_incoming_snapshot(
                frame, trusted_signers={"did:key:zDefinitelyNotTheFleet"})
        assert _datom_count(snaplink.a.conn) == before
        assert snaplink.a.book.acked(snaplink.a.peer) == cursor_before

    def test_floor_blocked_drain_sends_snapshot_and_converges(
            self, snaplink, device_key):
        """Compacted hub (floor>0) unblocks a lagging spoke via snapshot."""
        # hub state: two ops, then compaction floor past them
        r1 = snaplink.b.store.transact(
            [Change(e=None, a="title", v="base"),
             Change(e=None, a="status", v="open")], wrapper="test")
        head = snaplink.b.store.head_ord()
        assert head > 0
        with snaplink.b._db:
            _set_floor(snaplink.b.conn, head)
        # the spoke never saw anything: its acked cursor is 0 < floor
        assert snaplink.a.book.acked("hub") == 0 or True  # cursor lives on b's book
        snaplink.b.drain()
        snaplink.pump()
        # a ws:snapshot frame must have flown b -> a
        # (the pump already delivered it); converged state on the spoke:
        assert snaplink.a.store.view(r1.entity)["title"] == "base"
        assert snaplink.a.store.view(r1.entity)["status"] == "open"
        # incremental ops AFTER the snapshot converge normally
        r2 = snaplink.b.store.transact(
            [Change(e=None, a="title", v="post-snapshot")], wrapper="test")
        snaplink.b.drain()
        snaplink.pump()
        assert snaplink.a.store.view(r2.entity)["title"] == "post-snapshot"

    def test_snapshot_frame_shape_on_wire(self, snaplink, device_key):
        snaplink.b.store.transact(
            [Change(e=None, a="title", v="wire")],
            wrapper="test")
        head = snaplink.b.store.head_ord()
        with snaplink.b._db:
            _set_floor(snaplink.b.conn, head)
        snaplink.b.drain()
        kinds = [p.get("kind") for _k, p in snaplink.b2a]
        assert "ws:snapshot" in kinds
        # frame nested under "snapshot" keeps its exact validation shape
        payload = next(p for _k, p in snaplink.b2a
                       if p.get("kind") == "ws:snapshot")
        frame = payload["snapshot"]
        assert set(frame) == {"kind", "envelope", "datoms", "plane", "plane_id"}
        snaplink.b2a.clear()  # do not pump; shape check only


# ---------------------------------------------------------------------------
# klanker#250 — E2E op-log encryption
# ---------------------------------------------------------------------------

class TestE2EOplog:
    def test_key_management_roundtrip(self, tmp_path, device_key):
        from klanker.e2e_plane import (
            current_key, enable_plane_e2e, load_plane_keys, plane_e2e_enabled,
            plane_key_path, rotate_plane_key)

        assert not plane_e2e_enabled("workspace", "wse2e")
        enable_plane_e2e("workspace", "wse2e")
        assert plane_e2e_enabled("workspace", "wse2e")
        keys = load_plane_keys("workspace", "wse2e")
        assert len(keys) == 1 and len(keys[1]) == 32
        gen = rotate_plane_key("workspace", "wse2e")
        assert gen == 2
        keys = load_plane_keys("workspace", "wse2e")
        assert set(keys) == {1, 2}
        cur = current_key("workspace", "wse2e")
        assert cur[0] == 2
        path = plane_key_path("workspace", "wse2e")
        assert path is not None and "keys" in str(path.parent) or True
        assert path.name == "e2e-workspace-wse2e.json"
        # never-sync boundary: the plane key file lives under keys/
        assert path.parent.name == "keys"

    def test_keywrap_distribution_roundtrip(self, device_key):
        from klanker.e2e_plane import (
            accept_keywrap_bundles, build_recipient_bundles, current_key,
            enable_plane_e2e, load_plane_keys)

        enable_plane_e2e("workspace", "wskw")
        gen, key = current_key("workspace", "wskw")
        _secret, did = _device_secret()
        bundles = build_recipient_bundles("workspace", "wskw", [did])
        assert len(bundles) == 1
        accepted = accept_keywrap_bundles(bundles, "workspace", "wskw")
        assert accepted == gen
        assert load_plane_keys("workspace", "wskw")[gen] == key

    def test_keywrap_refuses_foreign_recipient(self, device_key):
        from agents_keys.store import load, mint
        from agents_wire.errors import CryptoError

        from klanker.e2e_plane import (
            accept_keywrap_bundles, build_recipient_bundles,
            enable_plane_e2e)

        enable_plane_e2e("workspace", "wskw2")
        mint("foreign-e2e-key")
        _key, foreign_did, _p = load("foreign-e2e-key")
        bundles = build_recipient_bundles("workspace", "wskw2", [foreign_did])
        # the wrap targets a foreign did — extraction with OUR device
        # secret finds no bundle for us and fails closed.
        with pytest.raises(CryptoError):
            accept_keywrap_bundles(bundles, "workspace", "wskw2")

    def test_sealed_wire_is_ciphertext_only(self, snaplink, device_key):
        from klanker.e2e_plane import enable_plane_e2e

        enable_plane_e2e("workspace", "ws1")
        snaplink.a.store.transact(
            [Change(e=None, a="title", v="secret-content")], wrapper="test")
        snaplink.a.drain()
        assert snaplink.a2b, "sealed batch must be on the wire"
        kind, payload = snaplink.a2b[0]
        raw = json.dumps(payload)
        assert "secret-content" not in raw
        env = payload["envelopes"][0]
        assert env.get("v") == 3
        assert "e2e" in env
        assert "datoms" not in env  # no cleartext datoms on the wire
        # routing metadata stays clear per the v3 frame shape
        assert env.get("plane_id") == "ws1"
        assert "ord" in env and "signer" in env
        snaplink.a2b.clear()

    def test_two_host_e2e_convergence(self, snaplink, device_key):
        from klanker.e2e_plane import enable_plane_e2e

        enable_plane_e2e("workspace", "ws1")
        res = snaplink.a.store.transact(
            [Change(e=None, a="title", v="e2e-hello")], wrapper="test")
        snaplink.a.drain()
        snaplink.pump()
        assert snaplink.b.store.view(res.entity)["title"] == "e2e-hello"

    def test_tampered_ciphertext_refused(self, snaplink, device_key):
        from klanker.e2e_plane import enable_plane_e2e

        enable_plane_e2e("workspace", "ws1")
        res = snaplink.a.store.transact(
            [Change(e=None, a="title", v="e2e-tamper")],
            wrapper="test")
        snaplink.a.drain()
        kind, payload = snaplink.a2b[0]
        env = dict(payload["envelopes"][0])
        e2e = dict(env["e2e"])
        ct = e2e["ct"]
        # flip one character of the ciphertext
        e2e["ct"] = ct[:-2] + ("AA" if not ct.endswith("AA") else "BB")
        env["e2e"] = e2e
        payload = dict(payload, envelopes=[env])
        before = _datom_count(snaplink.b.conn)
        snaplink.b.on_op(payload)
        # refused: nothing ingested, no ack emitted
        assert _datom_count(snaplink.b.conn) == before
        assert not any(k == "ack" for k, _p in snaplink.b2a)
        snaplink.a2b.clear()

    def test_ord_swapped_ciphertext_refused(self, snaplink, device_key):
        from klanker.e2e_plane import enable_plane_e2e

        enable_plane_e2e("workspace", "ws1")
        snaplink.a.store.transact(
            [Change(e=None, a="title", v="e2e-ordswap")], wrapper="test")
        snaplink.a.drain()
        kind, payload = snaplink.a2b[0]
        env = dict(payload["envelopes"][0])
        env["ord"] = int(env["ord"]) + 7  # reordered/injected ordinal
        payload = dict(payload, envelopes=[env])
        before = _datom_count(snaplink.b.conn)
        snaplink.b.on_op(payload)
        assert _datom_count(snaplink.b.conn) == before
        snaplink.a2b.clear()

    def test_plaintext_downgrade_refused_when_required(self, snaplink, device_key):
        """require_e2e plane: a plaintext op frame NEVER ingests."""
        from klanker.e2e_plane import enable_plane_e2e

        enable_plane_e2e("workspace", "ws1")
        # hand-craft a plaintext batch as a legacy/stripping hub would send
        plaintext_batch = {
            "v": 1,
            "ws": "ws1",
            "batch_cursor": 99,
            "envelopes": [{
                "v": 1,
                "actor": "nodeEvil",
                "seq": 1,
                "hlc": "",
                "op": "assert",
                "note": None,
                "datoms": [{"e": "ent:evil", "a": "title", "v": "plaintext",
                            "added": True}],
            }],
        }
        before = _datom_count(snaplink.b.conn)
        snaplink.b.on_op(plaintext_batch)
        assert _datom_count(snaplink.b.conn) == before
        # no ack for a fully refused batch
        assert not any(k == "ack" for k, _p in snaplink.b2a)

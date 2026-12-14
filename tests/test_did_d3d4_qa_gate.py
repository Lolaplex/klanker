"""QA Gate 2 (klanker#331/#332, DID-D3/D4): 3-node end-to-end proof.

Spoke A -> Hub -> Spoke B over in-memory frame queues, with REAL
agents-wire / agents-store / agents-sync / agents-relay /
agents-keys / agents-workspace underneath:

1. legitimate signed ws op converges with origin_signer/origin_sig intact
2. hub tampering with one datom char -> bad_signature hard refusal
3. forged op under an attacker key -> untrusted_signer hard refusal
4. keyed device signing actor=<sibling> -> actor_spoof hard refusal
5. cross-workspace replay -> bad_signature hard refusal
6. keyed device unsigned -> unsigned_downgrade; legacy unkeyed -> grace
7. signer revocation: pre-cutoff valid, post-cutoff signer_revoked fleet-wide
8. ws_member guest key touching signer_rev:*/scrub -> signer_unauthorized
9. user-plane signed round-trip; wrong key + unsigned downgrade refused
"""
import json

import pytest

pytest.importorskip("agents_keys")
pytest.importorskip("agents_wire")

from agents_store import Change, connect  # noqa: E402
from agents_store.code_hash import code_hash_for_impl_ref  # noqa: E402
from agents_store.grant import grant  # noqa: E402

from klanker.usersync import UserSync  # noqa: E402
from klanker.wssync import WsSync  # noqa: E402

_IMPL = "agents_store.wrappers.markdown.MarkdownWrapper"
_CODE_HASH = code_hash_for_impl_ref(_IMPL)

WS = "ws1"
H1 = "0000000001000.00000.dev-a"   # pre-cutoff op clock
H2 = "0000000003000.00000.dev-a"   # post-cutoff op clock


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


def _signer_for(slug):
    """sign_envelope closure minting auth with one explicit test key slug."""
    def sign_envelope(env, scope):
        from agents_keys.store import load, sign_b64url
        from agents_wire.signing import SIG_VERSION, signing_preimage, validate_auth

        key, did, _p = load(slug)
        sig = sign_b64url(key, signing_preimage(env, scope))
        return validate_auth({"v": SIG_VERSION, "signer": did, "sig": sig})
    return sign_envelope


def _did(slug):
    from agents_keys.store import load

    _key, did, _p = load(slug)
    return did


@pytest.fixture
def fleet(tmp_path, monkeypatch):
    """One test host dir holding every key + the hub-side device registry."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    (tmp_path / "host").mkdir(parents=True, exist_ok=True)
    from agents_keys.store import mint

    for slug in ("key-a", "key-hub", "key-b", "key-attacker", "key-guest", "user-u_one"):
        mint(slug)
    dids = {slug: _did(slug) for slug in
            ("key-a", "key-hub", "key-b", "key-attacker", "key-guest", "user-u_one")}
    # hub-side device registry: dev-a/dev-b are keyed owner-fleet hosts,
    # dev-guest is a keyed ws_member. dev-legacy deliberately absent.
    cdir = tmp_path / "host" / "clients"
    cdir.mkdir(parents=True, exist_ok=True)
    rows = {}
    for dev, slug, role, host_id in (
            ("dev-a", "key-a", "host", "host-a"),
            ("dev-b", "key-b", "host", "host-b"),
            ("dev-guest", "key-guest", "ws_member", "host-guest")):
        rows[dev] = {
            "label": dev, "host_id": host_id, "role": role,
            "pubkey_did": dids[slug], "created_at": 1, "last_seen": 1,
        }
    (cdir / "devices.json").write_text(json.dumps({"devices": rows}), encoding="utf-8")

    for d in ("a", "hub", "b"):
        _seed_grants(tmp_path / d)

    class F:
        pass

    f = F()
    f.tmp = tmp_path
    f.dids = dids
    f.queues = {"a2h": [], "h2a": [], "h2b": []}
    f.a = WsSync(WS, tmp_path / "a", "dev-a", "hub",
                 lambda k, p: f.queues["a2h"].append((k, p)),
                 origin_only=True,
                 sign_envelope=_signer_for("key-a"),
                 trusted_signers=None)
    # hub workers: is_hub gates keyed senders on registry consistency
    f.hub_a = WsSync(WS, tmp_path / "hub", "hubnode", "dev-a",
                     lambda k, p: f.queues["h2a"].append((k, p)),
                     peer_node="host-a", is_hub=True,
                     sign_envelope=_signer_for("key-hub"))
    f.hub_b = WsSync(WS, tmp_path / "hub", "hubnode", "dev-b",
                     lambda k, p: f.queues["h2b"].append((k, p)),
                     peer_node="host-b", is_hub=True,
                     sign_envelope=_signer_for("key-hub"),
                     book=f.hub_a.book)
    # spoke B with an explicit fleet trust anchor set
    f.fleet_signers = lambda: {dids["key-a"], dids["key-hub"], dids["key-b"]}
    f.queues["b2h"] = []
    f.b = WsSync(WS, tmp_path / "b", "dev-b", "hub",
                 lambda k, p: f.queues["b2h"].append((k, p)),
                 sign_envelope=_signer_for("key-b"),
                 trusted_signers=f.fleet_signers)

    def pump():
        rounds = 0
        while any(f.queues.values()):
            assert rounds < 12, "frame storm"
            rounds += 1
            for key, targets in (("a2h", (f.hub_a,)), ("h2a", (f.a,)),
                                 ("h2b", (f.b,)), ("b2h", (f.hub_b,))):
                q, f.queues[key] = f.queues[key], []
                for kind, p in q:
                    for w in targets:
                        getattr(w, f"on_{kind}")(p)
            # hub fan-out: drain both hub workers after inbound applied
            f.hub_a.drain()
            f.hub_b.drain()

    f.pump = pump
    yield f
    for w in (f.a, f.hub_a, f.hub_b, f.b):
        w.close()


def _tx_auth(ws_dir):
    conn = connect(ws_dir / "store.db")
    try:
        return [tuple(r) for r in conn.execute(
            "SELECT origin_signer, origin_sig FROM tx"
            " WHERE origin_signer IS NOT NULL").fetchall()]
    finally:
        conn.close()


def _refusal_reasons(ws_dir):
    conn = connect(ws_dir / "store.db")
    try:
        return [r[0] for r in conn.execute(
            "SELECT DISTINCT reason FROM refusal").fetchall()]
    finally:
        conn.close()


def _view_titles(ws_dir):
    conn = connect(ws_dir / "store.db")
    try:
        return [r[0] for r in conn.execute(
            "SELECT v FROM v_current WHERE a = 'title'").fetchall()]
    finally:
        conn.close()


def _signed_env(slug, actor, seq, hlc, datoms, scope=f"ws:{WS}", op="assert", note=None):
    env = {
        "v": 1, "actor": actor, "seq": seq, "hlc": hlc,
        "op": op, "note": note,
        "datoms": [{"e": e, "a": a, "v": v, "added": added} for e, a, v, added in datoms],
    }
    auth = _signer_for(slug)(env, scope)
    return {**env, "auth": auth}


def test_signed_op_converges_with_origin_auth_preserved(fleet):
    fleet.a.store.transact([Change(e=None, a="title", v="qa-one")], wrapper="test")
    fleet.a.drain()
    fleet.pump()
    assert "qa-one" in _view_titles(fleet.tmp / "hub")
    assert "qa-one" in _view_titles(fleet.tmp / "b")
    # origin signer/sig survive BOTH the hub ingest and the re-broadcast
    for side in ("hub", "b"):
        rows = _tx_auth(fleet.tmp / side)
        assert rows, f"no signed tx preserved on {side}"
        assert all(signer == fleet.dids["key-a"] and sig for signer, sig in rows)


def test_hub_tamper_one_char_hard_refused(fleet):
    fleet.a.store.transact([Change(e=None, a="title", v="untampered")], wrapper="test")
    fleet.a.drain()
    fleet.pump()
    # compromise the hub: rewrite one datom char inside the fanned-out batch
    env = _signed_env("key-a", "dev-a", 991, H1,
                      [("eT", "title", "original", True)])
    tampered = json.loads(json.dumps(env))
    tampered["datoms"][0]["v"] = "Xriginal"
    fleet.b.on_op({"ws": WS, "envelopes": [tampered], "batch_cursor": 1})
    assert "bad_signature" in _refusal_reasons(fleet.tmp / "b")
    assert "Xriginal" not in _view_titles(fleet.tmp / "b")
    assert "original" not in _view_titles(fleet.tmp / "b")


def test_forged_op_attacker_key_hard_refused(fleet):
    env = _signed_env("key-attacker", "dev-a", 992, H1,
                      [("eF", "title", "forged", True)])
    fleet.b.on_op({"ws": WS, "envelopes": [env], "batch_cursor": 2})
    assert "untrusted_signer" in _refusal_reasons(fleet.tmp / "b")
    assert "forged" not in _view_titles(fleet.tmp / "b")


def test_actor_spoof_hard_refused_at_hub(fleet):
    # keyed dev-a signs a frame claiming actor dev-b — valid signature,
    # impossible identity
    env = _signed_env("key-a", "dev-b", 993, H1,
                      [("eS", "title", "spoofed", True)])
    fleet.hub_a.on_op({"ws": WS, "envelopes": [env], "batch_cursor": 3})
    assert "actor_spoof" in _refusal_reasons(fleet.tmp / "hub")
    assert "spoofed" not in _view_titles(fleet.tmp / "hub")


def test_cross_workspace_replay_hard_refused(fleet):
    env = _signed_env("key-a", "dev-a", 994, H1,
                      [("eX", "title", "replayed", True)], scope="ws:alpha")
    # valid signature for ws:alpha, replayed into the ws:beta scope verifier
    env2 = dict(env)
    fleet.b.on_op({"ws": "beta", "envelopes": [env2], "batch_cursor": 4})
    assert "bad_signature" in _refusal_reasons(fleet.tmp / "b")
    assert "replayed" not in _view_titles(fleet.tmp / "b")


def test_anti_downgrade_and_legacy_grace(fleet):
    from klanker.oplog_auth import reset_unsigned_grace_count, unsigned_grace_count

    reset_unsigned_grace_count()
    # keyed dev-a strips its auth: hard refusal, no healing shortcut
    env = _signed_env("key-a", "dev-a", 995, H1,
                      [("eD", "title", "downgrade", True)])
    unsigned = {k: v for k, v in env.items() if k != "auth"}
    fleet.hub_a.on_op({"ws": WS, "envelopes": [unsigned], "batch_cursor": 5})
    assert "unsigned_downgrade" in _refusal_reasons(fleet.tmp / "hub")
    assert "downgrade" not in _view_titles(fleet.tmp / "hub")
    assert unsigned_grace_count() == 0

    # legacy unkeyed device (no registry row at all) in the grace window:
    # applies with the loud deprecation path counted. Frames arrive at the
    # legacy device's OWN hub worker — anti-downgrade keys off the transport
    # peer identity, never the frame's actor string.
    hub_legacy = WsSync(WS, fleet.tmp / "hub", "hubnode", "dev-legacy",
                        lambda k, p: None,
                        is_hub=True, sign_envelope=False,
                        book=fleet.hub_a.book)
    try:
        legacy = {
            "v": 1, "actor": "dev-legacy", "seq": 1, "hlc": H1,
            "op": "assert", "note": None,
            "datoms": [{"e": "eL", "a": "title", "v": "legacy-ok", "added": True}],
        }
        hub_legacy.on_op({"ws": WS, "envelopes": [legacy], "batch_cursor": 6})
        assert "legacy-ok" in _view_titles(fleet.tmp / "hub")
        assert unsigned_grace_count() == 1
    finally:
        hub_legacy.close()


def test_signer_revocation_fleetwide(fleet):
    from klanker.oplog_auth import is_signer_revoked, revoke_signer

    # owner revokes A's key at cutoff 2000 on the hub store; the revocation
    # datom replicates to B like any other op
    hub_conn = connect(fleet.tmp / "hub" / "store.db")
    try:
        cutoff = revoke_signer(hub_conn, fleet.dids["key-a"],
                               after_ord="0000000002000.00000.hubnode",
                               revoked_by="operator", node="hubnode")
        hub_conn.commit()
    finally:
        hub_conn.close()
    assert cutoff == "0000000002000.00000.hubnode"

    # pre-cutoff op stays valid — history is never rewritten
    pre = _signed_env("key-a", "dev-a", 996, H1, [("ePre", "title", "pre-ok", True)])
    fleet.hub_a.on_op({"ws": WS, "envelopes": [pre], "batch_cursor": 7})
    assert "pre-ok" in _view_titles(fleet.tmp / "hub")

    # post-cutoff op is hard-refused at the hub
    post = _signed_env("key-a", "dev-a", 997, H2, [("ePost", "title", "post-bad", True)])
    fleet.hub_a.on_op({"ws": WS, "envelopes": [post], "batch_cursor": 8})
    assert "signer_revoked" in _refusal_reasons(fleet.tmp / "hub")
    assert "post-bad" not in _view_titles(fleet.tmp / "hub")

    # revocation datom drains to B; the same post-cutoff op refuses there too
    fleet.hub_a.drain()
    fleet.hub_b.drain()
    fleet.pump()
    b_conn = connect(fleet.tmp / "b" / "store.db")
    try:
        assert is_signer_revoked(b_conn, fleet.dids["key-a"], H2) is True
        assert is_signer_revoked(b_conn, fleet.dids["key-a"], H1) is False
    finally:
        b_conn.close()
    post2 = _signed_env("key-a", "dev-a", 998, H2, [("ePost2", "title", "post-bad2", True)])
    fleet.b.on_op({"ws": WS, "envelopes": [post2], "batch_cursor": 9})
    assert "post-bad2" not in _view_titles(fleet.tmp / "b")


def test_guest_key_privileged_op_hard_refused(fleet):
    # the guest device's frames arrive at its own hub worker — registered
    # signer + matching actor pass the consistency gates, then the
    # privileged-authority gate refuses the ws_member role
    hub_g = WsSync(WS, fleet.tmp / "hub", "hubnode", "dev-guest",
                   lambda k, p: None,
                   peer_node="host-guest", is_hub=True, sign_envelope=False,
                   book=fleet.hub_a.book)
    try:
        env = _signed_env(
            "key-guest", "dev-guest", 999, H1,
            [("signer_rev:did:key:zfake", "signer_rev:did", "did:key:zfake", True)])
        hub_g.on_op({"ws": WS, "envelopes": [env], "batch_cursor": 10})
        assert "signer_unauthorized" in _refusal_reasons(fleet.tmp / "hub")

        # and the same for a scrub op
        scrub = _signed_env("key-guest", "dev-guest", 1000, H1, [], op="scrub", note="eVictim")
        hub_g.on_op({"ws": WS, "envelopes": [scrub], "batch_cursor": 11})
        reasons = _refusal_reasons(fleet.tmp / "hub")
        assert reasons.count("signer_unauthorized") >= 1
    finally:
        hub_g.close()


def test_unsigned_signer_rev_never_in_grace(fleet):
    # A legacy unkeyed member may write plain datoms inside the grace
    # window — but signer revocation must never travel unsigned, otherwise
    # grace itself is a fleet-wide key-revoke hole. (Scrub frames need no
    # twin rule at this layer: the store-layer host-capability gate #325
    # plus keyed-scrub fail-closed #316 already refuse them downstream.)
    from klanker.oplog_auth import reset_unsigned_grace_count, unsigned_grace_count

    reset_unsigned_grace_count()
    hub_legacy = WsSync(WS, fleet.tmp / "hub", "hubnode", "dev-legacy2",
                        lambda k, p: None,
                        is_hub=True, sign_envelope=False,
                        book=fleet.hub_a.book)
    try:
        rev = {
            "v": 1, "actor": "dev-legacy2", "seq": 1, "hlc": H1,
            "op": "assert", "note": None,
            "datoms": [{"e": "signer_rev:did:key:zowner", "a": "signer_rev:did",
                        "v": "did:key:zowner", "added": True}],
        }
        hub_legacy.on_op({"ws": WS, "envelopes": [rev], "batch_cursor": 20})
        conn = connect(fleet.tmp / "hub" / "store.db")
        try:
            n = conn.execute(
                "SELECT COUNT(*) FROM refusal WHERE reason='unsigned_privileged'").fetchone()[0]
        finally:
            conn.close()
        assert n >= 1
        assert "unsigned_privileged" in _refusal_reasons(fleet.tmp / "hub")
        # grace counter untouched — nothing about this frame was accepted
        assert unsigned_grace_count() == 0
    finally:
        hub_legacy.close()


def test_user_plane_signed_roundtrip_and_refusals(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    (tmp_path / "host").mkdir(parents=True, exist_ok=True)
    from agents_keys.store import mint

    for slug in ("key-device", "user-u_one"):
        try:
            mint(slug)
        except FileExistsError:
            pass
    user_did = _did("user-u_one")

    for d in ("ua", "ub"):
        _seed_grants(tmp_path / d)

    from klanker.oplog_auth import make_user_verifier, reset_unsigned_grace_count
    from klanker.usersync import UserSync

    reset_unsigned_grace_count()
    q = {"a2b": [], "b2a": []}
    ua = UserSync("u_one", tmp_path / "ua", "dev-a", "hub",
                  lambda k, p: q["a2b"].append((k, p)),
                  sign_envelope=_signer_for("user-u_one"),
                  verify_envelope=False)
    ub = UserSync("u_one", tmp_path / "ub", "dev-b", "hub",
                  lambda k, p: q["b2a"].append((k, p)),
                  sign_envelope=False,
                  verify_envelope=make_user_verifier(
                      ub_conn := connect(tmp_path / "ub" / "store.db"), "u_one",
                      expected_did=lambda: user_did))
    try:
        ua.store.transact([Change(e=None, a="title", v="user-secret")], wrapper="test")
        ua.drain()
        rounds = 0
        while q["a2b"] or q["b2a"]:
            rounds += 1
            assert rounds < 10
            a2b, q["a2b"] = q["a2b"], []
            b2a, q["b2a"] = q["b2a"], []
            for kind, p in a2b:
                getattr(ub, "on_ack" if "ack" in kind else "on_op")(p)
            for kind, p in b2a:
                getattr(ua, "on_ack" if "ack" in kind else "on_op")(p)
        assert "user-secret" in _view_titles(tmp_path / "ub")
        rows = _tx_auth(tmp_path / "ub")
        assert rows and all(signer == user_did for signer, _sig in rows)

        # wrong key: signed by the device key instead of the user key
        wrong = _signed_env("key-device", "dev-a", 991, H1,
                            [("eW", "title", "wrong-key", True)], scope="user:u_one")
        ub.on_op({"user": "u_one", "envelopes": [wrong], "batch_cursor": 50})
        assert "wrong-key" not in _view_titles(tmp_path / "ub")
        reasons_conn = connect(tmp_path / "ub" / "store.db")
        try:
            reasons = [r[0] for r in reasons_conn.execute(
                "SELECT DISTINCT reason FROM refusal").fetchall()]
        finally:
            reasons_conn.close()
        assert "signer_mismatch" in reasons or "bad_signature" in reasons

        # unsigned downgrade on a known-key plane
        unsigned = {
            "v": 1, "actor": "dev-a", "seq": 992, "hlc": H1,
            "op": "assert", "note": None,
            "datoms": [{"e": "eU", "a": "title", "v": "unsigned-user", "added": True}],
        }
        ub.on_op({"user": "u_one", "envelopes": [unsigned], "batch_cursor": 51})
        assert "unsigned-user" not in _view_titles(tmp_path / "ub")
        reasons_conn = connect(tmp_path / "ub" / "store.db")
        try:
            reasons = [r[0] for r in reasons_conn.execute(
                "SELECT DISTINCT reason FROM refusal").fetchall()]
        finally:
            reasons_conn.close()
        assert "unsigned_downgrade" in reasons
    finally:
        ua.close()
        ub.close()
        ub_conn.close()


def test_unkeyed_legacy_guest_cannot_self_sign_signer_rev(fleet):
    """A legacy unkeyed ws_member (no pubkey_did in devices.json) must NEVER
    be able to self-sign a signer_rev:* frame with a throwaway key and revoke
    keys fleet-wide — the hub privileged-op gate must fail closed."""
    dev_file = fleet.tmp / "host" / "clients" / "devices.json"
    data = json.loads(dev_file.read_text(encoding="utf-8"))
    data["devices"]["dev-legacy-guest"] = {
        "label": "legacy-guest", "host_id": "host-lg", "role": "ws_member",
        "created_at": 1, "last_seen": 1,
    }
    dev_file.write_text(json.dumps(data), encoding="utf-8")

    hub_lg = WsSync(WS, fleet.tmp / "hub", "hubnode", "dev-legacy-guest",
                    lambda k, p: None,
                    peer_node="host-lg", is_hub=True, sign_envelope=False,
                    book=fleet.hub_a.book)
    try:
        env = _signed_env(
            "key-attacker", "dev-legacy-guest", 1010, H1,
            [("signer_rev:" + fleet.dids["key-a"], "signer_rev:did", fleet.dids["key-a"], True),
             ("signer_rev:" + fleet.dids["key-a"], "signer_rev:after_ord", "0000000000001.00000.x", True)])
        hub_lg.on_op({"ws": WS, "envelopes": [env], "batch_cursor": 30})
        assert "signer_unauthorized" in _refusal_reasons(fleet.tmp / "hub")
        from klanker.oplog_auth import store_revoked_signers

        conn = connect(fleet.tmp / "hub" / "store.db")
        try:
            assert fleet.dids["key-a"] not in store_revoked_signers(conn)
        finally:
            conn.close()
    finally:
        hub_lg.close()


def test_revocation_cutoff_is_monotonic(fleet):
    """A later looser signer_rev:after_ord assertion (or a retraction) must
    never weaken an earlier revocation cutoff."""
    from agents_store.ingest import ingest
    from klanker.oplog_auth import is_signer_revoked, revoke_signer, store_revoked_signers

    t1 = "0000000001500.00000.hubnode"
    t_mid = "0000000002000.00000.dev-a"
    t2 = "0000000009000.00000.hubnode"
    target = fleet.dids["key-a"]
    entity = f"signer_rev:{target}"

    conn = connect(fleet.tmp / "hub" / "store.db")
    try:
        revoke_signer(conn, target, after_ord=t1, revoked_by="owner", node="hubnode")
        # Attempt to loosen cutoff via a higher-HLC write AND retract the attr
        ingest(conn, "hubnode", 701, "0000000002500.00000.hubnode",
               [(entity, "signer_rev:after_ord", t2, True)])
        ingest(conn, "hubnode", 702, "0000000002600.00000.hubnode",
               [(entity, "signer_rev:after_ord", t1, False),
                (entity, "signer_rev:did", target, False)])
        conn.commit()
        assert store_revoked_signers(conn)[target] == t1
        assert is_signer_revoked(conn, target, t_mid) is True
    finally:
        conn.close()

    mid_op = _signed_env("key-a", "dev-a", 1011, t_mid, [("eMid", "title", "sneak", True)])
    fleet.hub_a.on_op({"ws": WS, "envelopes": [mid_op], "batch_cursor": 31})
    assert "signer_revoked" in _refusal_reasons(fleet.tmp / "hub")
    assert "sneak" not in _view_titles(fleet.tmp / "hub")


def test_ws_signer_raises_on_corrupt_key_instead_of_silent_unsigned(tmp_path, monkeypatch):
    """When device.ed25519 exists on disk but is corrupt/unreadable,
    make_ws_signer must raise loudly instead of silently returning None."""
    host_dir = tmp_path / "corrupt-host"
    kdir = host_dir / "keys"
    kdir.mkdir(parents=True, exist_ok=True)
    (kdir / "device.ed25519").write_bytes(b"not-a-valid-ed25519-key")
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host_dir))

    from klanker.oplog_auth import make_ws_signer

    signer = make_ws_signer()
    assert signer is not None
    env = {
        "v": 1, "actor": "dev-a", "seq": 1, "hlc": H1,
        "op": "assert", "note": None,
        "datoms": [{"e": "e1", "a": "title", "v": "hi", "added": True}],
    }
    with pytest.raises(Exception):
        signer(env, f"ws:{WS}")


def test_same_ord_signed_conflict_converges_to_spoke(fleet):
    """A signed envelope carrying two conflicting card-one values at the same
    hlc canonicalizes at the hub (logging card_one_same_ord) and fans out
    the winner to spoke B cleanly without bad_signature deadlock."""
    conflict = _signed_env(
        "key-a", "dev-a", 1020, H1,
        [("eOrd", "title", "aaa-low", True),
         ("eOrd", "title", "zzz-high", True)])
    fleet.hub_a.on_op({"ws": WS, "envelopes": [conflict], "batch_cursor": 40})
    assert "card_one_same_ord" in _refusal_reasons(fleet.tmp / "hub")
    fleet.hub_b.drain()
    fleet.pump()
    assert "zzz-high" in _view_titles(fleet.tmp / "b")
    assert "bad_signature" not in _refusal_reasons(fleet.tmp / "b")


def test_scrubbed_signed_tx_catchup_converges_to_new_spoke(fleet):
    """After scrub_datoms deletes one attr from a multi-attr signed tx on the
    hub, a brand-new spoke catching up from cursor 0 must converge cleanly
    with the surviving datom and zero bad_signature refusals."""
    from agents_store.scrub import scrub_datoms

    # One signed tx from A carrying two attrs (title + status) on one entity
    mix_env = _signed_env(
        "key-a", "dev-a", 1030, H1,
        [("eScrubMix", "title", "keep-me", True),
         ("eScrubMix", "status", "secret-val", True)])
    fleet.hub_a.on_op({"ws": WS, "envelopes": [mix_env], "batch_cursor": 41})
    assert any(s == fleet.dids["key-a"] for s, _ in _tx_auth(fleet.tmp / "hub"))

    # Physically redact status="secret-val" on hub; title="keep-me" survives in the same tx
    hub_conn = connect(fleet.tmp / "hub" / "store.db")
    try:
        removed = scrub_datoms(hub_conn, a="status", v="secret-val")
        assert removed >= 1
    finally:
        hub_conn.close()

    # Brand-new Spoke C joins from cursor 0 with strict trusted_signers
    _seed_grants(fleet.tmp / "c")
    q_h2c, q_c2h = [], []
    hub_c = WsSync(WS, fleet.tmp / "hub", "hubnode", "dev-c",
                   lambda k, p: q_h2c.append((k, p)),
                   peer_node="host-c", is_hub=True,
                   sign_envelope=_signer_for("key-hub"),
                   book=fleet.hub_a.book)
    spoke_c = WsSync(WS, fleet.tmp / "c", "dev-c", "hub",
                     lambda k, p: q_c2h.append((k, p)),
                     sign_envelope=_signer_for("key-b"),
                     trusted_signers=fleet.fleet_signers)
    try:
        hub_c.drain()
        rounds = 0
        while q_h2c or q_c2h:
            rounds += 1
            assert rounds < 10
            h2c, q_h2c = q_h2c, []
            c2h, q_c2h = q_c2h, []
            for kind, p in h2c:
                getattr(spoke_c, f"on_{kind}")(p)
            for kind, p in c2h:
                getattr(hub_c, f"on_{kind}")(p)
            hub_c.drain()
        assert "keep-me" in _view_titles(fleet.tmp / "c")
        c_conn = connect(fleet.tmp / "c" / "store.db")
        try:
            statuses = [r[0] for r in c_conn.execute(
                "SELECT v FROM v_current WHERE e = 'eScrubMix' AND a = 'status'").fetchall()]
            assert statuses == []
        finally:
            c_conn.close()
        assert "bad_signature" not in _refusal_reasons(fleet.tmp / "c")
    finally:
        hub_c.close()
        spoke_c.close()


# ---------------------------------------------------------------------------
# #339 Fleet pubkey trust distribution + #340 User-plane signer pinning
# ---------------------------------------------------------------------------

def test_fleet_key_directory_pins_spoke_and_refuses_compromised_hub_key(fleet, monkeypatch):
    """#339: Hub publishes fleet_key:*; spoke with default production wiring
    (no explicit trusted_signers arg, no local devices.json) accepts fleet
    members and refuses a compromised hub injecting a fresh attacker key."""
    from agents_keys.store import key_path
    from klanker.oplog_auth import publish_fleet_keys, store_trusted_signers

    # Point DEVICE_KEY_SLUG at hub's key for publish_fleet_keys
    hub_key = key_path("key-hub").read_bytes()
    dev_key_file = key_path("device")
    dev_key_file.write_bytes(hub_key)
    try:
        hub_conn = connect(fleet.tmp / "hub" / "store.db")
        try:
            n = publish_fleet_keys(hub_conn, node="hubnode")
            assert n >= 3  # hub + dev-a + dev-b (+ dev-guest)
        finally:
            hub_conn.close()
    finally:
        dev_key_file.unlink(missing_ok=True)

    # Fresh production-default Spoke D (NO trusted_signers= override!)
    _seed_grants(fleet.tmp / "d")
    q_h2d, q_d2h = [], []
    hub_d = WsSync(WS, fleet.tmp / "hub", "hubnode", "dev-b",
                   lambda k, p: q_h2d.append((k, p)),
                   peer_node="host-b", is_hub=True,
                   sign_envelope=_signer_for("key-hub"),
                   book=fleet.hub_a.book)
    spoke_d = WsSync(WS, fleet.tmp / "d", "dev-b", "hub",
                     lambda k, p: q_d2h.append((k, p)),
                     sign_envelope=_signer_for("key-b"))
    try:
        # Simulate empty devices.json on pure spoke D during verification
        monkeypatch.setattr("agents_relay.devices.all_device_pubkeys", lambda: {})
        hub_d.drain()
        while q_h2d:
            kind, p = q_h2d.pop(0)
            getattr(spoke_d, f"on_{kind}")(p)
        d_conn = connect(fleet.tmp / "d" / "store.db")
        try:
            trusted = store_trusted_signers(d_conn)
            assert fleet.dids["key-hub"] in trusted
            assert fleet.dids["key-a"] in trusted
            assert fleet.dids["key-b"] in trusted
        finally:
            d_conn.close()

        # Legitimate op from Spoke A passes
        ok_env = _signed_env("key-a", "dev-a", 2001, H1, [("eLegit", "title", "from-a", True)])
        spoke_d.on_op({"ws": WS, "envelopes": [ok_env], "batch_cursor": 50})
        assert "from-a" in _view_titles(fleet.tmp / "d")

        # Compromised hub mints a fresh attacker key and tries to inject
        evil_env = _signed_env("key-attacker", "hubnode", 2002, H2, [("eEvil", "title", "injected", True)])
        spoke_d.on_op({"ws": WS, "envelopes": [evil_env], "batch_cursor": 51})
        assert "untrusted_signer" in _refusal_reasons(fleet.tmp / "d")
        assert "injected" not in _view_titles(fleet.tmp / "d")
    finally:
        hub_d.close()
        spoke_d.close()


def test_spoke_privileged_op_gate_refuses_ws_member_after_fleet_dir(fleet, monkeypatch):
    """#339: Once fleet_key:* replicates to a pure spoke (no local devices.json),
    a compromised hub forwarding a ws_member's privileged op (signer_rev /
    fleet_key / scrub) is refused signer_unauthorized on the spoke."""
    from agents_keys.store import key_path
    from klanker.oplog_auth import publish_fleet_keys

    dev_key_file = key_path("device")
    dev_key_file.write_bytes(key_path("key-hub").read_bytes())
    try:
        hub_conn = connect(fleet.tmp / "hub" / "store.db")
        try:
            publish_fleet_keys(hub_conn, node="hubnode")
        finally:
            hub_conn.close()
    finally:
        dev_key_file.unlink(missing_ok=True)

    _seed_grants(fleet.tmp / "e")
    q_h2e = []
    hub_e = WsSync(WS, fleet.tmp / "hub", "hubnode", "dev-b",
                   lambda k, p: q_h2e.append((k, p)),
                   peer_node="host-b", is_hub=True,
                   sign_envelope=_signer_for("key-hub"),
                   book=fleet.hub_a.book)
    spoke_e = WsSync(WS, fleet.tmp / "e", "dev-b", "hub",
                     lambda k, p: None,
                     sign_envelope=_signer_for("key-b"))
    try:
        monkeypatch.setattr("agents_relay.devices.all_device_pubkeys", lambda: {})
        hub_e.drain()
        while q_h2e:
            kind, p = q_h2e.pop(0)
            getattr(spoke_e, f"on_{kind}")(p)

        # Guest IS in fleet_key (active, role=ws_member) so normal datoms pass
        guest_ok = _signed_env("key-guest", "dev-guest", 2101, H1, [("eGuest", "title", "guest-hi", True)])
        spoke_e.on_op({"ws": WS, "envelopes": [guest_ok], "batch_cursor": 60})
        assert "guest-hi" in _view_titles(fleet.tmp / "e")

        # Guest trying to write fleet_key:* or signer_rev:* is refused on spoke!
        guest_poison = _signed_env(
            "key-guest", "dev-guest", 2102, H2,
            [(f"fleet_key:{fleet.dids['key-attacker']}", "fleet_key:did", fleet.dids["key-attacker"], True),
             (f"fleet_key:{fleet.dids['key-attacker']}", "fleet_key:role", "host", True),
             (f"fleet_key:{fleet.dids['key-attacker']}", "fleet_key:active", "true", True)])
        spoke_e.on_op({"ws": WS, "envelopes": [guest_poison], "batch_cursor": 61})
        assert "signer_unauthorized" in _refusal_reasons(fleet.tmp / "e")
    finally:
        hub_e.close()
        spoke_e.close()


def test_unsigned_fleet_key_and_user_key_refused_in_grace(fleet):
    """#339/#340: Unsigned trust-directory datoms refuse unsigned_privileged even in grace."""
    unsigned_fk = {
        "v": 1, "actor": "dev-legacy", "seq": 2201, "hlc": H1,
        "op": "assert", "note": None,
        "datoms": [
            {"e": f"fleet_key:{fleet.dids['key-attacker']}", "a": "fleet_key:did",
             "v": fleet.dids["key-attacker"], "added": True},
        ],
    }
    fleet.b.on_op({"ws": WS, "envelopes": [unsigned_fk], "batch_cursor": 70})
    assert "unsigned_privileged" in _refusal_reasons(fleet.tmp / "b")

    u_dir = fleet.tmp / "u-unsigned"
    u_sync = UserSync("u-test", u_dir, "dev-b", "hub", lambda k, p: None,
                      sign_envelope=False)
    try:
        unsigned_uk = {
            "v": 1, "actor": "dev-legacy", "seq": 2202, "hlc": H1,
            "op": "assert", "note": None,
            "datoms": [
                {"e": "user_key:u-test", "a": "user_key:did",
                 "v": fleet.dids["key-attacker"], "added": True},
            ],
        }
        u_sync.on_op({"user": "u-test", "envelopes": [unsigned_uk], "batch_cursor": 71})
        assert "unsigned_privileged" in _refusal_reasons(u_dir)
    finally:
        u_sync.close()


def test_fleet_key_deactivation_evicts_removed_device(fleet, monkeypatch):
    """#339: Removing a device from hub devices.json sets fleet_key:active=false
    and causes spokes to refuse subsequent ops from the removed key."""
    from agents_keys.store import key_path
    from klanker.oplog_auth import publish_fleet_keys, store_trusted_signers

    dev_key_file = key_path("device")
    dev_key_file.write_bytes(key_path("key-hub").read_bytes())
    _seed_grants(fleet.tmp / "f")
    q_h2f = []
    hub_f = WsSync(WS, fleet.tmp / "hub", "hubnode", "dev-b",
                   lambda k, p: q_h2f.append((k, p)),
                   peer_node="host-b", is_hub=True,
                   sign_envelope=_signer_for("key-hub"),
                   book=fleet.hub_a.book)
    spoke_f = WsSync(WS, fleet.tmp / "f", "dev-b", "hub",
                     lambda k, p: None,
                     sign_envelope=_signer_for("key-b"))
    try:
        hub_conn = connect(fleet.tmp / "hub" / "store.db")
        try:
            publish_fleet_keys(hub_conn, node="hubnode")
        finally:
            hub_conn.close()
        hub_f.drain()
        while q_h2f:
            kind, p = q_h2f.pop(0)
            getattr(spoke_f, f"on_{kind}")(p)

        # Now remove dev-a from hub's devices.json and republish
        dev_file = fleet.tmp / "host" / "clients" / "devices.json"
        doc = json.loads(dev_file.read_text(encoding="utf-8"))
        doc["devices"].pop("dev-a", None)
        dev_file.write_text(json.dumps(doc), encoding="utf-8")
        hub_conn = connect(fleet.tmp / "hub" / "store.db")
        try:
            changed = publish_fleet_keys(hub_conn, node="hubnode")
            assert changed >= 1
        finally:
            hub_conn.close()
        hub_f.drain()
        monkeypatch.setattr("agents_relay.devices.all_device_pubkeys", lambda: {})
        while q_h2f:
            kind, p = q_h2f.pop(0)
            getattr(spoke_f, f"on_{kind}")(p)

        f_conn = connect(fleet.tmp / "f" / "store.db")
        try:
            assert fleet.dids["key-a"] not in store_trusted_signers(f_conn)
        finally:
            f_conn.close()
        env_a = _signed_env("key-a", "dev-a", 2301, H2, [("eGone", "title", "after-remove", True)])
        spoke_f.on_op({"ws": WS, "envelopes": [env_a], "batch_cursor": 80})
        assert "untrusted_signer" in _refusal_reasons(fleet.tmp / "f")
        assert "after-remove" not in _view_titles(fleet.tmp / "f")
    finally:
        dev_key_file.unlink(missing_ok=True)
        hub_f.close()
        spoke_f.close()


def test_user_plane_signer_pinning_refuses_wrong_key_and_downgrade(fleet):
    """#340: Production UserSync (no explicit expected_did) replicates user_key:<uid>,
    pins the owner's DID on a sibling host without a local user key, and refuses
    both wrong-key frames (signer_mismatch) and unsigned frames (unsigned_downgrade)."""
    from agents_keys.store import key_path
    from agents_relay.devicekeys import user_key_slug
    from klanker.oplog_auth import publish_user_key, store_user_key_did

    uid = "u_pin_owner"
    u_src_dir = fleet.tmp / "u-src"
    u_dst_dir = fleet.tmp / "u-dst"

    # Host 1 holds the user's signing key and publishes user_key + a user datom
    u_key_file = key_path(user_key_slug(uid))
    u_key_file.write_bytes(key_path("user-u_one").read_bytes())
    q_s2d = []
    u_src = UserSync(uid, u_src_dir, "dev-a", "hub",
                     lambda k, p: q_s2d.append((k, p)))
    u_dst = UserSync(uid, u_dst_dir, "dev-b", "hub", lambda k, p: None,
                     sign_envelope=False)
    try:
        from agents_store.ingest import ingest
        _seed_grants(u_src_dir)
        _seed_grants(u_dst_dir)
        assert publish_user_key(u_src.conn, uid, node="dev-a") is True
        ingest(u_src.conn, "dev-a", 1, H1, [("u1", "title", "owner-note", True)])
        u_src.conn.commit()
        u_src.drain()
        assert q_s2d

        # Simulate Host 2 NOT holding the user private key locally
        u_key_file.unlink(missing_ok=True)
        for kind, p in q_s2d:
            assert kind == "user:op"
            u_dst.on_op(p)

        assert store_user_key_did(u_dst.conn, uid) == fleet.dids["user-u_one"]
        assert "owner-note" in _view_titles(u_dst_dir)

        # Wrong key on user plane -> signer_mismatch
        bad_env = _signed_env("key-attacker", "dev-a", 50, H2,
                              [("uBad", "title", "forged-user", True)],
                              scope=f"user:{uid}")
        u_dst.on_op({"user": uid, "envelopes": [bad_env], "batch_cursor": 50})
        assert "signer_mismatch" in _refusal_reasons(u_dst_dir)
        assert "forged-user" not in _view_titles(u_dst_dir)

        # Unsigned frame on pinned user plane -> unsigned_downgrade
        unsigned_env = {
            "v": 1, "actor": "dev-a", "seq": 51, "hlc": H2,
            "op": "assert", "note": None,
            "datoms": [{"e": "uDown", "a": "title", "v": "downgraded", "added": True}],
        }
        u_dst.on_op({"user": uid, "envelopes": [unsigned_env], "batch_cursor": 51})
        assert "unsigned_downgrade" in _refusal_reasons(u_dst_dir)
        assert "downgraded" not in _view_titles(u_dst_dir)
    finally:
        u_key_file.unlink(missing_ok=True)
        u_src.close()
        u_dst.close()


def test_user_plane_tofu_pin_without_user_key_datom(fleet):
    """#340: Even without an explicit user_key:<uid> datom, the first verified
    signed user-plane frame writes signer_pin.json and pins subsequent frames."""
    uid = "u_tofu"
    u_dir = fleet.tmp / "u-tofu"
    _seed_grants(u_dir)
    u_sync = UserSync(uid, u_dir, "dev-b", "hub", lambda k, p: None,
                      sign_envelope=False)
    try:
        first = _signed_env("user-u_one", "dev-a", 10, H1,
                            [("eTofu", "title", "first-signed", True)],
                            scope=f"user:{uid}")
        u_sync.on_op({"user": uid, "envelopes": [first], "batch_cursor": 10})
        assert "first-signed" in _view_titles(u_dir)
        assert (u_dir / "signer_pin.json").is_file()

        second_wrong = _signed_env("key-attacker", "dev-a", 11, H2,
                                   [("eTofu2", "title", "hijack", True)],
                                   scope=f"user:{uid}")
        u_sync.on_op({"user": uid, "envelopes": [second_wrong], "batch_cursor": 11})
        assert "signer_mismatch" in _refusal_reasons(u_dir)
        assert "hijack" not in _view_titles(u_dir)
    finally:
        u_sync.close()

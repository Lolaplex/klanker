"""Falsifying acceptance oracle for cross-klanker federation (#351 Part B).

Two fully isolated FederationManager instances (separate tmp_path roots,
separate keys, zero shared workspaces) talk over a real agents-relay HTTP
server: signed discovery, E2E encrypted delivery, persistent replay
protection across restart, grant revocation, persona scope default-deny,
and the board dropbox ciphertext-only fallback.
"""
from __future__ import annotations

import json
import sqlite3
import threading
from http.client import HTTPConnection

import pytest

import agents_relay.http_adapter as ha
from agents_relay.config import RelayConfig
from agents_relay.http_adapter import serve_http

from klanker.federation import FederationManager

CANARY = "TOP_SECRET_CANARY_42"


def _cfg() -> RelayConfig:
    return RelayConfig(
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


class _Srv:
    def __init__(self) -> None:
        self.server = serve_http(_cfg())
        self.host, self.port = self.server.server_address  # type: ignore[misc]
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def post(self, path, body):
        raw = json.dumps(body).encode()
        conn = HTTPConnection(self.host, self.port, timeout=8)
        conn.request("POST", path, body=raw, headers={"Content-Type": "application/json"})
        resp = conn.getresponse()
        data = resp.read()
        status = resp.status
        conn.close()
        return status, json.loads(data.decode("utf-8") or "{}")


@pytest.fixture
def pair(tmp_path, monkeypatch):
    """Isolated managers A and B plus a live strict-auth relay serving B."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setenv("RELAY_AUTH_MODE", "strict")
    dir_a = tmp_path / "alice"
    dir_b = tmp_path / "bob"
    mgr_a = FederationManager(dir_a)
    mgr_b = FederationManager(dir_b)
    srv = _Srv()
    inbox_url = f"{srv.base_url}/v1/federation/inbox"

    state = {"mgr_b": mgr_b}

    def wire(manager):
        ha.federation_card_fn = lambda: manager.agent_card(inbox_url=inbox_url)
        ha.federation_inbox_fn = lambda body, headers: manager.receive_inbox(body, headers)
        ha.federation_ack_fn = lambda body, headers: manager.receive_ack(body, headers)

    wire(mgr_b)

    class Pair:
        pass

    p = Pair()
    p.a = mgr_a
    p.b = mgr_b
    p.srv = srv
    p.dir_b = dir_b
    p.inbox_url = inbox_url
    p.wire = wire
    p.state = state
    yield p
    srv.close()
    mgr_a.close()
    if state["mgr_b"] is not None:
        try:
            state["mgr_b"].close()
        except Exception:  # noqa: BLE001
            pass
    ha.federation_card_fn = None
    ha.federation_inbox_fn = None
    ha.federation_ack_fn = None


def _grant_for_a(p, scopes=("a2a:send", "persona:assistant")):
    return p.state["mgr_b"].mint_grant(p.a.did, list(scopes))


def _a_send(p, grant, *, to_persona="assistant", direct_post=None, board_put=None):
    card = FederationManager.fetch_agent_card(p.srv.base_url)
    p.a.trust_contact(card.as_dict(), label="bob")
    return p.a.send_message(
        card.as_dict(),
        from_persona="assistant",
        to_persona=to_persona,
        body=CANARY,
        grant=grant,
        direct_post=direct_post,
        board_put=board_put,
    )


def test_full_didactic_oracle(pair):
    p = pair
    # a) B mints a fed-grant for A.
    grant = _grant_for_a(p)
    assert grant["issuer_did"] == p.b.did
    assert grant["subject_did"] == p.a.did

    # c) A fetches B's signed card over real HTTP, seals, sends direct.
    result = _a_send(p, grant)
    assert result["ok"] is True, result
    assert result["status"] == "acked", result

    # d) B quarantines the plaintext; the ack verifies cryptographically.
    rows = p.state["mgr_b"].list_quarantine()
    assert len(rows) == 1
    row = rows[0]
    assert row["body"] == CANARY
    assert row["origin"] == "external_federation"
    assert row["quarantined"] is True
    assert row["to_persona"] == "assistant"
    ack = result["ack"]
    assert ack is not None
    verified = FederationManager.verify_ack(ack, expected_recipient_did=p.b.did)
    assert verified["msg_id"] == result["msg_id"]
    assert verified["status"] == "accepted"

    # e) replay attack across a manager restart -> persistent 409.
    #    Rebuild the exact original POST body from A's outbound ledger.
    conn = sqlite3.connect(str(p.a.db_path))
    env_json, grant_json = conn.execute(
        "SELECT envelope_json, grant_json FROM outbound_queue WHERE msg_id=?",
        (result["msg_id"],)).fetchone()
    conn.close()
    replay_body = {"envelope": json.loads(env_json), "grant": json.loads(grant_json)}

    p.b.close()
    p.state["mgr_b"] = None
    mgr_b2 = FederationManager(p.dir_b)
    p.state["mgr_b"] = mgr_b2
    p.wire(mgr_b2)
    assert mgr_b2.did == p.b.did  # host-only keys persist across restart

    status, resp = p.srv.post("/v1/federation/inbox", replay_body)
    assert status == 409
    assert resp["error"] == "replay_detected"
    # and the replay did not duplicate the quarantine row
    assert len(mgr_b2.list_quarantine()) == 1

    # f) revocation: revoke the grant, send a new message -> 403 grant_revoked.
    assert mgr_b2.revoke_grant(grant["grant_id"]) is True
    result2 = _a_send(p, grant)
    assert result2["ok"] is False or result2.get("status") != "acked"
    rows = mgr_b2.list_quarantine()
    assert len(rows) == 1  # nothing new landed


def test_revoked_grant_wire_status(pair):
    p = pair
    grant = _grant_for_a(p)
    p.state["mgr_b"].revoke_grant(grant["grant_id"])
    captured = {}

    def poster(url, payload, headers):
        captured["payload"] = payload
        return p.srv.post("/v1/federation/inbox", payload)

    result = _a_send(p, grant, direct_post=poster)
    assert result["ok"] is False
    assert result["status"] == "queued_retry"
    status, resp = p.srv.post("/v1/federation/inbox", captured["payload"])
    assert status == 403
    assert resp["error"] == "grant_revoked"


def test_persona_scope_default_deny(pair):
    p = pair
    # grant scoped to a different persona only
    grant = _grant_for_a(p, scopes=["a2a:send", "persona:other"])
    captured = {}

    def poster(url, payload, headers):
        captured["payload"] = payload
        return p.srv.post("/v1/federation/inbox", payload)

    result = _a_send(p, grant, direct_post=poster)  # sends to_persona=assistant
    assert result["ok"] is False
    status, resp = p.srv.post("/v1/federation/inbox", captured["payload"])
    assert status == 403
    assert resp["error"] == "grant_scope_denied"
    assert p.state["mgr_b"].list_quarantine() == []

    # missing grant fails closed with 400
    envelope = captured["payload"]["envelope"]
    status, resp = p.srv.post("/v1/federation/inbox", {"envelope": envelope})
    assert status == 400
    assert resp["error"] == "invalid_request"


def test_board_fallback_ciphertext_only(pair):
    p = pair
    grant = _grant_for_a(p)
    captured = {}

    def failing_post(url, payload, headers):
        raise ConnectionError("direct lane down")

    def board_put(*, to_did, payload):
        captured["to_did"] = to_did
        captured["payload"] = payload

    result = _a_send(p, grant, direct_post=failing_post, board_put=board_put)
    assert result["ok"] is True
    assert result["status"] == "delivered_board"

    # the board sees ONLY ciphertext — the canary never appears in the drop
    assert CANARY not in json.dumps(captured["payload"])
    assert captured["payload"]["kind"] == "e2e-a2a/1"
    assert captured["to_did"] == p.b.did

    # B ingests the board drop and decrypts the canary into quarantine
    results = p.state["mgr_b"].pull_from_board_messages([{"payload": captured["payload"]}])
    assert results[0]["ok"] is True, results[0]
    rows = p.state["mgr_b"].list_quarantine()
    assert len(rows) == 1
    assert rows[0]["body"] == CANARY
    assert rows[0]["origin"] == "external_federation"


def test_rate_limit(pair):
    p = pair
    grant = p.state["mgr_b"].mint_grant(p.a.did, ["a2a:send"], max_rpm=1)
    first = _a_send(p, grant)
    assert first["ok"] is True, first
    second = _a_send(p, grant)
    assert second["ok"] is False  # 429 -> queued_retry
    rows = p.state["mgr_b"].list_quarantine()
    assert len(rows) == 1

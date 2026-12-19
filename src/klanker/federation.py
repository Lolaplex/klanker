"""Cross-klanker federation runtime (klanker side of agents-relay#351).

Owns host-only federation keys, the persistent contact/grant/replay/rate
ledger, the quarantine inbox, the outbound queue, and the direct+board
delivery lanes. Wire cryptography lives in ``agents_wire.federation`` —
this module is behavior only.
"""
from __future__ import annotations

import json
import logging
import os
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from urllib.request import Request, urlopen

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

from agents_wire._keys import (
    b64url_decode,
    b64url_encode,
    did_from_secret,
    sign_ed25519,
    verify_ed25519_did,
)
from agents_wire.canon import canonical_json_bytes
from agents_wire.errors import WireError
from agents_wire.federation import (
    FederationError,
    FederationExpiryError,
    FederationScopeError,
    VerifiedAgentCard,
    VerifiedGrant,
    build_agent_card,
    open_a2a_envelope,
    seal_a2a_envelope,
    sign_agent_card,
    sign_federation_grant,
    verify_agent_card,
    verify_federation_grant,
)

log = logging.getLogger(__name__)

FED_ACK_SCHEMA = "fed-ack-ed25519/1"
FED_ACK_DOMAIN = "agents-federation-ack/1"


class GrantRevokedError(FederationError):
    """The presented grant was revoked locally (or never issued here)."""


def _now(now: int | None) -> int:
    return int(time.time()) if now is None else int(now)


def _b64url_decode_loose(value: str) -> bytes:
    return b64url_decode(value, WireError, "$", length=None)


class FederationManager:
    """One host's federation identity, ledger, and message lanes."""

    def __init__(
        self,
        root_dir: Path,
        *,
        inbox_url: str = "",
        public_personas: list | None = None,
        ed25519_sk: bytes | None = None,
        x25519_sk: bytes | None = None,
    ) -> None:
        self.root_dir = Path(root_dir)
        self.inbox_url = str(inbox_url or "")
        self.public_personas = list(public_personas or [])
        keys_dir = self.root_dir / "keys"
        self._ed25519_sk = ed25519_sk if ed25519_sk is not None else self._load_or_mint_key(
            keys_dir / "federation.ed25519", Ed25519PrivateKey.generate().private_bytes_raw)
        self._x25519_sk = x25519_sk if x25519_sk is not None else self._load_or_mint_key(
            keys_dir / "federation.x25519", X25519PrivateKey.generate().private_bytes_raw)
        self.did = did_from_secret(self._ed25519_sk, WireError)
        xpriv = X25519PrivateKey.from_private_bytes(self._x25519_sk)
        self.x25519_pub_b64 = b64url_encode(xpriv.public_key().public_bytes_raw())
        self.db_path = self.root_dir / "federation.db"
        self.root_dir.mkdir(parents=True, exist_ok=True)
        self._db_lock = threading.Lock()
        self._db = sqlite3.connect(str(self.db_path), check_same_thread=False)
        self._db.execute("PRAGMA journal_mode=WAL")
        self._init_schema()

    @staticmethod
    def _load_or_mint_key(path: Path, generate) -> bytes:
        if path.is_file():
            raw = path.read_bytes()
            if len(raw) != 32:
                raise ValueError(f"federation key {path} must be 32 raw bytes")
            return raw
        path.parent.mkdir(parents=True, exist_ok=True)
        raw = generate()
        path.write_bytes(raw)
        if os.name != "nt":
            os.chmod(path, 0o600)
        return raw

    def _init_schema(self) -> None:
        with self._db_lock:
            self._db.executescript(
                """
                CREATE TABLE IF NOT EXISTS contacts(
                    did TEXT PRIMARY KEY,
                    x25519_pub TEXT NOT NULL,
                    inbox_url TEXT NOT NULL,
                    card_json TEXT NOT NULL,
                    label TEXT NOT NULL DEFAULT '',
                    approved_at INTEGER NOT NULL,
                    expires_at INTEGER NOT NULL,
                    revoked INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS grants(
                    grant_id TEXT PRIMARY KEY,
                    direction TEXT NOT NULL,
                    issuer_did TEXT NOT NULL,
                    subject_did TEXT NOT NULL,
                    scopes_json TEXT NOT NULL,
                    max_rpm INTEGER,
                    issued_at INTEGER NOT NULL,
                    expires_at INTEGER NOT NULL,
                    grant_json TEXT NOT NULL,
                    revoked_at INTEGER
                );
                CREATE TABLE IF NOT EXISTS replay_cache(
                    sender_did TEXT NOT NULL,
                    msg_id TEXT NOT NULL,
                    expires_at INTEGER NOT NULL,
                    PRIMARY KEY (sender_did, msg_id)
                );
                CREATE TABLE IF NOT EXISTS rate_limits(
                    sender_did TEXT NOT NULL,
                    grant_id TEXT NOT NULL,
                    ts INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS quarantine_inbox(
                    msg_id TEXT PRIMARY KEY,
                    thread_id TEXT NOT NULL,
                    sender_did TEXT NOT NULL,
                    from_persona TEXT NOT NULL,
                    to_persona TEXT NOT NULL,
                    body TEXT NOT NULL,
                    grant_id TEXT,
                    meta_json TEXT NOT NULL,
                    origin TEXT NOT NULL,
                    quarantined INTEGER NOT NULL,
                    received_at INTEGER NOT NULL,
                    acked_at INTEGER,
                    approved_at INTEGER
                );
                CREATE TABLE IF NOT EXISTS outbound_queue(
                    msg_id TEXT PRIMARY KEY,
                    recipient_did TEXT NOT NULL,
                    inbox_url TEXT NOT NULL,
                    envelope_json TEXT NOT NULL,
                    grant_json TEXT NOT NULL,
                    status TEXT NOT NULL,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    last_error TEXT NOT NULL DEFAULT '',
                    created_at INTEGER NOT NULL,
                    acked_at INTEGER,
                    ack_json TEXT
                );
                """
            )
            self._db.commit()

    def close(self) -> None:
        with self._db_lock:
            try:
                self._db.close()
            except sqlite3.Error:
                pass

    # -- agent card -------------------------------------------------------

    def agent_card(
        self,
        *,
        inbox_url: str | None = None,
        public_personas: list | None = None,
        ttl_seconds: int = 3600,
        now: int | None = None,
    ) -> dict:
        url = inbox_url if inbox_url is not None else self.inbox_url
        personas = public_personas if public_personas is not None else self.public_personas
        issued = _now(now)
        card = build_agent_card(
            self.did,
            self.x25519_pub_b64,
            url,
            personas,
            issued_at=issued,
            ttl_seconds=ttl_seconds,
        )
        return sign_agent_card(card, self._ed25519_sk)

    @staticmethod
    def fetch_agent_card(base_url: str, *, opener=None, now: int | None = None) -> VerifiedAgentCard:
        url = base_url.rstrip("/") + "/.well-known/klanker-agent.json"
        if opener is not None:
            data = opener(url)
        else:
            with urlopen(Request(url, headers={"Accept": "application/json"}), timeout=10) as resp:
                data = resp.read()
        if isinstance(data, (bytes, bytearray)):
            card = json.loads(bytes(data).decode("utf-8"))
        elif isinstance(data, str):
            card = json.loads(data)
        else:
            card = data
        return verify_agent_card(card, now=now)

    # -- contacts ---------------------------------------------------------

    def trust_contact(self, card: dict, *, label: str = "", now: int | None = None) -> dict:
        verified = verify_agent_card(card, now=now)
        ts = _now(now)
        with self._db_lock:
            self._db.execute(
                "INSERT INTO contacts(did, x25519_pub, inbox_url, card_json, label,"
                " approved_at, expires_at, revoked) VALUES(?,?,?,?,?,?,?,0)"
                " ON CONFLICT(did) DO UPDATE SET x25519_pub=excluded.x25519_pub,"
                " inbox_url=excluded.inbox_url, card_json=excluded.card_json,"
                " label=excluded.label, approved_at=excluded.approved_at,"
                " expires_at=excluded.expires_at, revoked=0",
                (verified["did"], verified["x25519_pub"], verified["inbox_url"],
                 json.dumps(verified.as_dict(), sort_keys=True), str(label or ""),
                 ts, int(verified["expires_at"])),
            )
            self._db.commit()
        return verified.as_dict()

    def list_contacts(self) -> list[dict]:
        with self._db_lock:
            rows = self._db.execute(
                "SELECT did, x25519_pub, inbox_url, card_json, label, approved_at,"
                " expires_at, revoked FROM contacts ORDER BY did"
            ).fetchall()
        return [
            {
                "did": r[0], "x25519_pub": r[1], "inbox_url": r[2],
                "card": json.loads(r[3]), "label": r[4], "approved_at": r[5],
                "expires_at": r[6], "revoked": bool(r[7]),
            }
            for r in rows
        ]

    def revoke_contact(self, did: str) -> bool:
        with self._db_lock:
            cur = self._db.execute("UPDATE contacts SET revoked=1 WHERE did=?", (did,))
            self._db.commit()
        return cur.rowcount > 0

    # -- grants -----------------------------------------------------------

    def mint_grant(
        self,
        subject_did: str,
        scopes: list[str],
        *,
        max_rpm: int | None = 60,
        ttl_seconds: int = 86400,
        now: int | None = None,
    ) -> dict:
        issued = _now(now)
        grant = sign_federation_grant(
            self._ed25519_sk,
            subject_did=subject_did,
            scopes=list(scopes),
            max_rpm=max_rpm,
            issued_at=issued,
            ttl_seconds=ttl_seconds,
        )
        with self._db_lock:
            self._db.execute(
                "INSERT OR REPLACE INTO grants(grant_id, direction, issuer_did,"
                " subject_did, scopes_json, max_rpm, issued_at, expires_at,"
                " grant_json, revoked_at) VALUES(?,?,?,?,?,?,?,?,?,NULL)",
                (grant["grant_id"], "issued", grant["issuer_did"], grant["subject_did"],
                 json.dumps(grant["scopes"]), grant.get("max_rpm"),
                 grant["issued_at"], grant["expires_at"],
                 json.dumps(grant, sort_keys=True)),
            )
            self._db.commit()
        return grant

    def revoke_grant(self, grant_id: str, *, now: int | None = None) -> bool:
        ts = _now(now)
        with self._db_lock:
            cur = self._db.execute(
                "UPDATE grants SET revoked_at=? WHERE grant_id=? AND revoked_at IS NULL",
                (ts, grant_id),
            )
            self._db.commit()
        return cur.rowcount > 0

    def verify_incoming_grant(
        self,
        grant: dict,
        *,
        expected_subject: str,
        required_scope: str | None = None,
        now: int | None = None,
    ) -> VerifiedGrant:
        verified = verify_federation_grant(
            grant,
            expected_issuer=self.did,
            expected_subject=expected_subject,
            required_scope=required_scope,
            now=now,
        )
        with self._db_lock:
            row = self._db.execute(
                "SELECT direction, revoked_at FROM grants WHERE grant_id=?",
                (verified["grant_id"],),
            ).fetchone()
        if row is None or row[0] != "issued" or row[1] is not None:
            raise GrantRevokedError(
                f"grant {verified['grant_id']} is revoked or was never issued here")
        return verified

    # -- acks ---------------------------------------------------------------

    def sign_ack(
        self,
        msg_id: str,
        sender_did: str,
        *,
        status: str = "accepted",
        reason: str = "",
        now: int | None = None,
    ) -> dict:
        ack = {
            "kind": FED_ACK_SCHEMA,
            "msg_id": str(msg_id),
            "sender_did": str(sender_did),
            "recipient_did": self.did,
            "status": str(status),
            "reason": str(reason or ""),
            "acked_at": _now(now),
        }
        preimage = (FED_ACK_DOMAIN + "\n").encode("utf-8") + canonical_json_bytes(ack)
        ack["sig"] = sign_ed25519(self._ed25519_sk, preimage, WireError)
        return ack

    @staticmethod
    def verify_ack(ack: dict, *, expected_recipient_did: str) -> dict:
        if not isinstance(ack, dict) or ack.get("kind") != FED_ACK_SCHEMA:
            raise WireError("ack: must be a fed-ack-ed25519/1 object")
        sig = ack.get("sig")
        if not isinstance(sig, str) or not sig:
            raise WireError("ack.sig: missing")
        unsigned = {k: v for k, v in ack.items() if k != "sig"}
        signer = unsigned.get("recipient_did")
        if not isinstance(signer, str) or not signer.startswith("did:key:z"):
            raise WireError("ack.recipient_did: must be a did:key:z DID")
        if signer != expected_recipient_did:
            raise WireError("ack.recipient_did: does not match the expected recipient")
        if unsigned.get("sender_did") and str(unsigned["sender_did"]).startswith("did:key:z") is False:
            raise WireError("ack.sender_did: invalid DID")
        preimage = (FED_ACK_DOMAIN + "\n").encode("utf-8") + canonical_json_bytes(unsigned)
        verify_ed25519_did(signer, preimage, sig, WireError, "ack.sig")
        return dict(unsigned)

    # -- inbound lane -------------------------------------------------------

    def _replay_seen(self, sender_did: str, msg_id: str, now: int) -> bool:
        with self._db_lock:
            self._db.execute("DELETE FROM replay_cache WHERE expires_at < ?", (now,))
            row = self._db.execute(
                "SELECT 1 FROM replay_cache WHERE sender_did=? AND msg_id=?",
                (sender_did, msg_id),
            ).fetchone()
            self._db.commit()
        return row is not None

    def _rate_limited(self, sender_did: str, grant_id: str, max_rpm: int, now: int) -> bool:
        window_start = now - 60
        with self._db_lock:
            count = self._db.execute(
                "SELECT COUNT(*) FROM rate_limits WHERE sender_did=? AND grant_id=? AND ts>=?",
                (sender_did, grant_id, window_start),
            ).fetchone()[0]
        return count >= max_rpm

    def receive_inbox(
        self,
        body: dict,
        headers: dict[str, str] | None = None,
        *,
        now: int | None = None,
        max_skew_s: int = 300,
    ) -> tuple[int, dict]:
        ts = _now(now)
        if not isinstance(body, dict):
            return 400, {"ok": False, "error": "invalid_request"}
        envelope = body.get("envelope")
        grant = body.get("grant")
        if not isinstance(envelope, dict) or not isinstance(grant, dict):
            return 400, {"ok": False, "error": "invalid_request"}
        sender_did = envelope.get("sender_did")
        msg_id = envelope.get("msg_id")
        if not isinstance(sender_did, str) or not isinstance(msg_id, str) or not msg_id:
            return 400, {"ok": False, "error": "invalid_request"}

        try:
            verified_grant = self.verify_incoming_grant(
                grant, expected_subject=sender_did, required_scope="a2a:send", now=ts)
        except GrantRevokedError:
            return 403, {"ok": False, "error": "grant_revoked"}
        except FederationScopeError:
            return 403, {"ok": False, "error": "grant_scope_denied"}
        except FederationError as exc:
            return 403, {"ok": False, "error": "grant_invalid", "detail": str(exc)}

        if self._replay_seen(sender_did, msg_id, ts):
            return 409, {"ok": False, "error": "replay_detected"}

        max_rpm = verified_grant.get("max_rpm")
        if isinstance(max_rpm, int) and max_rpm > 0:
            if self._rate_limited(sender_did, verified_grant["grant_id"], max_rpm, ts):
                return 429, {"ok": False, "error": "rate_limited"}

        try:
            payload = open_a2a_envelope(
                envelope,
                recipient_did=self.did,
                recipient_x25519_sk=self._x25519_sk,
                expected_sender_did=sender_did,
                max_skew_s=max_skew_s,
            )
        except FederationExpiryError as exc:
            return 400, {"ok": False, "error": "envelope_invalid", "detail": str(exc)}
        except FederationError as exc:
            return 403, {"ok": False, "error": "envelope_invalid", "detail": str(exc)}

        scopes = list(verified_grant.get("scopes") or [])
        persona_scopes = [s for s in scopes if str(s).startswith("persona:")]
        to_persona = str(payload.get("to_persona") or "")
        if persona_scopes and f"persona:{to_persona}" not in persona_scopes:
            return 403, {"ok": False, "error": "grant_scope_denied"}

        ack = self.sign_ack(msg_id, sender_did, now=ts)
        with self._db_lock:
            self._db.execute(
                "INSERT OR IGNORE INTO quarantine_inbox(msg_id, thread_id, sender_did,"
                " from_persona, to_persona, body, grant_id, meta_json, origin,"
                " quarantined, received_at, acked_at, approved_at)"
                " VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)",
                (msg_id, str(payload.get("thread_id") or ""), sender_did,
                 str(payload.get("from_persona") or ""), to_persona,
                 str(payload.get("body") or ""), verified_grant["grant_id"],
                 json.dumps(payload.get("meta") or {}, sort_keys=True),
                 "external_federation", 1, ts),
            )
            self._db.execute(
                "INSERT OR IGNORE INTO replay_cache(sender_did, msg_id, expires_at)"
                " VALUES(?,?,?)",
                (sender_did, msg_id, ts + 7 * 86400),
            )
            self._db.execute(
                "INSERT INTO rate_limits(sender_did, grant_id, ts) VALUES(?,?,?)",
                (sender_did, verified_grant["grant_id"], ts),
            )
            self._db.commit()
        return 200, {
            "ok": True,
            "msg_id": msg_id,
            "quarantined": True,
            "origin": "external_federation",
            "ack": ack,
        }

    def receive_ack(
        self,
        body: dict,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict]:
        if not isinstance(body, dict):
            return 400, {"ok": False, "error": "invalid_request"}
        ack = body.get("ack") if "ack" in body else body
        if not isinstance(ack, dict) or ack.get("kind") != FED_ACK_SCHEMA:
            return 400, {"ok": False, "error": "invalid_request"}
        msg_id = ack.get("msg_id")
        if not isinstance(msg_id, str) or not msg_id:
            return 400, {"ok": False, "error": "invalid_request"}
        with self._db_lock:
            row = self._db.execute(
                "SELECT recipient_did, status FROM outbound_queue WHERE msg_id=?",
                (msg_id,),
            ).fetchone()
        if row is None:
            return 404, {"ok": False, "error": "unknown_msg"}
        try:
            self.verify_ack(ack, expected_recipient_did=row[0])
        except WireError as exc:
            return 403, {"ok": False, "error": "ack_invalid", "detail": str(exc)}
        ts = int(time.time())
        with self._db_lock:
            self._db.execute(
                "UPDATE outbound_queue SET status='acked', acked_at=?, ack_json=?"
                " WHERE msg_id=?",
                (ts, json.dumps(ack, sort_keys=True), msg_id),
            )
            self._db.commit()
        return 200, {"ok": True, "msg_id": msg_id}

    # -- quarantine ---------------------------------------------------------

    def list_quarantine(self, *, unapproved_only: bool = False) -> list[dict]:
        sql = ("SELECT msg_id, thread_id, sender_did, from_persona, to_persona, body,"
               " grant_id, meta_json, origin, quarantined, received_at, acked_at,"
               " approved_at FROM quarantine_inbox")
        if unapproved_only:
            sql += " WHERE approved_at IS NULL"
        sql += " ORDER BY received_at"
        with self._db_lock:
            rows = self._db.execute(sql).fetchall()
        cols = ("msg_id", "thread_id", "sender_did", "from_persona", "to_persona",
                "body", "grant_id", "meta_json", "origin", "quarantined",
                "received_at", "acked_at", "approved_at")
        out = []
        for r in rows:
            row = dict(zip(cols, r))
            row["meta"] = json.loads(row.pop("meta_json") or "{}")
            row["quarantined"] = bool(row["quarantined"])
            out.append(row)
        return out

    def approve_quarantine(self, msg_id: str) -> bool:
        ts = int(time.time())
        with self._db_lock:
            cur = self._db.execute(
                "UPDATE quarantine_inbox SET approved_at=? WHERE msg_id=? AND approved_at IS NULL",
                (ts, msg_id),
            )
            self._db.commit()
        return cur.rowcount > 0

    # -- outbound lane --------------------------------------------------------

    @staticmethod
    def _default_direct_post(url: str, payload: dict, headers: dict) -> tuple[int, dict]:
        raw = json.dumps(payload).encode("utf-8")
        req = Request(url, data=raw, method="POST",
                      headers={"Content-Type": "application/json", **headers})
        try:
            with urlopen(req, timeout=15) as resp:
                data = resp.read()
                return int(resp.status), json.loads(data.decode("utf-8") or "{}")
        except Exception as exc:
            import urllib.error

            if isinstance(exc, urllib.error.HTTPError):
                try:
                    body = json.loads(exc.read().decode("utf-8") or "{}")
                except Exception:  # noqa: BLE001
                    body = {}
                return int(exc.code), body
            raise

    def _update_outbound(self, msg_id: str, *, status: str, last_error: str = "",
                         attempts_delta: int = 0, acked_at: int | None = None,
                         ack_json: str | None = None) -> None:
        with self._db_lock:
            self._db.execute(
                "UPDATE outbound_queue SET status=?, last_error=?,"
                " attempts=attempts+?, acked_at=COALESCE(?, acked_at),"
                " ack_json=COALESCE(?, ack_json) WHERE msg_id=?",
                (status, last_error, attempts_delta, acked_at, ack_json, msg_id),
            )
            self._db.commit()

    def outbound_row(self, msg_id: str) -> dict | None:
        with self._db_lock:
            row = self._db.execute(
                "SELECT msg_id, recipient_did, inbox_url, status, attempts, last_error,"
                " created_at, acked_at FROM outbound_queue WHERE msg_id=?", (msg_id,),
            ).fetchone()
        if row is None:
            return None
        cols = ("msg_id", "recipient_did", "inbox_url", "status", "attempts",
                "last_error", "created_at", "acked_at")
        return dict(zip(cols, row))

    def send_message(
        self,
        recipient_card: dict,
        *,
        from_persona: str,
        to_persona: str,
        body: str,
        grant: dict,
        thread_id: str | None = None,
        meta: dict | None = None,
        direct_post=None,
        board_put=None,
        now: int | None = None,
    ) -> dict:
        ts = _now(now)
        card = verify_agent_card(recipient_card, now=ts)
        msg_id = uuid.uuid4().hex
        payload = {
            "msg_id": msg_id,
            "thread_id": thread_id or msg_id,
            "from_persona": str(from_persona),
            "to_persona": str(to_persona),
            "body": str(body),
            "sent_at": ts,
            "grant_id": str(grant["grant_id"]),
        }
        if meta:
            payload["meta"] = dict(meta)
        envelope = seal_a2a_envelope(
            payload,
            sender_did=self.did,
            sender_ed25519_sk=self._ed25519_sk,
            recipient_did=card["did"],
            recipient_x25519_pub=card["x25519_pub"],
            sent_at=ts,
        )
        inbox_url = str(card["inbox_url"])
        post_body = {"envelope": envelope, "grant": grant}
        with self._db_lock:
            self._db.execute(
                "INSERT INTO outbound_queue(msg_id, recipient_did, inbox_url,"
                " envelope_json, grant_json, status, attempts, last_error, created_at)"
                " VALUES(?,?,?,?,?,'queued',0,'',?)",
                (msg_id, card["did"], inbox_url, json.dumps(envelope, sort_keys=True),
                 json.dumps(grant, sort_keys=True), ts),
            )
            self._db.commit()

        poster = direct_post or self._default_direct_post
        transport_error = ""
        status_code = 0
        resp_body: dict = {}
        try:
            status_code, resp_body = poster(inbox_url, post_body, {})
        except Exception as exc:  # noqa: BLE001 - transport lane reports, never raises
            transport_error = str(exc)

        if not transport_error and 200 <= int(status_code) < 300:
            ack = resp_body.get("ack") if isinstance(resp_body, dict) else None
            ack_ok = False
            if isinstance(ack, dict):
                try:
                    self.verify_ack(ack, expected_recipient_did=card["did"])
                    ack_ok = True
                except WireError as exc:
                    log.warning("federation ack verification failed for %s: %s", msg_id, exc)
            final = "acked" if ack_ok else "delivered_direct"
            self._update_outbound(
                msg_id, status=final, attempts_delta=1,
                acked_at=ts if ack_ok else None,
                ack_json=json.dumps(ack, sort_keys=True) if ack_ok else None,
            )
            return {"ok": True, "msg_id": msg_id, "status": final,
                    "http_status": int(status_code), "ack": ack if ack_ok else None}

        last_error = transport_error or f"http status {status_code}"
        if callable(board_put):
            try:
                board_put(
                    to_did=card["did"],
                    payload={"kind": "e2e-a2a/1", "envelope": envelope, "grant": grant},
                )
                self._update_outbound(msg_id, status="delivered_board",
                                      last_error=last_error, attempts_delta=1)
                return {"ok": True, "msg_id": msg_id, "status": "delivered_board",
                        "direct_error": last_error}
            except Exception as exc:  # noqa: BLE001
                last_error = f"{last_error}; board_put failed: {exc}"
        self._update_outbound(msg_id, status="queued_retry",
                              last_error=last_error, attempts_delta=1)
        return {"ok": False, "msg_id": msg_id, "status": "queued_retry",
                "error": last_error}

    def pull_from_board_messages(
        self,
        messages: list[dict],
        *,
        now: int | None = None,
    ) -> list[dict]:
        results = []
        for message in messages:
            payload = message.get("payload") if isinstance(message, dict) else None
            body = payload if isinstance(payload, dict) else message
            if not isinstance(body, dict) or not isinstance(body.get("envelope"), dict):
                results.append({"ok": False, "error": "not_a_federation_drop",
                                "msg_id": ""})
                continue
            msg_id = str(body["envelope"].get("msg_id") or "")
            status, resp = self.receive_inbox(body, None, now=now)
            results.append({"ok": bool(resp.get("ok")), "msg_id": msg_id,
                            "status": status, "response": resp})
        return results


# -- serve wiring -----------------------------------------------------------

_manager_lock = threading.Lock()
_manager: FederationManager | None = None


def federation_enabled() -> bool:
    if os.environ.get("KLANKER_FEDERATION_ENABLED", "").strip() in ("1", "true", "yes"):
        return True
    return bool(os.environ.get("KLANKER_PUBLIC_URL", "").strip())


def default_manager_from_env() -> FederationManager | None:
    """Build (or reuse) the process federation manager, or None when disabled."""
    global _manager
    if not federation_enabled():
        return None
    with _manager_lock:
        if _manager is not None:
            return _manager
        try:
            from agents_workspace import Host

            host_dir = Path(Host.from_env().dir)
        except Exception as exc:  # noqa: BLE001 - no host: federation stays off
            log.warning("federation disabled: no host dir: %s", exc)
            return None
        public_url = os.environ.get("KLANKER_PUBLIC_URL", "").strip().rstrip("/")
        inbox_url = f"{public_url}/v1/federation/inbox" if public_url else ""
        personas = [
            p.strip() for p in os.environ.get("KLANKER_FEDERATION_PERSONAS", "").split(",")
            if p.strip()
        ]
        try:
            _manager = FederationManager(
                host_dir, inbox_url=inbox_url, public_personas=personas)
        except Exception as exc:  # noqa: BLE001 - federation must never kill serve
            log.error("federation manager unavailable: %s", exc)
            return None
        return _manager


def install_federation_hooks() -> bool:
    """Wire the relay federation hooks. True when federation is live."""
    manager = default_manager_from_env()
    if manager is None:
        return False
    try:
        from agents_relay import http_adapter as ha
    except ImportError:
        log.warning("federation hooks unavailable: agents-relay not importable")
        return False
    if not all(hasattr(ha, name) for name in (
            "federation_card_fn", "federation_inbox_fn", "federation_ack_fn")):
        log.warning("federation hooks unavailable: agents-relay lacks federation routes")
        return False

    def card_fn() -> dict | None:
        if not manager.inbox_url:
            return None
        try:
            return manager.agent_card()
        except Exception as exc:  # noqa: BLE001 - discovery degrades to unconfigured
            log.error("federation agent card minting failed: %s", exc)
            return None

    ha.federation_card_fn = card_fn
    ha.federation_inbox_fn = lambda body, headers: manager.receive_inbox(body, headers)
    ha.federation_ack_fn = lambda body, headers: manager.receive_ack(body, headers)
    install_federation_hooks._wired = (card_fn, ha.federation_inbox_fn, ha.federation_ack_fn)  # type: ignore[attr-defined]
    log.info("federation hooks installed (did=%s)", manager.did)
    return True


def uninstall_federation_hooks() -> None:
    global _manager
    try:
        from agents_relay import http_adapter as ha

        wired = getattr(install_federation_hooks, "_wired", None)
        if wired:
            if getattr(ha, "federation_card_fn", None) is wired[0]:
                ha.federation_card_fn = None
            if getattr(ha, "federation_inbox_fn", None) is wired[1]:
                ha.federation_inbox_fn = None
            if getattr(ha, "federation_ack_fn", None) is wired[2]:
                ha.federation_ack_fn = None
            install_federation_hooks._wired = None  # type: ignore[attr-defined]
    except Exception:  # noqa: BLE001 - cleanup must never re-raise
        pass
    with _manager_lock:
        if _manager is not None:
            try:
                _manager.close()
            except Exception:  # noqa: BLE001
                pass
            _manager = None

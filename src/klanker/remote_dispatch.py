"""session:host remote turn dispatch + run-lock leases (klanker#148).

Wired by ``klanker serve`` into ``agents_relay.http_adapter``:

- ``remote_turn_dispatch``/``remote_query_dispatch``: a turn whose
  session:host binding (or ws default_host) names a different device is
  forwarded — on the hub straight over ``channel.hub().rpc_call`` (no
  hubs.json needed; hubs.json is empty on the hub!), on a spoke via
  ``<hub>/v1/remote/dev-<host><path>`` under this device's credential.
  ``X-Klanker-Hop`` counts hops; >=2 is a ``508`` — a bounced request can
  never loop spoke -> hub -> spoke.
- Fail-loud: a session bound to an unreachable host NEVER falls back to
  silent local execution — ``503 host_offline`` (or ``409 wip_unpushed``
  when the unreachable host holds unpushed work). Takeover happens only
  through the explicit ``switch_host`` / ``failover`` flow.
- ``turn_lease_guard``/``turn_lease_release``/``run_done_release``: one
  live run per (ws, session) — acquire on the executor before the turn,
  renew every ``lease_sec // 3``, release in finally/at run end. On the
  hub the in-process LeaseBook answers; a spoke POSTs
  ``/v1/hub/lease``; a spoke with a dead hub falls back to a local
  lockfile in ``<ws>/run/`` — never to running twice.
"""
from __future__ import annotations

import json
import logging
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from . import http_pool
from .outbound import outbound_headers


def _urlopen_unary(req: urllib.request.Request, timeout: float):
    """Non-streaming dispatch transport seam (pooled, urllib-patch aware)."""
    return http_pool.urlopen_unary(req, timeout)

log = logging.getLogger(__name__)

_MAX_HOPS = 2
_HELD: dict[tuple[str, str], dict] = {}
_HELD_LOCK = threading.Lock()


# ---------------------------------------------------------------------------
# Signed dispatch envelopes (klanker#247)
#
# Every device-to-device forwarded turn/query/lease request carries a
# dispatch-ed25519/1 envelope in the X-Klanker-Dispatch-Auth header, signed
# with the calling device's host-only key. Receiving devices verify
# fail-closed: shape, signature, expiry, payload digest binding, caller
# trust, and a bounded anti-replay nonce cache. Legacy unsigned forwards
# pass with a loud warning during grace; KLANKER_REQUIRE_SIGNED_DISPATCH=1
# refuses them. Invalid/tampered/replayed signatures are ALWAYS a loud 403
# dispatch_auth_failed, grace or not.
# ---------------------------------------------------------------------------

DISPATCH_AUTH_HEADER = "X-Klanker-Dispatch-Auth"

_LEASE_ACTION_MAP = {
    "acquire": "lease_acquire",
    "renew": "lease_renew",
    "release": "lease_release",
}


class DispatchNonceCache:
    """Bounded TTL anti-replay nonce set for verified dispatch envelopes.

    OrderedDict-backed LRU with capacity ~4096 and a 10-minute TTL —
    sized so a legitimate fleet never evicts a live nonce inside its
    envelope validity window (default ttl 120s). Mutable-set interface
    (``in`` + ``add``) matching what ``agents_wire.grants.verify_dispatch``
    expects: the nonce inserts only after every check passes, so a
    re-verified envelope after a transient downstream failure is still a
    replay refusal.
    """

    def __init__(self, capacity: int = 4096, ttl_sec: float = 600.0) -> None:
        from collections import OrderedDict

        self._rows: OrderedDict[str, float] = OrderedDict()
        self._capacity = max(16, int(capacity))
        self._ttl = max(0.01, float(ttl_sec))
        self._lock = threading.Lock()

    def _prune_locked(self) -> None:
        now = time.time()
        while self._rows:
            nonce, ts = next(iter(self._rows.items()))
            if now - ts <= self._ttl:
                break
            self._rows.popitem(last=False)
        while len(self._rows) > self._capacity:
            self._rows.popitem(last=False)

    def __contains__(self, nonce: object) -> bool:
        with self._lock:
            self._prune_locked()
            return str(nonce) in self._rows

    def add(self, nonce: str) -> None:
        with self._lock:
            self._prune_locked()
            self._rows[str(nonce)] = time.time()
            self._rows.move_to_end(str(nonce))

    def clear(self) -> None:
        with self._lock:
            self._rows.clear()


_NONCES = DispatchNonceCache()


def dispatch_nonce_cache() -> DispatchNonceCache:
    """Process-wide anti-replay cache (test isolation: ``.clear()``)."""
    return _NONCES


def require_signed_dispatch() -> bool:
    """Operator opt-in strict mode: unsigned dispatch refuses everywhere."""
    return os.environ.get("KLANKER_REQUIRE_SIGNED_DISPATCH", "").strip() \
        in ("1", "true", "yes")


def trusted_dispatch_callers(extra=None) -> set[str]:
    """Fleet device DIDs accepted as dispatch callers.

    Local paired-device registry pubkeys plus this host's own device DID —
    the same trust base the op-log fleet directory replicates (klanker#339).
    """
    out: set[str] = set()
    try:
        from agents_relay.devices import all_device_pubkeys

        out |= {str(did) for did in (all_device_pubkeys() or {})
                if str(did).startswith("did:key:z")}
    except Exception:  # noqa: BLE001 - registry absent in bare tests
        pass
    try:
        from .oplog_auth import device_secret_bytes

        _secret, did = device_secret_bytes()
        if did:
            out.add(did)
    except Exception:  # noqa: BLE001
        pass
    for did in (extra or ()):
        if str(did).startswith("did:key:z"):
            out.add(str(did))
    return out


def sign_dispatch_envelope(action: str, ws_id: str, session_id: str,
                           target_device_id: str, payload: dict) -> dict | None:
    """Sign one outgoing dispatch with the local device key.

    Returns None on keyless hosts (legacy unsigned grace); a genuine
    signing failure raises loud — a keyed host never degrades silently.
    """
    from agents_wire.grants import sign_dispatch

    from .oplog_auth import device_secret_bytes

    secret, _did = device_secret_bytes()
    if not secret:
        return None
    caller = sorted(_own_device_ids()) or ["local"]
    return sign_dispatch(
        secret, action=action, ws_id=str(ws_id or ""),
        session_id=str(session_id or ""),
        caller_device_id=caller[0],
        target_device_id=str(target_device_id or ""),
        payload=payload if isinstance(payload, dict) else {})


def verify_dispatch_envelope(envelope, payload: dict, *,
                             expected_target_device_id: str = "",
                             ws_id: str = "", action: str = "",
                             trusted_callers=None,
                             nonces=None) -> dict:
    """Fail-closed verification of one incoming dispatch envelope.

    Raises ``agents_wire.errors.DispatchError`` on any failure. Defaults
    to the process-wide anti-replay cache and the fleet caller trust base.
    """
    from agents_wire.grants import verify_dispatch

    if isinstance(envelope, str):
        envelope = json.loads(envelope)
    callers = trusted_callers
    if callers is None:
        callers = trusted_dispatch_callers()
        own = ""
        try:
            from .oplog_auth import device_secret_bytes

            _s, own = device_secret_bytes()
        except Exception:  # noqa: BLE001
            own = ""
        if not (set(callers) - {own}):
            # Trust bootstrap: a freshly paired device knows no fleet DID
            # beyond its own — nothing local to pin against, so the caller
            # is TOFU (loud) while signature, expiry, payload binding and
            # replay still verify fail-closed. Once any fleet DID is known
            # the pin enforcedly applies.
            log.warning("dispatch caller accepted TOFU — no fleet device "
                        "DIDs known locally to pin against")
            callers = None
    return verify_dispatch(
        envelope, payload if isinstance(payload, dict) else {},
        expected_target_device_id=expected_target_device_id or None,
        expected_ws_id=ws_id or None,
        expected_action=action or None,
        trusted_callers=callers,
        seen_nonces=nonces if nonces is not None else _NONCES)


def _attach_dispatch_auth(headers: dict, action: str, ws_id: str,
                          session_id: str, target_device_id: str,
                          payload: dict | None) -> None:
    """Sign + attach the dispatch auth header when this host is keyed."""
    try:
        env = sign_dispatch_envelope(
            action, ws_id, session_id, target_device_id,
            payload if isinstance(payload, dict) else {})
    except Exception:  # noqa: BLE001 - signing failure must be loud
        log.error("dispatch signing failed for %s ws=%s — sending "
                  "unsigned is NOT a fallback", action, ws_id, exc_info=True)
        raise
    if env is not None:
        headers[DISPATCH_AUTH_HEADER] = json.dumps(
            env, separators=(",", ":"))


def dispatch_query_payload(query) -> dict:
    """Canonical flat scalar payload for a forwarded GET query string.

    Signer and verifier MUST digest the exact same mapping — empty values
    drop exactly like ``urllib.parse.urlencode({k: v ... if v})`` does
    when the forward path rebuilds the query string.
    """
    return {str(k): str(v) for k, v in (query or {}).items() if v}


def _received_payload(handler, body: dict) -> dict:
    """What the sender signed.

    The relay writes the authenticated user into ``body`` before this gate
    runs, so the digest only matches the bytes as they came in.
    """
    raw = getattr(handler, "received_body", None)
    if isinstance(raw, bytes) and raw:
        try:
            received = json.loads(raw)
        except ValueError:
            return body
        if isinstance(received, dict):
            return received
    return body


def verify_incoming_dispatch(headers, body: dict | None, *,
                             action: str, ws_id: str, session_id: str,
                             nonces=None) -> tuple[bool, str]:
    """Gate one forwarded (hop >= 1) dispatch request.

    Returns ``(ok, error)``. Missing signatures warn loudly and pass in
    the legacy grace window; they refuse when
    KLANKER_REQUIRE_SIGNED_DISPATCH=1. Invalid/tampered/replayed/untrusted
    signatures ALWAYS fail closed.
    """
    raw = ""
    try:
        raw = str(headers.get(DISPATCH_AUTH_HEADER) or "") if headers else ""
    except Exception:  # noqa: BLE001 - exotic header mapping
        raw = ""
    payload = body if isinstance(body, dict) else {}
    if not raw:
        if require_signed_dispatch():
            log.warning("dispatch_auth_failed: missing signature on %s "
                        "ws=%s session=%s (KLANKER_REQUIRE_SIGNED_DISPATCH=1)",
                        action, ws_id, session_id)
            return False, "missing_dispatch_signature"
        log.warning("DEPRECATION: unsigned %s dispatch for ws=%s session=%s "
                    "accepted in grace — pair signing keys; strict mode "
                    "refuses via KLANKER_REQUIRE_SIGNED_DISPATCH=1",
                    action, ws_id, session_id)
        return True, ""
    target = sorted(_own_device_ids()) or [""]
    try:
        verify_dispatch_envelope(
            raw, payload, expected_target_device_id="",
            ws_id=ws_id, action=action, nonces=nonces)
    except Exception as exc:  # noqa: BLE001 - DispatchError or corrupt JSON
        log.warning("dispatch_auth_failed: %s ws=%s session=%s: %s",
                    action, ws_id, session_id, exc)
        return False, str(exc)
    return True, ""


def _hub_rows() -> dict:
    from agents_workspace import Host

    p = Host.from_env().clients / "hubs.json"
    try:
        return dict(
            (json.loads(p.read_text(encoding="utf-8")) or {}).get("hubs")
            or {})
    except (OSError, json.JSONDecodeError):
        return {}


def _own_device_ids() -> set[str]:
    ids = {str(r.get("device_id") or "") for r in _hub_rows().values()
           if r.get("device_id")}
    try:
        from agents_workspace import Host

        ids.add(str(Host.from_env().host_id()))
    except Exception:  # noqa: BLE001
        pass
    ids.discard("")
    return ids


def _ws_obj(ws_id: str):
    from agents_workspace import Host

    host = Host.from_env()
    try:
        return host.workspace(ws_id) if ws_id else host.select_workspace()
    except Exception:  # noqa: BLE001
        return None


def _session_state(session_id: str, ws_id: str) -> dict:
    from agents_store.db import connect

    from .session import session_view

    ws = _ws_obj(ws_id)
    if ws is None:
        return {"host": "", "branch": "", "repo": "",
                "wip_unpushed": False}
    conn = None
    try:
        conn = connect(ws.dir / "store.db", check_same_thread=False)
        return session_view(conn, session_id)
    except Exception:  # noqa: BLE001
        return {"host": "", "branch": "", "repo": "",
                "wip_unpushed": False}
    finally:
        if conn is not None:
            conn.close()


def _execution_policy(ws_id: str) -> dict:
    ws = _ws_obj(ws_id)
    pol = dict(getattr(ws, "execution", None) or {}) if ws else {}
    pol.setdefault("failover", "none")
    return pol


def _fleet_route(host_id: str) -> str:
    """Routable id of one of the owner's machines, "" when it is not one.

    A machine is named by its ``host_id`` in projected messages and by a
    channel ``device_id`` in bindings, and a re-pairing replaces the latter.
    The connected credential wins, then an active one.
    """
    host_id = str(host_id or "").strip()
    if not host_id or host_id in _own_device_ids():
        return host_id
    try:
        from agents_workspace import Host

        from .ownership import (list_user_machines, owner_uid,
                                read_user_devices)

        host = Host.from_env()
        uid = owner_uid(host, create=False)
        if not uid:
            return ""
        row = next((r for r in list_user_machines(host, uid)
                    if host_id == str(r.get("host_id") or "")
                    or host_id in (r.get("credential_ids") or ())), None)
        if row is None or str(row.get("status") or "active") == "revoked":
            return ""
        if row.get("is_self"):
            return _lease_holder()
        ids = [str(i) for i in row.get("credential_ids") or () if i]
        if not ids:
            return str(row.get("host_id") or "")
        connected = _connected_channel_devices() or set()
        active = {str(d.get("device_id") or "")
                  for d in read_user_devices(host, uid)
                  if str(d.get("status") or "") == "active"}
        return next((i for i in ids if i in connected),
                    next((i for i in ids if i in active),
                         str(row.get("device_id") or ids[-1])))
    except Exception:  # noqa: BLE001 - unreadable is not "unknown"
        # The id itself is not reachable, so the prompt is refused with
        # host_offline instead of running here unnoticed.
        log.warning("fleet route lookup failed for %s", host_id, exc_info=True)
        return host_id


def chat_owner_enforced() -> bool:
    """``KLANKER_CHAT_OWNER=0`` turns derived owners and claims off."""
    return os.environ.get("KLANKER_CHAT_OWNER", "").strip().lower() \
        not in ("0", "off", "false")


def _owner_applies(ws) -> bool:
    """Chat owners cover the owner's own workspaces only.

    In a workspace shared with other people the actor's device decides
    (``_actor_locality_dispatch``), and an owner row would override it.
    """
    try:
        return ws is not None and chat_owner_enforced() \
            and not ws.is_shared()
    except Exception:  # noqa: BLE001 - unknown shape keeps the old routing
        return False


def _last_message_host(session_id: str, ws_id: str) -> str:
    """Host that projected the newest live message of a session.

    A store that cannot be read raises: a guess here would run the prompt on
    the wrong computer and record that one as the owner.
    """
    from agents_store.db import connect

    from .msgsync import session_messages

    ws = _ws_obj(ws_id)
    if ws is None or not (ws.dir / "store.db").is_file():
        return ""
    conn = None
    try:
        conn = connect(ws.dir / "store.db", check_same_thread=False)
        rows = session_messages(conn, session_id)
        return str(rows[-1].get("host") or "") if rows else ""
    finally:
        if conn is not None:
            conn.close()


def _resolve_target(session_id: str, ws_id: str, *,
                    derived: bool = True) -> str:
    """session:host > host of the last message > ws.default_host > "" (local).

    The second step gives chats from before owners were recorded the machine
    that holds their history. It only ever names the owner's own machines.
    """
    state = _session_state(session_id, ws_id)
    bound = str(state.get("host") or "").strip()
    if bound:
        return _fleet_route(bound) or bound
    ws = _ws_obj(ws_id)
    if derived and _owner_applies(ws):
        owner = _fleet_route(_last_message_host(session_id, ws_id))
        if owner:
            return owner
    default = str(getattr(ws, "default_host", "") or "").strip() \
        if ws else ""
    if default and default not in _own_device_ids():
        return default
    return ""


def _claim_session(ws, session: str) -> None:
    """Record this host as the owner of a chat nobody owns yet.

    Runs under the turn lease, so two devices cannot claim at once.
    """
    if not _owner_applies(ws):
        return
    from agents_store.db import connect

    from .session import bind_session, session_view

    conn = None
    try:
        conn = connect(ws.dir / "store.db", check_same_thread=False)
        if not str(session_view(conn, session).get("host") or "").strip():
            holder = _lease_holder()
            if holder != "__local__":
                bind_session(conn, session, holder)
    except Exception as exc:  # noqa: BLE001 - next turn claims again
        log.warning("session %s: owner claim failed: %s", session, exc)
    finally:
        if conn is not None:
            conn.close()


def _hub_lease_snapshot() -> list[dict]:
    """Visible hub lease rows; empty when no hub lease service answers."""
    if _is_hub():
        try:
            from agents_relay.leases import hub_leases

            return list(hub_leases().snapshot() or [])
        except Exception:  # noqa: BLE001 - fall through to HTTP/local state
            pass
    rows_out: list[dict] = []
    for hub_id, row in _hub_rows().items():
        try:
            from agents_relay.channel_client import hub_token

            token = hub_token(hub_id)
            if not token:
                continue
            req = urllib.request.Request(
                str(row.get("hub_url") or "").rstrip("/") + "/v1/hub/leases",
                headers={
                    "Authorization": f"Bearer {token}",
                    "X-Device-Id": str(row.get("device_id") or ""),
                    **outbound_headers(),
                },
                method="GET")
            data = json.loads(_urlopen_unary(req, 5).read() or b"{}")
            rows = data.get("leases") if isinstance(data, dict) else None
            if isinstance(rows, list):
                rows_out.extend(r for r in rows if isinstance(r, dict))
        except Exception:  # noqa: BLE001 - next hub / no lease knowledge
            continue
    return rows_out


def _active_lease(ws_id: str, session_id: str) -> dict:
    """Live lease row for ``(ws, session)`` across hub/local fallbacks.

    uid-scoped execution leases are workspace-wide mutexes. Discovery must use
    the same applicability rule as acquisition instead of comparing the lease
    key with the requested random session id byte-for-byte.
    """
    ws_id = str(ws_id or "")
    session_id = str(session_id or "")

    def held_view(rec: dict) -> dict:
        ttl = float(rec.get("ttl") or _lease_ttl(ws_id))
        age = time.time() - float(rec.get("touched") or 0)
        if age >= ttl:
            return {}
        lease_session = str(rec.get("lease_session") or session_id)
        return {"ws": ws_id, "session": lease_session,
                "holder": str(rec.get("holder") or ""),
                "run_id": str(rec.get("run_id") or ""),
                "expires_in": round(ttl - age, 3)}

    with _HELD_LOCK:
        held_rows = [dict(_HELD.get((ws_id, session_id)) or {})]
        held_rows.extend(dict(rec) for (held_ws, _sid), rec in _HELD.items()
                         if held_ws == ws_id)
    for held in held_rows:
        if held and _lease_applies_to_session(
                str(held.get("lease_session") or session_id), session_id):
            out = held_view(held)
            if out:
                return out
    for row in _hub_lease_snapshot():
        if str(row.get("ws") or "") == ws_id and _lease_applies_to_session(
                str(row.get("session") or ""), session_id):
            return dict(row)
    ws = _ws_obj(ws_id)
    if ws is not None:
        candidates = [_lockfile(Path(ws.dir), session_id)]
        try:
            candidates.extend(sorted((Path(ws.dir) / "run").glob("session-*.lock")))
        except OSError:
            pass
        seen: set[Path] = set()
        for lockfile in candidates:
            if lockfile in seen:
                continue
            seen.add(lockfile)
            try:
                meta = json.loads(lockfile.read_text(encoding="utf-8"))
                stem = lockfile.stem[len("session-"):] if lockfile.stem.startswith("session-") else ""
                inferred = stem
                if stem.startswith("uidlease_"):
                    inferred = "uidlease:" + stem[len("uidlease_"):]
                lease_session = str(meta.get("lease_session") or meta.get("session") or inferred or session_id)
                if not _lease_applies_to_session(lease_session, session_id):
                    continue
                ttl = float(meta.get("ttl") or _lease_ttl(ws_id))
                age = time.time() - float(meta.get("ts") or 0)
                if age < ttl:
                    return {"ws": ws_id, "session": lease_session,
                            "holder": str(meta.get("holder") or ""),
                            "run_id": str(meta.get("run_id") or ""),
                            "expires_in": round(ttl - age, 3)}
            except (OSError, json.JSONDecodeError, TypeError, ValueError):
                pass
    return {}


def _resolve_query_target(session_id: str, ws_id: str) -> str:
    """active lease holder > session:host > ws.default_host > local."""
    lease = _active_lease(ws_id, session_id)
    holder = str(lease.get("holder") or "").strip()
    if holder:
        return "" if holder in _own_device_ids() else holder
    return _resolve_target(session_id, ws_id, derived=False)


def _query_route_ids(path: str, query: dict) -> tuple[str, str, str]:
    """``(session, workspace, route_kind)`` for supported remote read paths."""
    session = str((query or {}).get("session") or "").strip()
    ws_id = str((query or {}).get("workspace") or "").strip()
    kind = ""
    if path in ("/v1/runs/stream", "/v1/runs/active"):
        kind = path.rsplit("/", 1)[-1]
    parts = [urllib.parse.unquote(part) for part in str(path or "").split("/")]
    if (len(parts) in (8, 9) and parts[1] == "v1"
            and parts[2] == "workspaces" and parts[4] == "personas"
            and parts[6] == "sessions"):
        ws_id = ws_id or parts[3]
        session = session or parts[7]
        kind = "session_export" if len(parts) == 9 and parts[8] == "export" else "session"
    elif (len(parts) == 7 and parts[1] == "v1"
            and parts[2] == "workspaces" and parts[4] == "sessions"
            and parts[6] == "export"):
        ws_id = ws_id or parts[3]
        session = session or parts[5]
        kind = "session_export"
    return session, ws_id, kind


def _local_session_read_hit(ws, session_id: str, persona: str = "") -> bool:
    """True when local files/store projection can answer this session read."""
    if ws is None or not session_id:
        return False
    try:
        from agents_relay.workspaces import get_session

        if get_session(ws, persona, session_id) is not None:
            return True
    except Exception:  # noqa: BLE001 - bare tests/no traces fall through to store probe
        pass
    try:
        from agents_store.db import connect

        conn = connect(Path(ws.dir) / "store.db", check_same_thread=False)
        try:
            row = conn.execute(
                "SELECT 1 FROM v_current WHERE e = ? AND a IN"
                " ('session:title', 'session:last_active', 'msg:deleted') LIMIT 1",
                (f"session:{session_id}",)).fetchone()
            if row is not None:
                return True
            row = conn.execute(
                "SELECT 1 FROM v_current WHERE e LIKE ? LIMIT 1",
                (f"msg:{session_id}:%",)).fetchone()
            return row is not None
        finally:
            conn.close()
    except Exception:  # noqa: BLE001 - unreadable/absent store is a miss
        return False


# -- public resolution seams (abi/v1 kernel routing) -------------------------
#
# The kernel's multi-host router consults the same binding/reachability truth
# as the legacy wire dispatch below; these are the supported public accessors
# for that truth.  Underscored internals stay private.


def own_device_ids() -> set[str]:
    """Device identities that mean 'this host' across paired-hub rows."""
    return _own_device_ids()


def resolve_session_host(session_id: str, ws_id: str) -> str:
    """Owner of a session ("" when nobody owns it yet or it runs here)."""
    return _resolve_target(session_id, ws_id)


def session_host_state(session_id: str, ws_id: str) -> dict:
    """Slow binding state for a session, including ``wip_unpushed``."""
    return _session_state(session_id, ws_id)


def _hop(handler) -> int:
    try:
        return max(0, int(handler.headers.get("X-Klanker-Hop") or 0))
    except (TypeError, ValueError):
        return 0


def _fail(handler, status: int, **payload) -> bool:
    handler._write_json({"ok": False, **payload}, status)
    return True


def _caller_role(handler) -> str:
    """Role of the original caller behind this request ('' for admin /
    cookie / unknown callers). Forwarded on every remote dispatch hop so
    the target spoke enforces its own guest-execution ACLs — a ws_member
    turn must never launder into host-role execution by crossing a hub
    (klanker w20b / agents-relay#46). Transitive narrowing-only: an
    inbound ``X-Caller-Role: ws_member`` header narrows a host-role hop
    back to ``ws_member`` and can never widen a ``ws_member`` caller."""
    try:
        ctx = handler._auth_ctx()  # type: ignore[attr-defined]
    except Exception:  # noqa: BLE001 - no auth surface on the fake/bare handler
        ctx = {}
    role = str((ctx or {}).get("role") or "")
    if role != "ws_member":
        hdrs = getattr(handler, "headers", None)
        hdr_role = str((hdrs.get("X-Caller-Role") if hdrs else "") or "").strip()
        if hdr_role == "ws_member":
            role = "ws_member"
    return role


def _actor_from_body(body: dict | None) -> dict:
    row = (body or {}).get("actor") if isinstance(body, dict) else None
    return dict(row) if isinstance(row, dict) else {}


def _caller_actor(handler, body: dict | None = None) -> dict:
    """Actor tuple of the original caller, fail-closed like member profiles.

    Direct requests resolve only their authenticated edge context.  After a
    dispatch hop, ``X-Caller-Actor`` (and the actor tuple embedded in the
    already-admitted body for channel RPC) is trusted in the same v1 threat
    model as ``X-Caller-Role``.  There is no owner fallback.
    """
    ws_id = str((body or {}).get("workspace") or "").strip()
    ws = _ws_obj(ws_id)
    if ws is None:
        return {}
    try:
        from .actorplane import resolve_request_actor

        return resolve_request_actor(
            ws, handler, fallback_actor=_actor_from_body(body))
    except Exception:  # noqa: BLE001 - resolution failure is no actor
        return {}


def _body_with_actor(body: dict | None, actor: dict) -> dict | None:
    """Return a copy whose actor tuple carries only authoritative plane keys."""
    if body is None:
        return None
    from .actorplane import merge_actor_tuple

    out = dict(body)
    out["actor"] = merge_actor_tuple(out.get("actor"), actor)
    return out


def _ordered_hub_rows(rows: dict, bound: str) -> list[tuple[str, dict]]:
    return sorted((rows or {}).items(), key=lambda item: item[0] != bound)


# -- dispatch --------------------------------------------------------------

def _connected_channel_devices() -> set[str] | None:
    try:
        from agents_relay.channel import hub as _channel_hub

        return set(_channel_hub().connected_devices())
    except Exception:  # noqa: BLE001 - spokes have no local hub table
        return None


def _emit_actor_offline(ws_id: str, session: str, actor: dict, device: str) -> None:
    uid = str(actor.get("uid") or "")
    payload = {
        "actor_uid": uid,
        "actor_member": str(actor.get("member_id") or ""),
        "bound_host": device,
        "session": session,
        "reason": "actor_offline",
    }
    try:
        from .wssync import _emit_local_event

        _emit_local_event("actor.offline", payload, workspace=ws_id)
    except Exception:  # noqa: BLE001
        pass
    try:
        from .notifsync import emit_klanker_notification

        emit_klanker_notification(
            type="failure",
            severity="error",
            title="Actor device offline",
            body=f"Turn for user plane {uid} was refused because its actor device is offline.",
            workspace=ws_id,
            session=session,
            source="remote_dispatch",
            ref_id=uid,
            dedupe_key=f"actor-offline:{ws_id}:{session}:{uid}",
        )
    except Exception:  # noqa: BLE001 - notification plane is best-effort
        pass


def _proxy_to_bound(handler, path: str, body: dict, bound: str, hop: int) -> bool:
    """Try the existing channel/spoke proxy paths for one explicit target."""
    try:
        from agents_relay.channel import hub as _channel_hub

        ch = _channel_hub()
        if ch.is_connected(bound):
            _proxy_channel(handler, ch, bound, path, body, hop)
            return True
    except Exception as exc:  # noqa: BLE001 - hub table absent on spoke
        log.debug("channel hub unavailable: %s", exc)
    rows = _hub_rows()
    missing_remote: list[dict] = []
    for hub_id, row in _ordered_hub_rows(rows, bound):
        try:
            if _proxy_spoke(handler, row, hub_id, bound, path, body, hop,
                            missing_remote=missing_remote):
                return True
        except Exception as exc:  # noqa: BLE001
            log.info("remote dispatch via %s failed: %s", hub_id, exc)
    return bool(missing_remote and _write_missing_remote(handler, missing_remote))


def _actor_locality_dispatch(handler, path: str, body: dict, ws, session: str, hop: int) -> bool | None:
    """Hard execution-locality gate for actor-bound shared-workspace turns.

    True means proxied/refused, False means execution-local on this host, and
    None means the actor-locality rule does not apply to this request.
    """
    if ws is None:
        return None
    try:
        shared = bool(ws.is_shared())
    except Exception:  # noqa: BLE001 - privacy-sensitive shape fails closed
        shared = True
    if not shared:
        return None
    actor = _caller_actor(handler, body)
    try:
        from .actorplane import actor_uid, resolve_actor_device

        uid = actor_uid(actor)
    except Exception:  # noqa: BLE001
        uid = ""
    if not uid:
        return None
    state = _session_state(session, str(getattr(ws, "id", "") or ""))
    explicit_host = str(state.get("host") or "").strip()
    if explicit_host and explicit_host not in _own_device_ids():
        return None  # explicit remote session binding keeps existing routing
    try:
        local_plane = bool(ws.host.user_exists(uid))
    except Exception:  # noqa: BLE001 - unproven plane is absent
        local_plane = False
    if local_plane:
        return False  # execution-local actor plane: this host is the locality
    connected = _connected_channel_devices()
    try:
        actor_device = resolve_actor_device(ws, actor, connected=connected or ())
    except Exception:  # noqa: BLE001
        actor_device = ""
    own = _own_device_ids()
    if actor_device and actor_device not in own:
        # On the hub, connected membership is exact reachability. On a spoke
        # there is no local hub table, so the hub proxy path is the probe.
        reachable_unknown = connected is None
        if reachable_unknown or actor_device in connected:
            if _proxy_to_bound(handler, path, body, actor_device, hop):
                return True
    log.warning(
        "actor %s plane is not local and actor device %s is unreachable; refusing planeless fallback",
        uid, actor_device or "-")
    ws_id = str(getattr(ws, "id", "") or "")
    _emit_actor_offline(ws_id, session, actor, actor_device)
    return _fail(handler, 503, error="actor_offline", actor_uid=uid,
                 actor_member=str(actor.get("member_id") or ""),
                 bound_host=actor_device)


def remote_turn_dispatch(handler, path: str, body: dict) -> bool:
    """True when the request was answered here (proxied or refused).

    ``False`` only ever means "execute on this host" — a bound session
    with a reachable route is proxied; an unreachable one is refused
    loudly. There is no silent local fallback (klanker#148).
    """
    hop = _hop(handler)
    if hop >= _MAX_HOPS:
        return _fail(handler, 508,
                     error="dispatch_loop", hops=hop)
    session = str(body.get("session") or "").strip()
    if not session:
        return False
    ws_id = str(body.get("workspace") or "").strip()
    if hop >= 1:
        # klanker#247: a hop>=1 request IS a device-to-device dispatch —
        # verify the signed envelope fail-closed before any forwarding or
        # execution decision. Missing signatures pass only in grace.
        ok, err = verify_incoming_dispatch(
            handler.headers, _received_payload(handler, body), action="turn",
            ws_id=ws_id, session_id=session)
        if not ok:
            return _fail(handler, 403, error="dispatch_auth_failed",
                         detail=err)
    ws = _ws_obj(ws_id)
    locality = _actor_locality_dispatch(handler, path, body, ws, session, hop + 1)
    if locality is True:
        return True
    if locality is False:
        return False  # proven execution-local actor plane beats default_host
    bound = _resolve_target(session, ws_id)
    if not bound or bound in _own_device_ids():
        return False  # unbound or bound here: execute locally
    state = _session_state(session, ws_id)
    failover = str(_execution_policy(ws_id).get("failover") or "none")
    hop += 1
    # Hub side: hubs.json is empty — route straight over ChannelHub.
    try:
        from agents_relay.channel import hub as _channel_hub

        ch = _channel_hub()
        if ch.is_connected(bound):
            _proxy_channel(handler, ch, bound, path, body, hop)
            return True
    except Exception as exc:  # noqa: BLE001 - hub table absent on spoke
        log.debug("channel hub unavailable: %s", exc)
    rows = _hub_rows()
    missing_remote: list[dict] = []
    for hub_id, row in _ordered_hub_rows(rows, bound):
        try:
            if _proxy_spoke(handler, row, hub_id, bound, path, body, hop,
                            missing_remote=missing_remote):
                return True
        except Exception as exc:  # noqa: BLE001
            log.info("remote dispatch via %s failed: %s", hub_id, exc)
    if missing_remote and _write_missing_remote(handler, missing_remote):
        return True
    # Bound host unreachable — loud refusal, never local execution.
    if state.get("wip_unpushed"):
        return _fail(handler, 409, error="wip_unpushed",
                     bound_host=bound, failover=failover)
    return _fail(handler, 503, error="host_offline",
                 bound_host=bound, failover=failover)


def remote_query_dispatch(handler, path: str, query: dict) -> bool:
    """GET reads whose live/authoritative session host is remote.

    Covers ``/v1/runs/stream`` re-attach, ``/v1/runs/active`` discovery,
    and the session detail/export reads. Run reads route to the active
    lease holder first, then the durable ``session:host`` binding, then
    ``ws.default_host``; session reads dispatch only when the local
    files/store projection cannot answer them.
    """
    hop = _hop(handler)
    if hop >= _MAX_HOPS:
        return _fail(handler, 508,
                     error="dispatch_loop", hops=hop)
    query = dict(query or {})
    session, ws_id, route_kind = _query_route_ids(path, query)
    if not session:
        return False
    if session and not query.get("session"):
        query["session"] = session
    if ws_id and not query.get("workspace"):
        query["workspace"] = ws_id
    if hop >= 1:
        # klanker#247: same signed-dispatch gate for forwarded queries.
        ok, err = verify_incoming_dispatch(
            handler.headers, dispatch_query_payload(query), action="query",
            ws_id=ws_id, session_id=session)
        if not ok:
            return _fail(handler, 403, error="dispatch_auth_failed",
                         detail=err)
    if route_kind in ("session", "session_export"):
        ws = _ws_obj(ws_id)
        persona = ""
        parts = str(path or "").split("/")
        if len(parts) >= 6 and parts[4] == "personas":
            persona = urllib.parse.unquote(parts[5])
        if _local_session_read_hit(ws, session, persona):
            return False
    bound = _resolve_query_target(session, ws_id)
    if not bound or bound in _own_device_ids():
        return False
    qs = urllib.parse.urlencode({k: v for k, v in query.items() if v})
    full = f"{path}?{qs}" if qs else path
    hop += 1
    try:
        from agents_relay.channel import hub as _channel_hub

        ch = _channel_hub()
        if ch.is_connected(bound):
            _proxy_channel(handler, ch, bound, full, None, hop,
                           method="GET")
            return True
    except Exception:  # noqa: BLE001
        pass
    rows = _hub_rows()
    missing_remote: list[dict] = []
    for hub_id, row in _ordered_hub_rows(rows, bound):
        try:
            if _proxy_spoke(handler, row, hub_id, bound, full, None,
                            hop, method="GET",
                            missing_remote=missing_remote):
                return True
        except Exception as exc:  # noqa: BLE001
            log.info("remote query dispatch via %s failed: %s",
                     hub_id, exc)
    if missing_remote and _write_missing_remote(handler, missing_remote):
        return True
    state = _session_state(session, ws_id)
    if state.get("wip_unpushed"):
        return _fail(handler, 409, error="wip_unpushed",
                     bound_host=bound,
                     failover=str(
                         _execution_policy(ws_id).get("failover")
                         or "none"))
    return _fail(handler, 503, error="host_offline",
                 bound_host=bound,
                 failover=str(
                     _execution_policy(ws_id).get("failover") or "none"))


def _proxy_channel(handler, ch, device_id: str, path: str,
                   body: dict | None, hop: int,
                   method: str = "POST") -> None:
    """Hub -> spoke over the live channel: http-RPC frames streamed
    through verbatim (SSE deltas arrive as chunk frames)."""
    actor = _caller_actor(handler, body)
    body = _body_with_actor(body, actor)
    req: dict = {"method": method, "path": path,
                 "x_klanker_hop": hop,
                 "caller_role": _caller_role(handler),
                 "caller_actor": str(actor.get("uid") or "")}
    # klanker#247: sign the channel-forwarded dispatch too — the target
    # device verifies the same envelope shape regardless of transport.
    try:
        if method == "GET":
            _pn, _sep, _qs = path.partition("?")
            q_payload = dispatch_query_payload(
                {k: v[0] for k, v in urllib.parse.parse_qs(
                    _qs, keep_blank_values=True).items()})
            env = sign_dispatch_envelope(
                "query", str(q_payload.get("workspace") or ""),
                str(q_payload.get("session") or ""), device_id, q_payload)
        else:
            env = sign_dispatch_envelope(
                "turn", str((body or {}).get("workspace") or ""),
                str((body or {}).get("session") or ""), device_id, body)
        if env is not None:
            req["dispatch_auth"] = env
    except Exception:  # noqa: BLE001 - keyed host failing to sign fails loud
        log.warning("channel dispatch signing failed", exc_info=True)
        raise
    if body is not None:
        import base64

        req["body_b64"] = base64.b64encode(
            json.dumps(body).encode()).decode("ascii")
        req["content_type"] = "application/json"
    accept = str(handler.headers.get("Accept") or "")
    if accept:
        req["accept"] = accept
    frames = ch.rpc_call(device_id, "http", {"req": req},
                         timeout_sec=600.0)
    first = next(frames, None)
    if first is None:
        _fail(handler, 502, error="device returned empty rpc")
        return
    if "error" in first:
        code = 503 if first["error"] in (
            "device offline", "device disconnected") else int(
            first.get("status") or 502)
        _fail(handler, code, error=str(first["error"]))
        return
    status = int(first.get("status") or 502)
    ctype = str(first.get("content_type") or "application/json")
    try:
        from agents_relay.remotes import _proxy_content_type

        ctype = _proxy_content_type(ctype)
    except Exception:  # noqa: BLE001
        pass
    handler.send_response(status)
    handler.send_header("Content-Type", ctype)
    handler.send_header("Cache-Control", "no-cache")
    handler.send_header("X-Accel-Buffering", "no")
    handler.send_header("X-Klanker-Hop", str(hop))
    handler.end_headers()
    try:
        if "body_b64" in first:
            import base64

            handler.wfile.write(base64.b64decode(str(first["body_b64"])))
        elif "body" in first:
            handler.wfile.write(str(first["body"]).encode("utf-8"))
        for fr in frames:
            if "chunk_b64" in fr:
                import base64

                handler.wfile.write(
                    base64.b64decode(str(fr["chunk_b64"])))
                handler.wfile.flush()
            elif "chunk" in fr:
                handler.wfile.write(str(fr["chunk"]).encode("utf-8"))
                handler.wfile.flush()
            elif "error" in fr or fr.get("done"):
                break
    except (BrokenPipeError, ConnectionResetError):
        pass


def _write_missing_remote(handler, missing_remote: list[dict]) -> bool:
    if not missing_remote:
        return False
    hit = missing_remote[0]
    from agents_relay import remotes as _remotes

    try:
        ctype = _remotes._proxy_content_type(
            str(hit.get("content_type") or "application/json"))
    except ValueError:
        return False
    _remotes._send_proxy_headers(handler, int(hit.get("status") or 404), ctype)
    try:
        handler.wfile.write(bytes(hit.get("body") or b""))
        handler.wfile.flush()
    except (BrokenPipeError, ConnectionResetError):
        pass
    return True


def _proxy_spoke(handler, row: dict, hub_id: str, device: str,
                 path: str, body: dict | None, hop: int,
                 method: str = "POST",
                 missing_remote: list[dict] | None = None) -> bool:
    """Spoke -> hub HTTP proxy: the hub re-dispatches dev-<id> frames.

    Path and upstream content-type go through ``agents_relay.remotes``
    sanitization — a hostile upstream must not smuggle scriptable
    content or path escapes onto the management origin (klanker#155)."""
    import re as _re

    if not _re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", device):
        return False  # device ids are channel-minted slugs, never raw text
    from agents_relay.channel_client import hub_token
    from agents_relay import remotes as _remotes

    token = hub_token(hub_id)
    if not token:
        return False
    path_only, sep, qs = path.partition("?")
    try:
        upstream = _remotes._normalize_proxy_rest(path_only)
    except ValueError:
        return False
    is_hub_target = (
        device == hub_id
        or device == str(row.get("hub_id") or "").strip()
        or device == str(row.get("host_id") or "").strip()
    )
    suffix = f"{upstream}{sep + qs if sep else ''}"
    if not is_hub_target:
        remote_id = device if device.startswith("dev-") else f"dev-{device}"
        suffix = f"/v1/remote/{remote_id}{suffix}"
    url = row["hub_url"].rstrip("/") + suffix
    actor = _caller_actor(handler, body)
    body = _body_with_actor(body, actor)
    headers = {
        "Content-Type": "application/json",
        "Accept": str(handler.headers.get("Accept")
                      or "application/json"),
        "Authorization": f"Bearer {token}",
        "X-Device-Id": str(row.get("device_id") or ""),
        "X-Klanker-Hop": str(hop),
        # original caller role across the hub re-dispatch — the
        # hub-side auth ctx only ever sees THIS device's host-role
        # credential, so without the header a guest turn would
        # launder into host execution on the target spoke.
        "X-Caller-Role": _caller_role(handler),
        # original actor plane identity across the same re-dispatch;
        # empty is a declarative planeless turn, never owner fallback.
        "X-Caller-Actor": str(actor.get("uid") or ""),
        **outbound_headers(),
    }
    # klanker#247: sign the forwarded dispatch with this device's key.
    # GET payloads digest the canonical flat query mapping so the
    # receiver's gate binds the exact same bytes.
    try:
        if method == "GET":
            q_payload = dispatch_query_payload(
                {k: v[0] for k, v in urllib.parse.parse_qs(
                    qs, keep_blank_values=True).items()})
            _attach_dispatch_auth(
                headers, "query",
                str(q_payload.get("workspace") or ""),
                str(q_payload.get("session") or ""), device, q_payload)
        else:
            _attach_dispatch_auth(
                headers, "turn",
                str((body or {}).get("workspace") or ""),
                str((body or {}).get("session") or ""), device, body)
    except Exception:  # noqa: BLE001 - a keyed host that cannot sign must fail loud
        log.warning("dispatch signing failed; forwarding unsigned is "
                    "refused for keyed hosts", exc_info=True)
        return False
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode() if body is not None else None,
        headers=headers,
        method=method)
    resp = None
    error_body: bytes | None = None
    try:
        accept = str(headers.get("Accept") or "").lower()
        streaming = "text/event-stream" in accept or upstream.startswith("/v1/runs/stream")
        opener = urllib.request.urlopen if streaming else _urlopen_unary
        resp = opener(req, timeout=600)
        status, ctype = resp.status, str(
            resp.headers.get("Content-Type") or "application/json")
    except urllib.error.HTTPError as exc:
        resp = exc
        status, ctype = exc.code, "application/json"
        error_body = exc.read() or b""
        if (not is_hub_target and exc.code == 404
                and missing_remote is not None
                and b"unknown remote" in error_body.lower()):
            missing_remote.append({
                "status": exc.code,
                "content_type": ctype,
                "body": error_body,
            })
            resp.close()
            return False
    except Exception as exc:  # noqa: BLE001
        log.info("remote dispatch via %s failed: %s", hub_id, exc)
        return False
    try:
        ctype = _remotes._proxy_content_type(ctype)
    except ValueError:
        resp.close()
        return False  # CR/LF in an upstream header — never echo it
    _remotes._send_proxy_headers(handler, status, ctype)
    try:
        if error_body is not None:
            if error_body:
                handler.wfile.write(error_body)
                handler.wfile.flush()
        else:
            read_chunk = getattr(resp, "read1", None) or resp.read
            while True:
                # read1 keeps SSE deltas + `: ping` keepalives flowing —
                # read(4096) stalls until the buffer fills (klanker#148)
                chunk = read_chunk(4096)
                if not chunk:
                    break
                handler.wfile.write(chunk)
                handler.wfile.flush()
    except (BrokenPipeError, ConnectionResetError):
        pass
    finally:
        resp.close()
    return True


# -- abi/v1 unary forwarding ---------------------------------------------------


def _abi_envelope_result(payload: dict, host_id: str) -> dict:
    """Project a remote abi/v1 response envelope into a result or VerbError."""
    from .kernel.errors import ERROR_CODES, VerbError

    if not isinstance(payload, dict) or payload.get("schema") != "abi/v1":
        raise VerbError(
            "provider_unavailable",
            "forwarded abi call returned a malformed envelope",
            {"host_id": host_id, "surface": "turn.submit.forward"},
        )
    if payload.get("ok"):
        result = payload.get("result")
        if not isinstance(result, dict):
            raise VerbError(
                "provider_unavailable",
                "forwarded abi call returned a non-object result",
                {"host_id": host_id, "surface": "turn.submit.forward"},
            )
        return result
    error = payload.get("error") if isinstance(payload.get("error"), dict) else {}
    code = str(error.get("code") or "")
    if code not in ERROR_CODES:
        code = "provider_unavailable"
    details = error.get("details") if isinstance(error.get("details"), dict) else None
    raise VerbError(code, str(error.get("message") or "forwarded abi call failed"), details)


def _forward_abi_channel(ch, host_id: str, envelope: dict, hop_count: int) -> dict:
    """Hub side: unary abi/v1 POST through the live device channel."""
    import base64

    from .kernel.turns import HostUnreachable

    req = {
        "method": "POST",
        "path": "/v1/abi/call",
        "x_klanker_hop": hop_count,
        "body_b64": base64.b64encode(json.dumps(envelope).encode()).decode("ascii"),
        "content_type": "application/json",
    }
    frames = None
    try:
        frames = ch.rpc_call(host_id, "http", {"req": req}, timeout_sec=120.0)
        first = next(frames, None)
    except Exception as exc:  # noqa: BLE001
        raise HostUnreachable(f"channel rpc to {host_id} failed: {exc}") from exc
    finally:
        close = getattr(frames, "close", None)
        if callable(close):
            try:
                close()
            except Exception:  # noqa: BLE001
                pass
    if first is None:
        raise HostUnreachable(f"device {host_id} returned empty rpc")
    if "error" in first:
        error = str(first["error"])
        if error in ("device offline", "device disconnected"):
            raise HostUnreachable(error)
        from .kernel.errors import VerbError

        raise VerbError("provider_unavailable", f"forwarded abi call failed: {error}", {"host_id": host_id})
    raw = b""
    if "body_b64" in first:
        raw = base64.b64decode(str(first["body_b64"]))
    elif "body" in first:
        raw = str(first["body"]).encode("utf-8")
    try:
        payload = json.loads(raw.decode("utf-8")) if raw else {}
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        from .kernel.errors import VerbError

        raise VerbError("provider_unavailable", "forwarded abi call returned non-JSON", {"host_id": host_id}) from exc
    return _abi_envelope_result(payload, host_id)


def _forward_abi_spoke(row: dict, hub_id: str, host_id: str, envelope: dict, hop_count: int) -> dict | None:
    """Spoke side: unary abi/v1 POST through the paired hub's remote proxy.

    None means this hub row could not reach the target at all (the caller
    tries remaining rows before declaring the host unreachable)."""
    import re as _re

    if not _re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", host_id):
        return None
    from agents_relay.channel_client import hub_token

    from .kernel.errors import VerbError
    from .kernel.turns import HostUnreachable

    token = hub_token(hub_id)
    if not token:
        return None
    is_hub_target = (
        host_id == hub_id
        or host_id == str(row.get("hub_id") or "").strip()
        or host_id == str(row.get("host_id") or "").strip()
    )
    suffix = "/v1/abi/call" if is_hub_target else f"/v1/remote/{host_id if host_id.startswith('dev-') else 'dev-' + host_id}/v1/abi/call"
    url = row["hub_url"].rstrip("/") + suffix
    req = urllib.request.Request(
        url,
        data=json.dumps(envelope).encode(),
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Authorization": f"Bearer {token}",
            "X-Device-Id": str(row.get("device_id") or ""),
            "X-Klanker-Hop": str(hop_count),
            **outbound_headers(),
        },
        method="POST",
    )
    try:
        resp = _urlopen_unary(req, 120)
        raw = resp.read()
        resp.close()
        status = 200
    except urllib.error.HTTPError as exc:
        raw = exc.read() or b""
        status = exc.code
        exc.close()
        if status == 404 and b"unknown remote" in raw.lower():
            return None  # the hub does not know this device — try other rows
    except Exception as exc:  # noqa: BLE001
        log.info("abi forward via %s failed: %s", hub_id, exc)
        return None
    try:
        payload = json.loads(raw.decode("utf-8")) if raw else {}
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise VerbError("provider_unavailable", "forwarded abi call returned non-JSON", {"host_id": host_id}) from exc
    return _abi_envelope_result(payload, host_id)


def forward_abi_call(host_id: str, envelope: dict, hop_count: int) -> dict:
    """Unary abi/v1 verb forwarding to a bound remote host.

    Uses the same transports as the legacy wire dispatch — the live channel
    hub RPC on the hub side, the paired hub's remote proxy on a spoke — but
    for the unary abi/v1 envelope rather than raw legacy requests.  Raises
    ``HostUnreachable`` when no transport path exists; raises ``VerbError``
    for everything else, including faithful pass-through of the remote abi
    error envelope.  Turn events stay on the executing host's bus per spec:
    callers follow the executing host for streaming.
    """
    from .kernel.errors import VerbError
    from .kernel.turns import HostUnreachable

    host_id = str(host_id or "").strip()
    if not host_id:
        raise HostUnreachable("empty forward target")
    try:
        from agents_relay.channel import hub as _channel_hub

        ch = _channel_hub()
        if ch.is_connected(host_id):
            return _forward_abi_channel(ch, host_id, envelope, hop_count)
    except (HostUnreachable, VerbError):
        raise
    except Exception as exc:  # noqa: BLE001 - hub table absent on a spoke
        log.debug("channel hub unavailable for abi forward: %s", exc)
    rows = _hub_rows()
    for hub_id, row in _ordered_hub_rows(rows, host_id):
        try:
            out = _forward_abi_spoke(row, hub_id, host_id, envelope, hop_count)
        except (HostUnreachable, VerbError):
            raise
        except Exception as exc:  # noqa: BLE001
            log.info("abi forward via %s failed: %s", hub_id, exc)
            continue
        if out is not None:
            return out
    raise HostUnreachable(f"no transport path to host {host_id}")


# -- leases -----------------------------------------------------------------

def _is_hub() -> bool:
    """This process IS the hub when it has no paired-hub client rows."""
    return not _hub_rows()


def _lease_uid(body: dict | None = None, ctx: dict | None = None) -> str:
    """Canonical uid scoping turn execution leases; empty means legacy key."""
    for row in ((ctx or {}).get("actor"), (body or {}).get("actor")):
        if isinstance(row, dict):
            for key in ("uid", "user_id"):
                if str(row.get(key) or "").strip():
                    return str(row.get(key) or "").strip()
    if str((body or {}).get("user_id") or "").strip():
        return str((body or {}).get("user_id") or "").strip()
    if str((ctx or {}).get("kind") or "") in ("cookie", "device"):
        return ""
    try:
        from agents_workspace import Host

        return str(Host.from_env().owner_user_id(create=False) or "").strip()
    except Exception:  # noqa: BLE001
        return ""


def _lease_session_key(session: str, uid: str) -> str:
    """Execution lease key: uid-wide when identity is known, legacy session otherwise."""
    session = str(session or "")
    uid = str(uid or "").strip()
    return f"uidlease:{uid}" if uid else session


def _lease_inner_session(key: str) -> str:
    key = str(key or "")
    if key.startswith("uid:"):
        parts = key.split(":", 2)
        if len(parts) == 3:
            return parts[2]
    return key


def _lease_applies_to_session(lease_key: str, session: str) -> bool:
    """A uid lease covers every continuum session of its workspace."""
    key = str(lease_key or "")
    session = str(session or "")
    return key == session or _lease_inner_session(key) == session or key.startswith("uidlease:")


def _lease_holder() -> str:
    ids = sorted(_own_device_ids())
    return ids[0] if ids else "__local__"


def _lease_ttl(ws_id: str) -> float:
    try:
        ttl = float(_execution_policy(ws_id).get("lease_sec") or 0)
        if ttl > 0:
            return ttl
    except (TypeError, ValueError):
        pass
    try:
        from agents_relay.leases import TTL_SEC

        return float(TTL_SEC)
    except Exception:  # noqa: BLE001
        return 45.0


def _lockfile(ws_dir: Path, session_id: str) -> Path:
    import re

    safe = re.sub(r"[^A-Za-z0-9_-]+", "_", session_id)[:96]
    return ws_dir / "run" / f"session-{safe}.lock"


def _lease_conflict(holder: str, run_id: str, *, expires_in=None, status: int = 409) -> dict:
    """Uniform lease-conflict payload, including re-attach coordinates."""
    holder = str(holder or "")
    run_id = str(run_id or "")
    out = {"ok": False, "error": "lease_held",
           "holder": holder, "holder_host": holder,
           "run_id": run_id, "active_run_id": run_id,
           "status": status}
    if expires_in is not None:
        out["expires_in"] = expires_in
    return out


def _local_lock(ws, session_id: str, holder: str, ttl: float,
                run_id: str = "") -> dict | None:
    """Offline fallback only: hub unreachable -> file lock in the ws.
    A fresh lock held by another holder conflicts; a stale one is
    reclaimed."""
    lf = _lockfile(Path(ws.dir), session_id)
    try:
        if lf.is_file():
            meta = json.loads(lf.read_text(encoding="utf-8"))
            age = time.time() - float(meta.get("ts") or 0)
            if age < ttl and str(meta.get("holder")) != holder:
                return _lease_conflict(
                    str(meta.get("holder") or ""),
                    str(meta.get("run_id") or ""),
                    expires_in=round(ttl - age, 1))
    except (OSError, json.JSONDecodeError, TypeError, ValueError):
        pass
    try:
        lf.parent.mkdir(parents=True, exist_ok=True)
        lf.write_text(json.dumps(
            {"holder": holder, "run_id": run_id,
             "lease_session": session_id,
             "ts": time.time(), "ttl": ttl}))
    except OSError as exc:
        return {"ok": False, "error": f"lease_unavailable: {exc}",
                "status": 503}
    return None


def _local_unlock(ws, session_id: str, holder: str) -> None:
    lf = _lockfile(Path(ws.dir), session_id)
    try:
        meta = json.loads(lf.read_text(encoding="utf-8"))
        if str(meta.get("holder")) == holder:
            lf.unlink()
    except (OSError, json.JSONDecodeError):
        pass


def _hub_lease_call(action: str, ws: str, session: str, **extra) -> dict:
    """POST /v1/hub/lease on the paired hub; {} when unreachable."""
    rows = _hub_rows()
    for hub_id, row in rows.items():
        from agents_relay.channel_client import hub_token

        token = hub_token(hub_id)
        if not token:
            continue
        lease_payload = {"action": action, "ws": ws,
                         "session": session, **extra}
        headers = {"Content-Type": "application/json",
                   "Authorization": f"Bearer {token}",
                   "X-Device-Id": str(row.get("device_id") or ""),
                   **outbound_headers()}
        # klanker#247: lease acquire/renew/release are dispatches too —
        # sign with this device's key when one exists. Keyless hosts
        # stay in the unsigned grace window.
        wire_action = _LEASE_ACTION_MAP.get(action, "lease_acquire")
        try:
            _attach_dispatch_auth(headers, wire_action, ws, session,
                                  str(hub_id), lease_payload)
        except Exception:  # noqa: BLE001 - keyed host that cannot sign fails loud
            log.warning("lease dispatch signing failed for ws=%s", ws,
                        exc_info=True)
            return {"granted": False, "error": "dispatch_signing_failed",
                    "status": 503}
        req = urllib.request.Request(
            row["hub_url"].rstrip("/") + "/v1/hub/lease",
            data=json.dumps(lease_payload).encode(),
            headers=headers,
            method="POST")
        try:
            return json.loads(
                _urlopen_unary(req, 15).read())
        except urllib.error.HTTPError as exc:
            try:
                out = json.loads(exc.read() or b"{}")
            except Exception:  # noqa: BLE001
                out = {}
            out.setdefault("granted", False)
            out.setdefault("error", f"http {exc.code}")
            # preserve 401/403 — a refused credential must surface as
            # auth, never collapse into a 409 lease conflict (klanker#155)
            out.setdefault("status", exc.code)
            return out
        except Exception:  # noqa: BLE001
            continue
    return {}


def _renew_held() -> None:
    """Heartbeat: extend every held lease at lease_sec//3 cadence."""
    while True:
        time.sleep(5.0)
        with _HELD_LOCK:
            held = list(_HELD.items())
        for (ws_id, session), rec in held:
            ttl = float(rec.get("ttl") or 45.0)
            if time.time() - float(rec.get("touched") or 0) < ttl / 3.0:
                continue
            if rec.get("lock") is not None:
                try:
                    Path(rec["lock"]).write_text(json.dumps(
                        {"holder": rec["holder"],
                         "run_id": str(rec.get("run_id") or ""),
                         "lease_session": str(rec.get("lease_session") or session),
                         "ts": time.time(), "ttl": ttl}))
                    rec["touched"] = time.time()
                except OSError:
                    pass
                continue
            out = _hub_lease_call(
                "renew", ws_id, str(rec.get("lease_session") or session), fence=rec.get("fence") or 0) \
                if not rec.get("hub_book") else rec["hub_book"].renew(
                    ws_id, str(rec.get("lease_session") or session), rec["holder"],
                    int(rec.get("fence") or 0), ttl=ttl)
            if out.get("granted"):
                rec["touched"] = time.time()


def turn_lease_guard(handler, body: dict, ctx: dict) -> dict | None:
    """Acquire (ws, session) before the first local turn execution.

    Returns the conflict payload for a 409/503, None when the lease is
    held (or the request carries no session — nothing to lock).
    """
    session = str(body.get("session") or "").strip()
    if not session:
        return None
    ws_id = str(body.get("workspace") or "").strip()
    ws = _ws_obj(ws_id)
    if ws is None:
        return None
    ws_id = ws.id
    import uuid

    run_id = str(body.get("run") or "").strip() \
        or f"run-{uuid.uuid4().hex[:12]}"
    holder = _lease_holder()
    ttl = _lease_ttl(ws_id)
    lease_uid = _lease_uid(body, ctx)
    lease_session = _lease_session_key(session, lease_uid)
    with _HELD_LOCK:
        held_rec = _HELD.get((ws_id, session))
    if held_rec is not None:
        if str(held_rec.get("run_id") or "") == run_id:
            return None  # re-posted run / re-attach of OUR lease
        # A different run while we hold the lease: fail closed — the
        # local lockfile path would wave us through as the same holder
        # and double-run the session (klanker#155).
        return _lease_conflict(held_rec.get("holder"), held_rec.get("run_id"))
    policy = str(getattr(ws, "sync_policy", "local") or "local") \
        .strip().lower()
    sync_hosts = [str(h) for h in (getattr(ws, "sync_hosts", None) or ()) if h]
    remote_peers = set(sync_hosts) - _own_device_ids()
    if _is_hub():
        from agents_relay.leases import hub_leases

        book = hub_leases()
        out = book.acquire(ws_id, lease_session, holder, run_id, ttl=ttl)
        if not out.get("granted"):
            return _lease_conflict(out.get("holder"), out.get("run_id"),
                                   expires_in=out.get("expires_in"))
        rec = {"fence": out.get("fence"), "holder": holder,
               "hub_book": book, "ttl": ttl, "touched": time.time(),
               "run_id": run_id, "lease_session": lease_session}
    elif policy == "local" or (policy == "synced" and sync_hosts and not remote_peers):
        # A local workspace is never a hub resource — pairing this host to
        # a hub must not make every local chat depend on hub admission.
        # Same for a synced workspace whose sync_hosts name only this
        # device: zero remote peers to coordinate with, and asking the hub
        # for a lease can hit an unrelated same-id local workspace there.
        conflict = _local_lock(ws, lease_session, holder, ttl, run_id)
        if conflict is not None:
            return conflict
        rec = {"lock": str(_lockfile(Path(ws.dir), lease_session)),
               "holder": holder, "ttl": ttl,
               "touched": time.time(), "run_id": run_id,
                   "lease_session": lease_session}
    else:
        out = _hub_lease_call("acquire", ws_id, lease_session, run_id=run_id)
        status = int(out.get("status") or 0) if out else 0
        if not out or status == 404:
            # Hub offline — or the hub has not provisioned this workspace
            # yet. Both are topology, not denial: degrade to the same
            # ws-local single-runner lockfile. Genuine 401/403 credential
            # refusals on a shared workspace still surface unchanged.
            conflict = _local_lock(ws, lease_session, holder, ttl, run_id)
            if conflict is not None:
                return conflict
            rec = {"lock": str(_lockfile(Path(ws.dir), lease_session)),
                   "holder": holder, "ttl": ttl,
                   "touched": time.time(), "run_id": run_id,
                   "lease_session": lease_session}
        elif not out.get("granted"):
            # upstream 401/403 keeps its status — a revoked credential is
            # not a lease conflict (klanker#155)
            status = int(out.get("status") or 409)
            conflict = _lease_conflict(out.get("holder"), out.get("run_id"),
                                       expires_in=out.get("expires_in"),
                                       status=status)
            conflict["error"] = str(out.get("error") or "lease_held")
            return conflict
        else:
            rec = {"fence": out.get("fence"), "holder": holder,
                   "ttl": ttl, "touched": time.time(),
                   "run_id": run_id, "lease_session": lease_session}
    with _HELD_LOCK:
        _HELD[(ws_id, session)] = rec
    global _renew_thread
    if _renew_thread is None:
        _renew_thread = threading.Thread(
            target=_renew_held, daemon=True, name="klanker-lease-renew")
        _renew_thread.start()
    _claim_session(ws, session)
    # bound local sessions run inside their session worktree
    workdir_conflict = _inject_workdir(body, ws, session)
    if workdir_conflict is not None:
        _release(ws_id, session)
        return workdir_conflict
    # Turn start is a replication-relevant edge too: the user message and
    # early tool/progress traces must not wait for the periodic 60s tick.
    _notify_sync(ws_id)
    _notify_run_control(
        "run.started", ws_id, session,
        str(body.get("run") or run_id), holder)
    return None


_renew_thread = None


def turn_lease_release(body: dict, ctx: dict) -> None:
    session = str(body.get("session") or "").strip()
    ws_id = str(body.get("workspace") or "").strip()
    lease = _active_lease(ws_id, session)
    _release(ws_id, session)
    _notify_sync(ws_id)
    _notify_run_control(
        "run.done", ws_id, session,
        str(body.get("run") or lease.get("run_id") or ""),
        str(lease.get("holder") or _lease_holder()))


def run_done_release(run_id: str, entry: dict) -> None:
    """web.run_done_hook: async run finished -> drop its lease."""
    meta = entry.get("meta") or {}
    ws_id = str(meta.get("workspace") or "")
    session = str(meta.get("session") or "")
    lease = _active_lease(ws_id, session)
    _release(ws_id, session)
    _notify_sync(ws_id)
    _notify_run_control(
        "run.done", ws_id, session,
        str(run_id or lease.get("run_id") or ""),
        str(lease.get("holder") or _lease_holder()))


def _notify_sync(ws_id: str = "") -> None:
    """A turn boundary wrote trace state — wake projection/drain now.

    Completion was the original trigger (klanker#184); start uses the same
    debounced lane so the user message and mid-turn progress do not wait for
    the periodic tick. Never break lease handling on a sync failure.
    """
    try:
        from .wssync import _runtime

        rt = _runtime()
        if rt is not None and ws_id:
            rt.notify(ws_id)
    except Exception:  # noqa: BLE001
        pass


def _notify_run_control(kind: str, ws_id: str, session_id: str,
                        run_id: str, host_id: str) -> None:
    """Forward live-run control over the sync runtime's hub channel lane."""
    if not ws_id:
        return
    try:
        from .wssync import _runtime

        rt = _runtime()
        if rt is not None and hasattr(rt, "publish_run_control"):
            rt.publish_run_control(
                kind, workspace=ws_id, session_id=session_id,
                run_id=run_id, host_id=host_id)
    except Exception:  # noqa: BLE001 - control signals never break execution
        pass


def _release(ws_id: str, session: str) -> None:
    """Drop a held lease. ``ws_id`` normalizes the same way the guard
    stores it — an empty/default workspace resolves to the selected ws,
    and only a truly unresolvable id falls back to ``"default"``
    (klanker#155: releasing ``""`` used to leak the lease forever)."""
    if not session:
        return
    ws = _ws_obj(ws_id)
    ws_id = ws.id if ws is not None else (ws_id or "default")
    with _HELD_LOCK:
        rec = _HELD.pop((ws_id, session), None)
    if rec is None:
        return
    if rec.get("lock") is not None and ws is not None:
        _local_unlock(ws, str(rec.get("lease_session") or session), rec["holder"])
    elif rec.get("hub_book") is not None:
        try:
            rec["hub_book"].release(ws_id, str(rec.get("lease_session") or session), rec["holder"],
                                    int(rec.get("fence") or 0))
        except Exception:  # noqa: BLE001
            pass
    else:
        _hub_lease_call("release", ws_id, str(rec.get("lease_session") or session),
                        fence=int(rec.get("fence") or 0))


def _inject_workdir(body: dict, ws, session: str) -> dict | None:
    """Bind a local coding turn to its materialized session worktree.

    The binding can arrive by sync while this host has no checkout of the
    session branch yet (notably when the prepare RPC after a host switch
    was missed). Re-fetching and materializing here is the last-fail
    boundary: a coding session must never silently execute in the
    workspace root because its worktree was absent (klanker#155).
    """
    if body.get("workdir"):
        return None
    from agents_store.db import connect

    from .session import (
        _git, _git_ok, ensure_worktree, session_view, worktree_path)

    conn = None
    try:
        conn = connect(ws.dir / "store.db", check_same_thread=False)
        view = session_view(conn, session)
    except Exception:  # noqa: BLE001
        return None
    finally:
        if conn is not None:
            conn.close()
    repo_ref, branch = view.get("repo") or "", view.get("branch") or ""
    if not repo_ref or not branch:
        return None
    slug = repo_ref.split(":", 1)[0]
    checkout = _host_path_for(ws, slug)
    if checkout is None:
        return None
    # Skip the blocking network `git fetch` when this session's worktree is
    # already materialized locally: `ensure_worktree` returns an existing
    # worktree without consulting the fetched remote tip, so fetching on every
    # local turn only adds network latency with zero effect.
    local_wt_ready = False
    try:
        wt_candidate = worktree_path(checkout, session)
        local_wt_ready = wt_candidate.is_dir() and (wt_candidate / ".git").exists()
    except Exception:  # noqa: BLE001
        local_wt_ready = False
    if not local_wt_ready:
        try:
            remotes = _git(checkout, "remote").stdout.split()
            if remotes:
                remote = "origin" if "origin" in remotes else remotes[0]
                if not _git_ok(checkout, "fetch", remote, branch,
                               timeout=30.0):
                    log.warning(
                        "session %s: fetch of %s from %s failed; using local refs",
                        session, branch, remote)
        except Exception as exc:  # noqa: BLE001
            log.warning("session %s: branch fetch failed: %s", session, exc)
    try:
        wt = ensure_worktree(checkout, session)
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": "worktree_unavailable",
                "detail": str(exc), "status": 503}
    if not wt.is_dir():
        return {"ok": False, "error": "worktree_unavailable",
                "detail": f"worktree missing after ensure: {wt}",
                "status": 503}
    body["workdir"] = str(wt)
    return None


def _host_paths_path() -> Path:
    from agents_workspace import Host

    return Host.from_env().dir / "host_paths.json"


def read_host_paths() -> dict:
    try:
        return json.loads(_host_paths_path().read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}


def write_host_path(ws_id: str, slug: str, path: str) -> None:
    """Host-local slug -> checkout map: synced datoms carry the canonical
    slug only; every host resolves its own absolute path (klanker#148)."""
    data = read_host_paths()
    data.setdefault(ws_id, {})[slug] = str(path)
    p = _host_paths_path()
    try:
        p.write_text(json.dumps(data, indent=1, sort_keys=True))
    except OSError as exc:
        log.warning("host_paths write failed: %s", exc)


def _host_path_for(ws, slug: str) -> Path | None:
    raw = str((read_host_paths().get(ws.id) or {}).get(slug) or "")
    if raw:
        p = Path(raw)
        return p if p.is_dir() else None
    return None

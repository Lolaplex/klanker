"""Purpose/workspace/TTL-bound secret mediation tickets.

Workshop §12.5: a board or connector provider needs the operator's bearer
(``Bearer lpb_…``) without the value ever crossing the abi/v1 wire —
``secret.get`` stays catalog-forbidden.  Mediation is the seam: a verb
mints a short-lived ticket bound to ``(key, scope, purpose, workspace)``;
the host-side connector redeems it IN-PROCESS via
``kernel.mediated_secret(...)`` and attaches the resolved value to the
outbound call itself.  The ticket and the result object carry metadata
only — never the secret text, never a field a caller could mistake for it.
"""
from __future__ import annotations

import threading
import time
import uuid
from typing import Any, Callable

from .errors import VerbError

MEDIATION_DEFAULT_TTL_SEC = 300
MEDIATION_MIN_TTL_SEC = 15
MEDIATION_MAX_TTL_SEC = 900
MEDIATION_MAX_TICKETS = 256


def _default_resolver(key: str, scope: str, workspace_id: str, host) -> str:
    """Production resolution path: the agents-workspace vault/env/keyring
    chain, host-side only.  Returns "" when the key does not resolve."""
    from agents_workspace import resolve_secret

    ws = None
    if workspace_id and host is not None:
        try:
            ws = host.workspace(workspace_id)
        except Exception:  # noqa: BLE001 - missing ws dir: scope resolves empty
            ws = None
    try:
        return str(resolve_secret(key, ws=ws, scope=scope, host=host) or "")
    except Exception:  # noqa: BLE001 - unresolved key resolves to ""
        return ""


class SecretMediation:
    """In-memory ticket book for mediated secret release."""

    def __init__(
        self,
        host,
        *,
        resolver: Callable[[str, str, str, Any], str] | None = None,
        clock: Callable[[], float] = time.monotonic,
        wall: Callable[[], float] = time.time,
    ) -> None:
        self._host = host
        self._resolver = resolver or _default_resolver
        self._clock = clock
        self._wall = wall
        self._lock = threading.Lock()
        self._tickets: dict[str, dict[str, Any]] = {}

    def _resolve(self, key: str, scope: str, workspace_id: str) -> str:
        return str(self._resolver(key, scope, workspace_id, self._host) or "")

    def _sweep(self) -> None:
        now = self._clock()
        for mid in [mid for mid, t in self._tickets.items() if t["expires_mono"] <= now]:
            del self._tickets[mid]

    def mint(
        self,
        *,
        key: str,
        purpose: str,
        scope: str = "auto",
        workspace_id: str = "",
        ttl_sec: int = MEDIATION_DEFAULT_TTL_SEC,
        issuer: str = "",
    ) -> dict[str, Any]:
        """Mint a release ticket; fails ``not_found`` when the key resolves
        empty right now — a ticket for a missing secret is a lie."""
        if not self._resolve(key, scope, workspace_id):
            raise VerbError(
                "not_found",
                f"secret {key!r} does not resolve in scope {scope!r}",
                {"key": key, "scope": scope},
            )
        ttl = max(MEDIATION_MIN_TTL_SEC, min(int(ttl_sec), MEDIATION_MAX_TTL_SEC))
        with self._lock:
            self._sweep()
            if len(self._tickets) >= MEDIATION_MAX_TICKETS:
                raise VerbError("conflict", "mediation ticket book is full", {"max": MEDIATION_MAX_TICKETS})
            mid = f"med-{uuid.uuid4().hex[:16]}"
            self._tickets[mid] = {
                "key": key,
                "scope": scope,
                "purpose": purpose,
                "workspace_id": workspace_id,
                "issuer": issuer,
                "created_at": round(self._wall(), 3),
                "expires_at": round(self._wall() + ttl, 3),
                "expires_mono": self._clock() + ttl,
                "revoked": False,
            }
        return {
            "mediation_id": mid,
            "key": key,
            "scope": scope,
            "purpose": purpose,
            "workspace_id": workspace_id,
            "expires_at": round(self._wall() + ttl, 3),
            "ttl_sec": ttl,
        }

    def redeem(self, mediation_id: str, *, purpose: str) -> str:
        """In-process release to the connector — never a verb surface.

        The value is RE-RESOLVED at redeem time (keyring rotation picks
        up; the ticket holds no copy of the secret)."""
        with self._lock:
            self._sweep()
            ticket = self._tickets.get(mediation_id)
        if ticket is None or ticket.get("revoked"):
            raise VerbError("not_found", "unknown, expired, or revoked mediation ticket", {"mediation_id": mediation_id})
        if ticket["purpose"] != purpose:
            raise VerbError(
                "forbidden",
                "mediation ticket purpose mismatch",
                {"mediation_id": mediation_id, "purpose": purpose},
            )
        value = self._resolve(ticket["key"], ticket["scope"], ticket["workspace_id"])
        if not value:
            # the vault row vanished between mint and redeem — release
            # must fail loudly, never attach an empty bearer
            raise VerbError("not_found", f"secret {ticket['key']!r} no longer resolves", {"key": ticket["key"]})
        return value

    def revoke(self, mediation_id: str) -> bool:
        with self._lock:
            ticket = self._tickets.get(mediation_id)
            if ticket is None:
                return False
            ticket["revoked"] = True
            return True

    def pending(self) -> list[dict[str, Any]]:
        """Metadata-only ticket list (no values, no internals)."""
        with self._lock:
            self._sweep()
            return [
                {
                    "mediation_id": mid,
                    "key": t["key"],
                    "scope": t["scope"],
                    "purpose": t["purpose"],
                    "workspace_id": t["workspace_id"],
                    "expires_at": t["expires_at"],
                    "revoked": bool(t["revoked"]),
                }
                for mid, t in sorted(self._tickets.items())
            ]

"""Per-turn actor-plane identity resolution.

The actor tuple is ``{member_id, uid}``: member identity comes only from
authenticated transport context (or an already-forwarded trusted hop), while
``uid`` is the orthogonal ``<host>/users/<uid>`` plane binding stored on the
member row.  Resolution is deliberately fail-closed and never falls back to
the host owner.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any, Iterable, Mapping


def clean_actor_uid(raw: Any) -> str:
    """Canonical user-plane uid shape, or ``""`` for malformed input."""
    text = str(raw or "").strip()
    if not text:
        return ""
    try:
        from agents_workspace.workspace import _is_valid_id

        return text if _is_valid_id(text) else ""
    except Exception:  # noqa: BLE001 - identity validation fails closed
        return ""


def actor_uid(actor: Any) -> str:
    """Extract the plane uid from an actor tuple/dict or plain uid string."""
    if isinstance(actor, Mapping):
        return clean_actor_uid(actor.get("uid"))
    return clean_actor_uid(actor)


def resolve_actor_plane_uid(ws, actor: Any) -> str:
    """Resolve an already-trusted actor object to a user-plane uid for ``ws``.

    Prefer the explicit per-actor ``uid``/``member_id`` tuple.  As a local
    compatibility bridge, relay chat adapters carry their resolved workspace
    member principal in legacy ``user_id``; because HTTP edge mediation strips
    that ambiguous key from client-supplied actor metadata, the only nonzero
    trust decision here is still member -> uid resolution against the strict
    local registry.  There is no owner or top-level person-id fallback.
    """
    uid = actor_uid(actor)
    if uid or not isinstance(actor, Mapping):
        return uid
    try:
        from agents_workspace.members import resolve_member_user_id
    except Exception:  # noqa: BLE001 - registry API unavailable means no plane
        return ""
    for key in ("member_id", "user_id"):
        member_id = str(actor.get(key) or "").strip()
        if not member_id:
            continue
        try:
            uid = clean_actor_uid(resolve_member_user_id(ws, member_id))
        except Exception:  # noqa: BLE001 - corrupt/ambiguous registry is planeless
            uid = ""
        if uid:
            return uid
    return ""


def _member_rows(ws) -> list[dict[str, Any]]:
    try:
        from agents_workspace.members import read_members_strict

        return list(read_members_strict(ws))
    except Exception:  # noqa: BLE001 - corrupt registry means no actor
        return []


def _one_member(rows: list[dict[str, Any]], member_id: str) -> dict[str, Any] | None:
    wanted = str(member_id or "").strip()
    matches = [row for row in rows if str(row.get("id") or "") == wanted]
    return dict(matches[0]) if len(matches) == 1 else None


def resolve_edge_actor(ws, ctx: Mapping[str, Any] | None) -> dict[str, str]:
    """Resolve an authenticated edge principal to ``{member_id, uid}``.

    Device tokens resolve device -> member -> uid.  Cookie callers resolve a
    direct member id first, then an active ``known_as(web, <cookie-user>)``
    binding.  Admin/master-secret callers have no durable human identity.
    There is deliberately no owner fallback at any branch.
    """
    if ws is None or not isinstance(ctx, Mapping):
        return {}
    rows = _member_rows(ws)
    if not rows:
        return {}
    kind = str(ctx.get("kind") or "")
    member_id = ""
    if kind == "device":
        member_id = str(ctx.get("device_id") or "").strip()
    elif kind == "cookie":
        web_user = str(ctx.get("user") or "").strip()
        ids = {str(row.get("id") or "") for row in rows}
        if web_user in ids:
            member_id = web_user
        elif web_user:
            try:
                from agents_workspace.members import find_member_by_known_as

                bound = find_member_by_known_as(ws, "web", web_user)
                if isinstance(bound, dict):
                    member_id = str(bound.get("id") or "").strip()
            except Exception:  # noqa: BLE001 - no weak identity fallback
                member_id = ""
    if not member_id:
        return {}
    row = _one_member(rows, member_id)
    if row is None:
        return {}
    try:
        from agents_workspace.members import member_user_id

        uid = clean_actor_uid(member_user_id(row))
    except Exception:  # noqa: BLE001 - malformed bindings fail closed
        uid = ""
    if not uid:
        return {}
    return {"member_id": str(row.get("id") or ""), "uid": uid}


def merge_actor_tuple(existing: Any, resolved: Mapping[str, Any] | None) -> dict[str, Any]:
    """Return display/provider actor data plus authoritative plane identity.

    Existing actor metadata is provider/chat attribution and may be kept, but
    client-supplied ``member_id``/``uid``/``user_id`` claims are always erased
    first: only edge resolution or a forwarded hop may reinstall the separate
    ``member_id`` + ``uid`` plane tuple.  ``user_id`` is ambiguous legacy
    attribution (member id in relay chat actors, canonical person id in older
    harness records) and is therefore never accepted as a wire identity claim.
    """
    out = dict(existing) if isinstance(existing, Mapping) else {}
    out.pop("member_id", None)
    out.pop("uid", None)
    out.pop("user_id", None)
    member_id = str((resolved or {}).get("member_id") or "").strip()
    uid = clean_actor_uid((resolved or {}).get("uid"))
    if member_id:
        out["member_id"] = member_id
    if uid:
        out["uid"] = uid
    return out


def resolve_request_actor(
    ws,
    handler: Any,
    *,
    fallback_actor: Mapping[str, Any] | None = None,
) -> dict[str, str]:
    """Resolve actor for this HTTP request, honoring only forwarded-hop claims.

    A direct request body can never assert plane identity.  Once remote
    dispatch has incremented ``X-Klanker-Hop``, the hub edge's claim rides as
    ``X-Caller-Actor`` (or in the already-proxied actor tuple over channel
    RPC) and is trusted exactly like ``X-Caller-Role`` in v1.
    """
    try:
        hop = int(handler.headers.get("X-Klanker-Hop") or 0)
    except Exception:  # noqa: BLE001
        hop = 0
    try:
        ctx = handler._auth_ctx()  # type: ignore[attr-defined]
    except Exception:  # noqa: BLE001 - no authenticated context is no actor
        ctx = {}
    fallback = dict(fallback_actor or {}) if isinstance(fallback_actor, Mapping) else {}
    if hop > 0:
        # A hop header is meaningful only when the transport peer is the
        # trusted host/admin forwarding plane (hub device credential or the
        # channel client's loopback master-secret request).  A ws_member or
        # cookie caller cannot mint a trusted hop merely by spoofing the
        # header; resolve its own edge identity instead.
        kind = str((ctx or {}).get("kind") or "")
        role = str((ctx or {}).get("role") or "")
        trusted_transport = kind == "admin" or (kind == "device" and role == "host")
        if not trusted_transport:
            return resolve_edge_actor(ws, ctx)
        headers = getattr(handler, "headers", None)
        raw = ""
        if headers is not None:
            try:
                raw = str(headers.get("X-Caller-Actor") or "").strip()
            except Exception:  # noqa: BLE001
                raw = ""
        body_uid = actor_uid(fallback)
        if raw:
            uid = clean_actor_uid(raw)
            # A forwarded-hop header is wire contract, not a hint: malformed
            # or contradictory plane claims fail closed instead of falling
            # through to body-shaped data.
            if not uid or (body_uid and body_uid != uid):
                return {}
        else:
            uid = body_uid
        if not uid:
            return {}
        out = {"uid": uid}
        member_id = str(fallback.get("member_id") or "").strip()
        if member_id:
            out["member_id"] = member_id
        return out
    return resolve_edge_actor(ws, ctx)


def owner_actor(ws) -> dict[str, str]:
    """Explicit host-operator actor resolution for local CLI turns.

    This is not a fallback: the CLI process operator is the host owner, so
    the owner uid is the authenticated principal for that edge surface.
    """
    host = getattr(ws, "host", None)
    if host is None:
        return {}
    try:
        uid = clean_actor_uid(host.owner_user_id(create=False))
        if not uid or not host.user_exists(uid):
            return {}
    except Exception:  # noqa: BLE001
        return {}
    member_id = ""
    try:
        from agents_workspace.members import member_user_id

        for row in _member_rows(ws):
            if clean_actor_uid(member_user_id(row)) == uid:
                member_id = str(row.get("id") or "")
                break
    except Exception:  # noqa: BLE001
        member_id = ""
    out = {"uid": uid}
    if member_id:
        out["member_id"] = member_id
    return out


def _none_memory_context(declared_planeless: bool = False) -> dict[str, Any]:
    return {
        "uid": None,
        "plane_dir": None,
        "source": "none",
        "declared_planeless": bool(declared_planeless),
    }


def _verified_env_plane(ws, env: Mapping[str, str]):
    """Local plane explicitly supplied by env, or None on any mismatch."""
    host = getattr(ws, "host", None)
    if host is None:
        return None
    raw_user = str(env.get("AGENTS_USER") or "").strip()
    raw_dir = str(env.get("AGENTS_USER_DIR") or "").strip()
    if raw_dir:
        try:
            udir = Path(raw_dir).expanduser().resolve()
            uid = clean_actor_uid(raw_user or udir.name)
            if not uid or not host.user_exists(uid):
                return None
            user = host.user(uid)
            if udir != Path(user.dir).resolve() or not (udir / "user.json").is_file():
                return None
            return user
        except Exception:  # noqa: BLE001 - explicit malformed claims fail closed
            return None
    if raw_user:
        try:
            user = host.resolve_user(raw_user, create=False)
            if user is not None and host.user_exists(user.id) and (Path(user.dir) / "user.json").is_file():
                return user
        except Exception:  # noqa: BLE001
            return None
    return None


def build_memory_context(
    ws,
    actor: Any = None,
    *,
    source: str = "local",
    env: Mapping[str, str] | None = None,
    declared_planeless: bool = False,
) -> dict[str, Any]:
    """Execution-local memory-plane facts for one turn record.

    The context is provenance, not authority: ``plane_dir`` is local-only and
    must be converted through ``portable_memory_context`` before replication.
    A container, an unresolved actor, or an actor whose uid is absent on this
    host is exactly ``source: "none"`` — never owner fallback.
    """
    none = _none_memory_context(declared_planeless)
    if ws is None:
        return none
    try:
        from .userplane import is_container_workspace

        if is_container_workspace(ws, env=env):
            return none
    except Exception:  # noqa: BLE001 - unproven execution boundary is planeless
        return none
    host = getattr(ws, "host", None)
    if host is None:
        return none
    user = None
    uid = resolve_actor_plane_uid(ws, actor)
    if uid:
        try:
            if host.user_exists(uid):
                candidate = host.resolve_user(uid, create=False)
                if candidate is not None and (Path(candidate.dir) / "user.json").is_file():
                    user = candidate
        except Exception:  # noqa: BLE001
            user = None
    elif actor is None and env is not None:
        user = _verified_env_plane(ws, env)
    if user is None:
        return none
    return {
        "uid": str(user.id),
        "plane_dir": str(user.dir),
        "source": "routed" if source == "routed" else "local",
        "declared_planeless": False,
    }


def portable_memory_context(ctx: Mapping[str, Any]) -> dict[str, Any]:
    """Replication-safe memory context: never a host filesystem path."""
    row = dict(ctx) if isinstance(ctx, Mapping) else {}
    uid = clean_actor_uid(row.get("uid"))
    source = str(row.get("source") or "none")
    if source not in ("local", "routed", "none"):
        source = "none"
    if not uid:
        source = "none"
    return {
        "uid": uid or None,
        "plane_dir": f"users/{uid}" if uid else None,
        "source": source,
        "declared_planeless": bool(row.get("declared_planeless")) if not uid else False,
    }


def resolve_actor_device(
    ws,
    actor: Mapping[str, Any],
    *,
    connected: Iterable[str] = (),
) -> str:
    """Best bound device for an authenticated actor tuple, or ``""``.

    Candidates are workspace members bound to the actor's uid and admitted on
    the workspace sync allowlist.  The authenticated member id wins; otherwise
    connected candidates win in sorted order, then disconnected candidates in
    sorted order.  No connected/allowlisted proof means no route.
    """
    if ws is None or not isinstance(actor, Mapping):
        return ""
    uid = actor_uid(actor)
    if not uid:
        return ""
    try:
        admitted = {str(x) for x in (getattr(ws, "sync_hosts", None) or ())}
    except Exception:  # noqa: BLE001 - malformed allowlist is no route
        return ""
    candidates: list[str] = []
    member_id = str(actor.get("member_id") or "").strip()
    if member_id and member_id in admitted:
        candidates.append(member_id)
    try:
        from agents_workspace.members import member_user_id

        for row in _member_rows(ws):
            did = str(row.get("id") or "").strip()
            if did and did in admitted and did not in candidates and clean_actor_uid(member_user_id(row)) == uid:
                candidates.append(did)
    except Exception:  # noqa: BLE001 - corrupt member proof is no implicit route
        candidates = candidates[:1] if member_id in candidates else []
    if not candidates:
        return ""
    live = {str(x) for x in (connected or ())}
    if member_id in candidates and (not live or member_id in live):
        return member_id
    ordered = sorted(candidates)
    for did in ordered:
        if live and did not in live:
            continue
        return did
    return ordered[0]

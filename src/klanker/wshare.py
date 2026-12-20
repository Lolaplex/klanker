"""`klanker workspace share|unshare|members|invite|join|privacy heal`.

Share edits only the local ``workspace.json``; a running ``klanker serve``
detects the member-set diff on its sync tick and emits ws:announce /
ws:revoke frames to the hub (klanker#145 — desired-state
reconciliation, so shares also propagate after reconnect). The privacy
heal is the deliberately manual mixed-host repair path for pre-fix
guest-carrying ``synced`` workspaces (klanker#286).
"""
from __future__ import annotations

import json
import sys
import time


def _own_device_ids(hub_id: str = "") -> set[str]:
    """Our channel device ids — one per paired hub (hubs.json rows).
    ``hub_id`` scopes the set to a single paired hub."""
    from agents_workspace import Host

    p = Host.from_env().clients / "hubs.json"
    try:
        rows = (json.loads(p.read_text(encoding="utf-8")) or {}).get("hubs") or {}
    except (OSError, json.JSONDecodeError):
        rows = {}
    if hub_id:
        rows = {hub_id: rows[hub_id]} if hub_id in rows else {}
    return {str(r.get("device_id") or "") for r in rows.values()
            if r.get("device_id")}


def _member_state(host, ws_id: str):
    ws = host.workspace(ws_id)
    return ws, set(getattr(ws, "sync_hosts", None) or ())


def _device_id(raw: str) -> str:
    """Strip the ``dev-`` remote-alias prefix — sync_hosts store raw
    channel device ids; a prefixed entry mints undeliverable revokes
    (the id never matches a contacting device)."""
    s = (raw or "").strip()
    return s[4:] if s.startswith("dev-") else s


def _upstream_device_role(device_id: str, hub_id: str = "") -> tuple[str, str]:
    """Resolve one device role from the paired upstream hub.

    Returns ``(role, problem)``. A 404 is an authoritative unknown and
    returns ``("", "")`` so the caller uses the ordinary non-host refusal;
    transport/auth/malformed-answer failures return a human problem string
    and must fail closed. This helper is scoped to workspace-share fleet
    fan-out only — user-plane authorization never consumes upstream roles.
    """
    rows = _hub_rows()
    if not rows:
        return "", "no upstream hub is paired"
    if hub_id:
        row = rows.get(hub_id)
        if row is None:
            return "", f"unknown upstream hub {hub_id!r}"
    else:
        if len(rows) != 1:
            return "", ("multiple upstream hubs are paired — pass --hub "
                        "to name the role-proof hub")
        hub_id, row = next(iter(rows.items()))

    hub_url = str(row.get("hub_url") or "").strip().rstrip("/")
    own = str(row.get("device_id") or "").strip()
    if not hub_url or not own:
        return "", f"hubs.json row for upstream hub {hub_id} is incomplete"
    try:
        from agents_relay.channel_client import hub_token

        # The hub stores its copy as DEVICE_<device-id>_TOKEN; the spoke's
        # copy of that same credential is keyed by hub link as
        # HUB_<hub-id>_TOKEN. channel_client.hub_token is therefore the
        # correct local read — a DEVICE_* key on this host would belong to
        # this host's own downstream registry, not to the upstream hub.
        token = hub_token(hub_id)
    except Exception as exc:  # noqa: BLE001 - missing credential fails closed
        return "", f"device token for upstream hub {hub_id} is unreadable ({exc})"
    if not token:
        return "", f"no device token for upstream hub {hub_id}"

    import urllib.error
    import urllib.parse
    import urllib.request

    from .outbound import outbound_headers

    quoted = urllib.parse.quote(device_id, safe="")
    req = urllib.request.Request(
        f"{hub_url}/v1/hub/devices/{quoted}/role",
        headers={"Authorization": f"Bearer {token}",
                 "X-Device-Id": own,
                 **outbound_headers()},
        method="GET")
    resp = None
    try:
        resp = urllib.request.urlopen(req, timeout=15)
        payload = json.loads(resp.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return "", ""
        return "", (f"upstream hub {hub_id} refused the role lookup "
                    f"(HTTP {exc.code})")
    except Exception as exc:  # noqa: BLE001 - unreachable/malformed fails closed
        return "", f"upstream hub {hub_id} role lookup failed ({exc})"
    finally:
        if resp is not None:
            close = getattr(resp, "close", None)
            if callable(close):
                close()
    if not isinstance(payload, dict):
        return "", f"upstream hub {hub_id} returned a malformed role answer"
    role = str(payload.get("role") or "").strip()
    if not role:
        return "", f"upstream hub {hub_id} returned a malformed role answer"
    return role, ""


def _valid_uid(raw: str) -> bool:
    try:
        from agents_workspace.workspace import _is_valid_id

        return str(raw or "").startswith("u_") and bool(_is_valid_id(str(raw or "")))
    except Exception:  # noqa: BLE001
        return False


def _share_workspace_to_user(host, ws, uid: str) -> int:
    """OWN-2 user-plane share: ws_member is authority, devices compile later."""
    from .ownership import (
        compile_workspace_devices,
        owner_uid,
        project_workspace_devices,
        upsert_user_workspace,
        upsert_workspace_member,
    )

    uid = str(uid or "").strip()
    owner = owner_uid(host, create=False)
    upsert_workspace_member(
        ws, uid, role="member", granted_by=owner, status="active",
        node=str(host.host_id()))
    # A target user plane present on this host receives the catalog row
    # immediately. When the plane has not converged here yet, ws_member still
    # travels inside the workspace op log and the catalog is additive on the
    # next ownership reconcile.
    try:
        upsert_user_workspace(
            host, uid, str(ws.id), role="member", status="active",
            node=str(host.host_id()))
    except Exception as exc:  # noqa: BLE001 - absent foreign user plane is not a share failure
        print(f"warning: user catalog row not written locally for {uid}: {exc}",
              file=sys.stderr)
    effective = compile_workspace_devices(host, ws)
    project_workspace_devices(host, ws, effective, cataloged=True)
    print(f"workspace {ws.id}: shared -> user {uid} "
          f"(effective devices: {', '.join(sorted(effective)) or 'none yet'})")
    print("propagates via running `klanker serve` on the next sync tick")
    return 0


def cmd_ws_share(args) -> int:
    from agents_workspace import Host

    from .wssync import _device_role, _effective_policy

    host = Host.from_env()
    ws_id = args.id.strip()
    if not host.workspace_exists(ws_id):
        print(f"Error: unknown workspace id: {ws_id}", file=sys.stderr)
        return 2
    raw_target = str(args.to or "").strip()
    if _valid_uid(raw_target):
        return _share_workspace_to_user(host, host.workspace(ws_id), raw_target)
    target = _device_id(args.to)
    if not target:
        print("Error: --to <uid|device-id> required "
              "(see /v1/hub/devices on the hub)", file=sys.stderr)
        return 2
    print("warning: `workspace share --to <device>` is deprecated; "
          "use `--to <uid>` for user-wide membership", file=sys.stderr)
    own = _own_device_ids(getattr(args, "hub", "") or "")
    if target in own:
        print("Error: target is one of this host's own device ids",
              file=sys.stderr)
        return 2
    target_role = _device_role(target)
    lookup_problem = ""
    if not target_role:
        # A spoke has no paired-device registry of its own. For this one
        # workspace-share decision, ask the hub that already authenticated
        # this device; a locally known non-host never gets reclassified by
        # the wire, and user-plane authorization remains local-only.
        upstream_role, lookup_problem = _upstream_device_role(
            target, getattr(args, "hub", "") or "")
        if upstream_role:
            target_role = upstream_role
    if target_role != "host":
        # `share --to` is fleet replication, not guest access. Unknown is
        # non-host for this privacy decision: guessing wrong would reopen
        # the user-plane boundary. When even the upstream proof channel is
        # missing, say plainly that the hub host is the authority instead of
        # making the refusal look like a target-device defect.
        if lookup_problem:
            print(
                "Error: target device must have role 'host' for "
                "`workspace share` (got unknown); local registry has no row "
                f"and {lookup_problem}. `workspace share` requires a "
                "verified host-role target; fleet-share role proof is "
                "authoritative on the hub host — restore/re-pair the "
                "upstream link or run this command on the hub host; use "
                "`workspace invite` for guests",
                file=sys.stderr,
            )
            return 2
        print(
            "Error: target device must have role 'host' for `workspace share` "
            f"(got {target_role or 'unknown'}); use `workspace invite` for guests",
            file=sys.stderr,
        )
        return 2
    ws, members = _member_state(host, ws_id)
    if not own:
        print("warning: no paired hub found — share applies on next "
              "channel connect", file=sys.stderr)
    prev_exec = dict(getattr(ws, "execution", None) or {})
    owner = str(prev_exec.get("owner") or "")
    if owner and owner not in own:
        # never clobber a recorded foreign owner (klanker#155)
        print(f"Error: workspace {ws_id} is owned by {owner} — "
              "share refused", file=sys.stderr)
        return 2
    members |= own | {target}
    host.update_workspace(
        ws_id,
        sync_hosts=sorted(members),
        # Fleet-sharing a room that is already shared must not reopen its
        # privacy boundary as a side effect. New/private rooms become the
        # owner-fleet synced state; existing shared state latches.
        sync_policy=("shared" if _effective_policy(ws) == "shared" else "synced"),
        execution={
            **prev_exec,
            # deterministic own id (set iteration order is random);
            # an existing owner is never overwritten (klanker#155)
            "owner": owner or (sorted(own)[0] if own else "local"),
        })
    print(f"workspace {ws_id}: shared -> {target} "
          f"(members: {', '.join(sorted(members))})")
    print("propagates via running `klanker serve` on the next sync tick")
    return 0


def _unshare_workspace_from_user(host, ws, uid: str) -> int:
    from .ownership import (
        compile_workspace_devices,
        project_workspace_devices,
        read_user_devices,
        upsert_workspace_member,
    )

    uid = str(uid or "").strip()
    upsert_workspace_member(
        ws, uid, role="member", status="revoked", node=str(host.host_id()))
    effective = compile_workspace_devices(host, ws)
    project_workspace_devices(host, ws, effective, cataloged=True)
    known = sorted(row.get("device_id") for row in read_user_devices(host, uid)
                   if row.get("device_id"))
    print(f"workspace {ws.id}: unshared <- user {uid} "
          f"(effective devices: {', '.join(sorted(effective)) or 'none — closed'})")
    if known:
        print(f"closed user devices: {', '.join(known)}")
    return 0


def cmd_ws_unshare(args) -> int:
    from agents_workspace import Host

    host = Host.from_env()
    ws_id = args.id.strip()
    if not host.workspace_exists(ws_id):
        print(f"Error: unknown workspace id: {ws_id}", file=sys.stderr)
        return 2
    raw_target = str(args.to or "").strip()
    if _valid_uid(raw_target):
        return _unshare_workspace_from_user(host, host.workspace(ws_id), raw_target)
    target = _device_id(args.to)
    if not target:
        print("Error: --to <uid|device-id> required", file=sys.stderr)
        return 2
    if target in _own_device_ids(getattr(args, "hub", "") or ""):
        print("Error: refusing to unshare this host's own device id",
              file=sys.stderr)
        return 2
    _, members = _member_state(host, ws_id)
    if target not in members:
        print(f"workspace {ws_id}: {target} is not a member")
        return 0
    members.discard(target)
    host.update_workspace(
        ws_id, sync_hosts=sorted(members) if members else [])
    # klanker#333: revoke every outstanding signed invite grant minted
    # for this workspace — the membership close and the grant revocation
    # are one privacy act. The reconcile loop emits the ws:revoke frame;
    # the jti ledger is the local half of that same revocation so a
    # replayed invite verifies as revoked (grant_rev).
    try:
        revoked = revoke_ws_grants(ws_id, subject_device=target)
        if revoked:
            print(f"workspace {ws_id}: revoked {len(revoked)} grant(s) "
                  f"({', '.join(revoked)})")
    except Exception as exc:  # noqa: BLE001 - revocation ledger failure is loud, never silent
        print(f"warning: grant revocation ledger write failed: {exc}",
              file=sys.stderr)
    print(f"workspace {ws_id}: unshared <- {target} "
          f"(members: {', '.join(sorted(members)) or 'none — closed'})")
    return 0


def _hub_rows() -> dict:
    """hub_id -> hubs.json row (url, device_id, ...)."""
    from agents_workspace import Host

    p = Host.from_env().clients / "hubs.json"
    try:
        return dict(
            (json.loads(p.read_text(encoding="utf-8")) or {}).get("hubs")
            or {})
    except (OSError, json.JSONDecodeError):
        return {}


def _post_ws_announce(row: dict, device_id: str, token: str,
                      payload: dict) -> None:
    """Synchronously upstream one ws:announce through /v1/hub/send.

    ``ChannelClient.send`` is intentionally asynchronous inside a running
    serve. The invite CLI is a short-lived process, and /v1/ws/invite can
    only authorize after the hub has applied the ownership announce — so
    the credential-minting path posts this one frame itself instead of
    waiting for a sync tick (klanker#155).
    """
    import urllib.request

    from .outbound import outbound_headers

    envelope = {"v": 1, "ch": device_id, "kind": "ws:announce",
                "id": "", "ts": time.time(), "payload": payload}
    req = urllib.request.Request(
        str(row["hub_url"]).rstrip("/") + "/v1/hub/send",
        data=json.dumps({"ch": device_id, "msgs": [envelope]}).encode(),
        headers={"Content-Type": "application/json",
                 "Authorization": f"Bearer {token}",
                 "X-Device-Id": device_id,
                 **outbound_headers()},
        method="POST")
    resp = None
    try:
        resp = urllib.request.urlopen(req, timeout=15)
        out = json.loads(resp.read().decode("utf-8") or "{}")
    finally:
        if resp is not None:
            close = getattr(resp, "close", None)
            if callable(close):
                close()
    if not out.get("ok", False):
        raise RuntimeError(out.get("error") or out or "hub send refused")
    if int(out.get("malformed") or 0):
        raise RuntimeError("hub dropped the ownership announce as malformed")


def _restore_preinvite_owner(host, ws_id: str, prev_exec: dict,
                             owner: str) -> None:
    """Undo the owner written solely for a failed invite mint."""
    if owner:
        return
    try:
        host.update_workspace(
            ws_id, execution={**prev_exec, "owner": ""})
    except Exception:  # noqa: BLE001
        pass


# ---------- signed workspace grants (klanker#333) --------------------------
#
# Every invite this host mints can carry a ws-grant-ed25519/1 grant signed
# with the host's device key. The joiner verifies fail-closed: shape,
# signature, expiry, issuer trust, and the local jti revocation store.
# Legacy unsigned invites keep working during the grace window; setting
# KLANKER_REQUIRE_SIGNED_GRANTS=1 refuses them loudly. `workspace unshare`
# records the revoked grant jtis so a replayed invite credential verifies
# as revoked on any host that learned the revocation.


def require_signed_grants() -> bool:
    """Operator opt-in strict mode: unsigned invites refuse everywhere."""
    import os

    return os.environ.get("KLANKER_REQUIRE_SIGNED_GRANTS", "").strip() \
        in ("1", "true", "yes")


def _grant_store_path():
    """Local grant mint/revocation ledger, share_state-adjacent."""
    try:
        from agents_workspace import Host

        return Host.from_env().clients / "grants.json"
    except Exception:  # noqa: BLE001 - no host dir (bare tests)
        return None


def _load_grant_store() -> dict:
    path = _grant_store_path()
    if path is None or not path.is_file():
        return {"grants": {}}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError) as exc:
        # A corrupt trust ledger fails closed loud: treating it as empty
        # would silently un-revoke every revoked grant jti.
        raise RuntimeError(
            f"grant store at {path} is unreadable ({exc}); refusing to "
            "proceed — repair or delete it manually") from exc
    if not isinstance(data, dict) or not isinstance(data.get("grants"), dict):
        return {"grants": {}}
    return data


def _save_grant_store(store: dict) -> None:
    import os
    import tempfile

    path = _grant_store_path()
    if path is None:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(store, ensure_ascii=False, separators=(",", ":")) + "\n")
        os.replace(tmp, path)
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def mint_ws_grant(ws_id: str, *, subject_did: str = "*", role: str = "member",
                  ttl_seconds: int = 3600, min_ord: int | None = None,
                  issuer_device_id: str = "") -> dict | None:
    """Mint one signed ws-grant-ed25519/1 grant with the device key.

    Returns None on keyless hosts (legacy unsigned grace); key errors
    propagate loud. The jti is recorded in the local grant ledger so a
    later `workspace unshare` can revoke exactly the outstanding invites.
    """
    from agents_wire.grants import sign_ws_grant

    from .oplog_auth import device_secret_bytes

    secret, did = device_secret_bytes()
    if not secret:
        return None
    issuer = issuer_device_id or (sorted(_own_device_ids()) or ["local"])[0]
    grant = sign_ws_grant(
        secret, ws_id=ws_id, issuer_device_id=issuer,
        subject_did=subject_did, role=role, ttl_seconds=ttl_seconds,
        min_ord=min_ord)
    store = _load_grant_store()
    store.setdefault("grants", {})[grant["jti"]] = {
        "jti": grant["jti"], "ws": ws_id, "issuer_did": did,
        "subject_did": subject_did, "role": role,
        "issued_at": grant["issued_at"], "exp": grant["exp"],
        "revoked": False,
    }
    _save_grant_store(store)
    return grant


def revoked_grant_jtis() -> set[str]:
    """Every locally revoked grant jti (empty when the ledger is absent)."""
    try:
        store = _load_grant_store()
    except RuntimeError:
        raise
    except Exception:  # noqa: BLE001 - no host dir in bare tests
        return set()
    return {str(j) for j, row in (store.get("grants") or {}).items()
            if isinstance(row, dict) and row.get("revoked")}


def revoke_ws_grants(ws_id: str, *, subject_device: str = "",
                     reason: str = "unshare") -> list[str]:
    """Revoke every locally minted outstanding grant for ``ws_id``.

    ``subject_device`` narrows the revocation to grants issued for one
    device when the mint recorded one (open ``*`` invites are workspace
    scoped and always revoke). Returns the revoked jtis.
    """
    store = _load_grant_store()
    out: list[str] = []
    for jti, row in (store.get("grants") or {}).items():
        if not isinstance(row, dict) or row.get("revoked"):
            continue
        if str(row.get("ws") or "") != str(ws_id):
            continue
        row["revoked"] = True
        row["revoked_at"] = int(time.time())
        row["revoke_reason"] = str(reason or "unshare")
        if subject_device:
            row["revoke_subject_device"] = str(subject_device)
        out.append(str(jti))
    if out:
        _save_grant_store(store)
    return out


def trusted_grant_issuers(extra=None) -> set[str]:
    """Fleet device DIDs this host may accept invite grants from.

    The local paired-device registry pubkeys plus this host's own device
    DID — the same trust base the op-log fleet directory replicates.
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
    for did in (extra or ()):  # caller-pinned additional issuers
        if str(did).startswith("did:key:z"):
            out.add(str(did))
    return out


def verify_invite_grant(grant, ws_id: str = "", *, trusted_issuers=None,
                        subject_did: str = "") -> dict:
    """Fail-closed verification of one signed invite grant.

    Raises ``agents_wire.errors.GrantError`` on any failure — never
    returns a half-verdict. Trust pins: local fleet device DIDs unless
    the caller passes an explicit issuer set; revocation from the local
    grant ledger.
    """
    from agents_wire.grants import verify_ws_grant

    if trusted_issuers is not None:
        issuers = trusted_issuers
    else:
        issuers = trusted_grant_issuers()
        own = ""
        try:
            from .oplog_auth import device_secret_bytes

            _s, own = device_secret_bytes()
        except Exception:  # noqa: BLE001
            own = ""
        if not (set(issuers) - {own}):
            # Trust bootstrap: a freshly joining device knows no fleet DID
            # beyond its own — there is nothing local to pin against, so
            # the issuer is TOFU (loud) while signature, expiry, ws binding
            # and revocation still verify fail-closed. Once ANY fleet DID
            # is locally known (paired registry, prior join) the pin
            # enforcedly applies.
            import logging

            logging.getLogger(__name__).warning(
                "invite grant issuer %s accepted TOFU — no fleet device "
                "DIDs known locally to pin against; pair trust establishes "
                "on first sync", str(grant.get("issuer_did") or "")[:24])
            issuers = None
    return verify_ws_grant(
        grant,
        expected_ws_id=ws_id or None,
        expected_subject_did=subject_did or None,
        trusted_issuers=issuers,
        revoked_jtis=revoked_grant_jtis())


def _encode_grant_fragment(grant: dict) -> str:
    """base64url JSON for one invite-URL fragment param."""
    import base64

    return base64.urlsafe_b64encode(
        json.dumps(grant, separators=(",", ":")).encode()).decode().rstrip("=")


def _decode_grant_fragment(text: str) -> dict | None:
    import base64

    try:
        raw = base64.urlsafe_b64decode(str(text) + "=" * (-len(str(text)) % 4))
        data = json.loads(raw.decode("utf-8"))
    except Exception:  # noqa: BLE001 - malformed is not a grant
        return None
    return data if isinstance(data, dict) else None


def cmd_ws_invite(args) -> int:
    """Mint a ws-scoped pair code on the hub — redeem pairs the device
    AND grants ws membership in one step (klanker#145 R4 / klanker#147)."""
    import urllib.error
    import urllib.request

    from agents_workspace import Host

    from .outbound import outbound_headers

    want_json = bool(getattr(args, "json", False))
    if not want_json and not sys.stdout.isatty():
        # The code IS a credential: never pipe it into a file/log by
        # accident. --json is the explicit non-interactive escape hatch.
        print("Error: refusing to print invite credentials on non-TTY "
              "stdout — pass --json for machine use", file=sys.stderr)
        return 2
    host = Host.from_env()
    ws_id = args.id.strip()
    if not host.workspace_exists(ws_id):
        print(f"Error: unknown workspace id: {ws_id}", file=sys.stderr)
        return 2
    rows = _hub_rows()
    if not rows:
        print("Error: no paired hub — pair a device first "
              "(`agents-relay channel connect <url> <code>`)",
              file=sys.stderr)
        return 2
    hub_id = args.hub.strip() if getattr(args, "hub", "") else ""
    if hub_id:
        row = rows.get(hub_id)
        if row is None:
            print(f"Error: unknown hub id: {hub_id} "
                  f"(have: {', '.join(sorted(rows))})", file=sys.stderr)
            return 2
    elif len(rows) == 1:
        hub_id, row = next(iter(rows.items()))
    else:
        print(f"Error: multiple hubs — pass --hub "
              f"({', '.join(sorted(rows))})", file=sys.stderr)
        return 2
    own = str(row.get("device_id") or "")
    if not own:
        print(f"Error: hubs.json row for {hub_id} has no device_id",
              file=sys.stderr)
        return 2
    ws = host.workspace(ws_id)
    prev_exec = dict(getattr(ws, "execution", None) or {})
    owner = prev_exec.get("owner") or ""
    if owner and owner != own:
        # never clobber a recorded foreign owner for a doomed invite
        print(f"Error: workspace {ws_id} is owned by {owner} — "
              "invite refused", file=sys.stderr)
        return 2
    try:
        # 1) make the ws syncable + put our device on the member set.
        #    If the room is already shared, preserve that privacy latch;
        #    minting another invite must never reopen the user plane first.
        from .wssync import _effective_policy

        members = set(getattr(ws, "sync_hosts", None) or ()) | {own}
        policy = "shared" if _effective_policy(ws) == "shared" else "synced"
        host.update_workspace(
            ws_id, sync_policy=policy, sync_hosts=sorted(members))
        # 2) only then record local ownership — announce frames now
        #    carry us as owner (klanker#147 ordering).
        if not owner:
            host.update_workspace(
                ws_id, execution={**prev_exec, "owner": own})
    except (TypeError, ValueError) as exc:
        print(f"Error: workspace policy update failed: {exc}",
              file=sys.stderr)
        return 2
    from agents_relay.channel_client import hub_token

    token = hub_token(hub_id)
    if not token:
        print(f"Error: no device token for hub {hub_id}",
              file=sys.stderr)
        return 2
    try:
        # The hub authorizes /v1/ws/invite against ITS workspace copy.
        # A short-lived CLI cannot wait for the serve reconcile tick, so
        # upstream the ownership announce synchronously first. It must carry
        # the same portable metadata as runtime announces — an invited spoke
        # may adopt before this short-lived CLI host ever runs serve again.
        from .wssync import (_metadata_payload_fields,
                             _workspace_metadata)

        ws = host.workspace(ws_id)  # refresh post policy/owner writes
        payload = {
            "ws": ws_id,
            "label": str(getattr(ws, "label", "") or ""),
            "owner": own,
            "sync_hosts": sorted(members),
            "sync_policy": policy,
            **_metadata_payload_fields(_workspace_metadata(ws)),
            "seq": int(time.time() * 1000),
        }
        origin = str(getattr(ws, "origin_host_id", "") or "")
        if origin:
            payload["origin_host_id"] = origin
        _post_ws_announce(row, own, token, payload)
    except Exception as exc:  # noqa: BLE001
        _restore_preinvite_owner(host, ws_id, prev_exec, owner)
        print(f"Error: ownership announce failed: {exc}",
              file=sys.stderr)
        return 2
    url = row["hub_url"].rstrip("/") + "/v1/ws/invite"
    req = urllib.request.Request(
        url, data=json.dumps({"ws": ws_id}).encode(),
        headers={"Content-Type": "application/json",
                 "Authorization": f"Bearer {token}",
                 "X-Device-Id": own,
                 **outbound_headers()},
        method="POST")
    try:
        res = json.loads(urllib.request.urlopen(req, timeout=15).read())
    except urllib.error.HTTPError as exc:
        try:
            detail = exc.read()[:300].decode("utf-8", "replace")
        except Exception:  # noqa: BLE001
            detail = str(exc)
        # invite died — restore the pre-existing (empty) owner so a
        # failed invite never leaves a phantom owner behind. execution
        # MERGES (agents-workspace failclosed): an explicit "owner":""
        # is the only owner-clear (klanker#155).
        _restore_preinvite_owner(host, ws_id, prev_exec, owner)
        if exc.code == 403:
            print(f"Error: invite refused (403): {detail} — "
                  "the hub rejected the synchronized ownership announce",
                  file=sys.stderr)
        else:
            print(f"Error: invite refused ({exc.code}): {detail}",
                  file=sys.stderr)
        return 2
    except Exception as exc:  # noqa: BLE001
        print(f"Error: invite failed: {exc}", file=sys.stderr)
        return 2
    # klanker#333: sign the invite with this host's device key when one
    # exists. The grant travels inside the invite URL fragment so the
    # joiner verifies issuer trust + revocation before redeeming; keyless
    # hosts mint legacy unsigned invites during the grace window.
    grant = None
    try:
        grant = mint_ws_grant(ws_id, issuer_device_id=own)
    except Exception as exc:  # noqa: BLE001 - signing failure is loud, never silent unsigned
        print(f"warning: signed grant minting failed ({exc}) — "
              "invite is unsigned legacy form", file=sys.stderr)
        grant = None
    pair_url = str(res["pair_url"])
    if grant and "#" in pair_url:
        pair_url = pair_url + "&grant=" + _encode_grant_fragment(grant)
    if want_json:
        out = {
            "ok": True, "ws": ws_id, "hub": hub_id,
            "code": res["code"], "pair_url": pair_url,
            "expires_in": res.get("expires_in")}
        if grant:
            out["grant"] = grant
        print(json.dumps(out))
        return 0
    print(f"workspace {ws_id} invite on {hub_id} "
          f"(expires in {res.get('expires_in', '?')}s):")
    print(f"  code: {res['code']}")
    print(f"  url:  {pair_url}")
    try:
        from .qr import render_qr_unicode
        print(render_qr_unicode(pair_url))
    except Exception:  # noqa: BLE001
        pass
    return 0


_PAIR_URL_RE = None
_BARE_CODE_RE = None


_TOKEN_RE_SRC = r"[A-Za-z0-9_-]{3,64}"  # secrets.token_urlsafe charset


def _parse_invite(raw: str) -> tuple[str, str]:
    """Strict invite parse -> (hub_url, credential).

    Accepted forms (klanker#147, fragment shapes minted by pairing.py):
      https://host/#pair=<token>                  (admin/legacy pair)
      https://host/#kind=remote&pair=<token>      (remote pair)
      https://host/#kind=ws&ws=<id>&pair=<token>  (ws invite)
      XXXX-XXXX                                   (bare code — hub
        resolved from the single paired hubs.json row)

    The fragment credential is a urlsafe token — ``_`` and ``-`` both
    occur; a ``[A-Za-z0-9-]``-only regex silently rejected valid
    invites (klanker#155).
    """
    import re
    import urllib.parse

    global _PAIR_URL_RE, _BARE_CODE_RE
    if _PAIR_URL_RE is None:
        _PAIR_URL_RE = re.compile(r"^(https?://[^#\s]+)#(.+)$")
        _BARE_CODE_RE = re.compile(r"^[A-Za-z0-9]{4}-[A-Za-z0-9]{4}$")
    m = _PAIR_URL_RE.match(raw)
    if m:
        params = urllib.parse.parse_qs(
            m.group(2), keep_blank_values=True)
        # strict: only the fragment keys pairing.py mints plus the
        # klanker#333 signed-grant param — a smuggled param (`&evil=1`)
        # rejects the whole invite (klanker#147)
        if not set(params) <= {"pair", "kind", "ws", "grant"}:
            return "", ""
        token = str((params.get("pair") or [""])[0])
        if re.fullmatch(_TOKEN_RE_SRC, token):
            return m.group(1).rstrip("/"), token
        return "", ""
    if _BARE_CODE_RE.match(raw):
        return "", raw
    return "", ""


def _invite_fragment_params(raw: str) -> dict:
    """Parsed fragment params of one invite URL ({} for bare/legacy)."""
    import re
    import urllib.parse

    m = re.match(r"^(https?://[^#\s]+)#(.+)$", raw or "")
    if not m:
        return {}
    try:
        params = urllib.parse.parse_qs(m.group(2), keep_blank_values=True)
    except Exception:  # noqa: BLE001
        return {}
    if not set(params) <= {"pair", "kind", "ws", "grant"}:
        return {}
    return params


def extract_invite_grant(raw: str) -> dict | None:
    """The embedded signed grant of one invite URL, or None when absent."""
    params = _invite_fragment_params(raw)
    text = str((params.get("grant") or [""])[0])
    if not text:
        return None
    return _decode_grant_fragment(text)


def extract_invite_ws(raw: str) -> str:
    """The ``ws`` fragment hint of one invite URL ('' when absent)."""
    params = _invite_fragment_params(raw)
    return str((params.get("ws") or [""])[0])


def _join_via_live_serve(hub_url: str, credential: str,
                         label: str) -> tuple[dict | None, str, bool]:
    """Redeem through the running local serve's /v1/hub/connect.

    Returns ``(result, error, endpoint_used)``. ``endpoint_used=False``
    means there is no usable local management surface and the caller may
    fall back to ``connect_hub`` directly; a hard error is never retried
    because the single-use invite may already have been consumed.
    """
    import urllib.error
    import urllib.request

    from .outbound import outbound_headers

    try:
        from agents_workspace import resolve_relay_token

        from .daemon import discover_live_serve

        live = discover_live_serve()
        token = resolve_relay_token() if live else ""
    except Exception:  # noqa: BLE001
        return None, "", False
    if not live or not token:
        return None, "", False
    req = urllib.request.Request(
        live.rstrip("/") + "/v1/hub/connect",
        data=json.dumps({"url": hub_url, "code": credential,
                         "label": label}).encode(),
        headers={"Content-Type": "application/json",
                 "Authorization": f"Bearer {token}",
                 **outbound_headers()},
        method="POST")
    resp = None
    try:
        resp = urllib.request.urlopen(req, timeout=35)
        out = json.loads(resp.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as exc:
        try:
            detail = exc.read()[:300].decode("utf-8", "replace")
        except Exception:  # noqa: BLE001
            detail = str(exc)
        if exc.code in (404, 405, 501):
            return None, "", False  # old serve without the mgmt route
        return None, f"local serve refused join ({exc.code}): {detail}", True
    except Exception:  # noqa: BLE001 — the live serve raced shutdown
        return None, "", False
    finally:
        if resp is not None:
            close = getattr(resp, "close", None)
            if callable(close):
                close()
    if not isinstance(out, dict) or not out.get("ok"):
        return None, ("local serve refused join: "
                      f"{(out or {}).get('error') or out}"), True
    return out, "", True


def check_invite_grant(raw: str) -> str:
    """Pre-redeem signed-grant gate for one invite URL/code.

    Returns "" when the invite may redeem, else the refusal reason.
    A signed grant in the fragment verifies fail-closed (trust, expiry,
    revocation, ws binding); a missing grant is the legacy unsigned form —
    allowed in grace, refused under KLANKER_REQUIRE_SIGNED_GRANTS=1.
    """
    grant = extract_invite_grant(raw)
    if grant is not None:
        ws_hint = extract_invite_ws(raw)
        try:
            verify_invite_grant(grant, ws_hint)
        except Exception as exc:  # noqa: BLE001 - GrantError or ledger failure
            return f"invite grant refused: {exc}"
        return ""
    if require_signed_grants():
        return ("unsigned invite refused — "
                "KLANKER_REQUIRE_SIGNED_GRANTS=1 requires a signed grant")
    return ""


def cmd_ws_join(args) -> int:
    """Redeem a ws invite: pairs the device and grants ws membership.

    A running local serve owns the live SyncRuntime, so prefer its
    ``/v1/hub/connect`` route — redeem + persist + attach happen in the
    process that must open the channel. Without a live management
    surface, fall back to ``channel_client.connect_hub`` (the same
    redeem + reuse wire): an already-paired device redeems under its
    existing credential so the hub grants the ws onto the SAME device_id
    and every prior ws share survives (klanker#147)."""
    import urllib.error

    raw = args.invite.strip()
    if not raw:
        print("Error: invite code or URL required", file=sys.stderr)
        return 2
    hub_url, credential = _parse_invite(raw)
    if not credential:
        print("Error: malformed invite — pass the full "
              "<hub>/#pair=XXXX-XXXX URL or a bare XXXX-XXXX code",
              file=sys.stderr)
        return 2
    # klanker#333: a signed grant in the invite fragment is verified
    # fail-closed BEFORE the single-use credential is consumed — an
    # untrusted, tampered, expired, or revoked grant never redeems.
    refusal = check_invite_grant(raw)
    if refusal:
        print(f"Error: {refusal}", file=sys.stderr)
        return 2
    rows = _hub_rows()
    if not hub_url:
        if len(rows) == 1:
            hub_url = rows[next(iter(rows))]["hub_url"]
        else:
            print("Error: pass the full invite URL "
                  "(a bare code cannot resolve the hub)",
                  file=sys.stderr)
            return 2
    label = getattr(args, "label", "") or ""
    res, local_err, local_used = _join_via_live_serve(
        hub_url, credential, label)
    if local_err:
        print(f"Error: {local_err}", file=sys.stderr)
        return 2
    if res is None:
        from agents_relay.channel_client import connect_hub

        try:
            res = connect_hub(hub_url, credential, label=label)
        except urllib.error.HTTPError as exc:
            try:
                detail = exc.read()[:300].decode("utf-8", "replace")
            except Exception:  # noqa: BLE001
                detail = str(exc)
            print(f"Error: join refused ({exc.code}): {detail}",
                  file=sys.stderr)
            return 2
        except Exception as exc:  # noqa: BLE001
            print(f"Error: join failed: {exc}", file=sys.stderr)
            return 2
    device_id = str(res.get("device_id") or "")
    hub_id = str(res.get("hub_id") or "")
    if res.get("ws"):
        # The joining device owns the proof of membership. Persist it in
        # its own user-plane catalog immediately so every other device of
        # the same uid auto-subscribes after ordinary user sync — no
        # per-workspace pairing step.
        try:
            from agents_workspace import Host

            from .ownership import owner_uid, upsert_user_workspace

            host = Host.from_env()
            uid = owner_uid(host, create=False)
            if uid:
                upsert_user_workspace(
                    host, uid, str(res.get("ws") or ""), role="member",
                    hub_url=hub_url, node=device_id or str(host.host_id()))
        except Exception as exc:  # noqa: BLE001 - ws grant remains valid; catalog retries on reconcile
            print(f"warning: user workspace catalog row not written: {exc}",
                  file=sys.stderr)
    if not local_used and hub_id and res.get("ws"):
        # Direct fallback path: the live-serve route records this inside
        # the serve process; here the CLI must persist the explicit grant
        # itself so a same-id local ws can adopt the first announce.
        try:
            from .wssync import record_pending_adopt

            record_pending_adopt(hub_id, str(res.get("ws") or ""))
        except Exception:  # noqa: BLE001 - serve boot reloads best-effort
            pass
    if res.get("reused"):
        print(f"redeemed on {hub_id} — device {device_id} kept "
              "(prior workspace shares preserved)")
    else:
        print(f"paired {hub_id} as {device_id}")
    if res.get("ws"):
        if local_used:
            print(f"workspace grant: {res['ws']} — local serve "
                  "attach requested via /v1/hub/connect")
        else:
            print(f"workspace grant: {res['ws']} — a running "
                  "`klanker serve` attaches the new hub link and syncs it "
                  "on the next tick")
    # Direct fallback only: nudge an in-process runtime when the CLI is
    # embedded in one. The normal live-serve path already went through
    # /v1/hub/connect, whose handler attaches the new link itself.
    if not local_used:
        try:
            from .wssync import _runtime as _rt

            rt = _rt()
            if rt is not None:
                rt._attach_new_hubs()
        except Exception:  # noqa: BLE001
            pass
    return 0


# ---------- mixed-host privacy repair (klanker#286) --------------------
#
# The automatic reconcile in wssync is intentionally pure-hub only.  On a
# mixed hub+spoke the same device id can be meaningful in two different
# channel namespaces: the local devices.json registry (devices paired TO
# this host) and an upstream hub's registry (this host's own link and its
# peers).  The scanner below therefore treats namespace resolution as the
# security boundary: concrete local registry rows are exact downstream
# evidence wherever they occur; ids absent locally are resolved against the
# selected upstream hub's host-role inventory.  Several candidate upstreams
# (or an unreachable/malformed inventory) are reported, never healed.


def _read_local_device_registry(host=None) -> tuple[dict, str]:
    """(local devices.json rows, error). Missing is empty; corrupt is not.

    ``agents_relay.devices.load_devices`` intentionally tolerates bad JSON as
    an empty registry. That is the right runtime resurrection behavior, but
    the manual privacy decision must not mistake "registry was corrupted"
    for "every absent member is a guest".
    """
    if host is None:
        from agents_workspace import Host

        host = Host.from_env()
    path = host.clients / "devices.json"
    if path.exists():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            return {}, f"devices.json unreadable: {exc}"
        rows = data.get("devices") if isinstance(data, dict) else None
        if not isinstance(rows, dict) or any(
                not isinstance(meta, dict) for meta in rows.values()):
            return {}, "devices.json malformed: local registry cannot be trusted"
    try:
        from agents_relay.devices import load_devices

        return load_devices() or {}, ""
    except Exception as exc:  # noqa: BLE001 - scan must stay read-only and alive
        return {}, str(exc)


def _read_upstream_links(host) -> tuple[dict, str]:
    """(hubs.json rows, error), preserving missing-file versus corrupt-file."""
    path = host.clients / "hubs.json"
    if not path.exists():
        return {}, ""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        return {}, f"hubs.json unreadable: {exc}"
    rows = data.get("hubs") if isinstance(data, dict) else None
    if not isinstance(rows, dict):
        return {}, "hubs.json malformed: missing hubs object"
    if any(not isinstance(row, dict) for row in rows.values()):
        return {}, "hubs.json malformed: invalid hub row"
    return {str(hub_id): dict(row) for hub_id, row in rows.items()}, ""


def _redeem_link_role(row: dict) -> tuple[str, str]:
    """Exact redeem-time credential kind for one upstream link, when recorded.

    Returns ``(role, evidence-source)``.  Newer agents-relay rows carry the
    role directly; rows written by klanker@208bea9 may instead carry the
    ``owner_link`` boolean.  Legacy rows carry neither and are ambiguous by
    design (see concepts/frag-credential-kind-is-only-knowable-at-redeem).
    """
    role = str((row or {}).get("role") or "").strip().lower()
    if role in ("host", "client", "ws_member"):
        return role, "hubs.json role"
    if (row or {}).get("owner_link") is True:
        return "host", "redeem-time owner_link marker"
    if (row or {}).get("owner_link") is False:
        return "ws_member", "redeem-time owner_link marker"
    return "", ""


def _fetch_upstream_host_ids(hub_id: str, row: dict) -> tuple[set[str] | None, str]:
    """Read the upstream hub's host-role inventory through our paired link.

    ``/v1/hub/peers`` is deliberately a host-device-only surface: host and
    hub rows are enumerable, while client/ws_member credentials are not.
    For the workspace-privacy question "is this sync_hosts entry owner-fleet
    host infrastructure?", absence from a successfully read inventory is
    therefore authoritative non-host evidence.  Transport/auth/shape failures
    are not evidence at all — they make the membership unresolved.
    """
    hub_url = str((row or {}).get("hub_url") or "").strip().rstrip("/")
    own_device = str((row or {}).get("device_id") or "").strip()
    if not hub_url or not own_device:
        return None, "upstream link row lacks hub_url or device_id"
    try:
        from agents_relay.channel_client import hub_token
    except Exception as exc:  # noqa: BLE001
        return None, f"hub credential lookup unavailable: {exc}"
    try:
        token = hub_token(hub_id)
    except Exception as exc:  # noqa: BLE001 - lookup failure is unresolved evidence
        return None, f"hub credential lookup failed: {exc}"
    if not token:
        return None, "no device token for upstream hub link"
    try:
        from .mgmt import _http_json

        status, payload = _http_json(
            f"{hub_url}/v1/hub/peers",
            token=token,
            device_id=own_device,
            timeout=5.0,
        )
    except Exception as exc:  # noqa: BLE001 - lookup failure is unresolved, never evidence
        return None, f"upstream lookup failed: {exc}"
    if status != 200:
        reason = f"HTTP {status}" if status else "unreachable"
        return None, f"upstream hub {hub_id!r} {reason}"
    if not isinstance(payload, dict) or payload.get("ok") is False:
        return None, f"upstream hub {hub_id!r} returned an error payload"
    peers = payload.get("peers")
    if not isinstance(peers, list):
        return None, f"upstream hub {hub_id!r} returned malformed peer inventory"
    rows = []
    if isinstance(payload.get("hub"), dict):
        # The hub inventory row is authoritative by construction; older or
        # reduced payload shapes may omit its redundant role field.
        hub_row = dict(payload["hub"])
        hub_row.setdefault("role", "hub")
        rows.append(hub_row)
    rows.extend(row for row in peers if isinstance(row, dict))
    host_ids: set[str] = set()
    for item in rows:
        # The endpoint contract itself is host-only; older payload shapes may
        # omit the redundant role field. Explicit non-host rows are still
        # excluded defensively.
        role = str(item.get("role") or "host").strip().lower()
        if role not in ("hub", "host"):
            continue
        # sync_hosts is a channel-device-id namespace. host_id is display/
        # routing metadata, never an ACL id, so it must not classify a row.
        for key in ("device_id", "id"):
            value = str(item.get(key) or "").strip()
            if value:
                host_ids.add(value)
    return host_ids, ""


def _scan_base(ws, hosts: list[str], owner: str) -> dict:
    return {
        "id": str(getattr(ws, "id", "") or ""),
        "label": str(getattr(ws, "label", "") or ""),
        "owner": owner,
        "policy": "synced",
        "sync_hosts": list(hosts),
        "members": [],
        "non_host": [],
        "host": [],
        "unresolved": [],
        "evidence": {},
    }


def _member_resolution(device: str, classification: str, evidence: str,
                       *, role: str = "", source: str = "") -> dict:
    return {
        "device": device,
        "classification": classification,
        "role": role,
        "source": source,
        "evidence": evidence,
    }


def _finish_privacy_scan_row(row: dict, members: list[dict]) -> dict:
    row["members"] = members
    row["non_host"] = [
        m["device"] for m in members if m["classification"] == "non-host"]
    row["host"] = [
        m["device"] for m in members if m["classification"] == "host"]
    row["unresolved"] = [
        m["device"] for m in members if m["classification"] == "unresolved"]
    row["evidence"] = {
        m["device"]: m["evidence"]
        for m in members
        if m["classification"] == "non-host"
    }
    return row


def _local_registry_resolution(device: str, devices: dict) -> dict | None:
    """Resolve one id that is present in this host's downstream registry."""
    if device not in devices:
        return None
    role = str((devices.get(device) or {}).get("role") or "")
    if role == "host":
        return _member_resolution(
            device, "host", "local registry role 'host'",
            role=role, source="local-registry")
    if role:
        return _member_resolution(
            device, "non-host", f"local registry role '{role}'",
            role=role, source="local-registry")
    return _member_resolution(
        device, "unresolved", "local registry row carries no role",
        source="local-registry")


def _resolve_local_members(hosts: list[str], devices: dict, *,
                           registry_error: str, links: dict,
                           links_error: str) -> list[dict]:
    """Resolve a workspace with no usable upstream inventory.

    On a pure hub, devices.json is the authoritative namespace and absence is
    non-host evidence (the same fail-closed rule as the automatic reconcile).
    On a mixed host that same absence proves nothing: the id may belong to
    the upstream namespace, so it stays unresolved.
    """
    out: list[dict] = []
    mixed_or_unknown_topology = bool(links or links_error)
    for device in hosts:
        local = _local_registry_resolution(device, devices)
        if local is not None:
            out.append(local)
            continue
        if registry_error:
            out.append(_member_resolution(
                device, "unresolved",
                f"local device registry unreadable ({registry_error}); "
                "absence is not evidence"))
        elif not mixed_or_unknown_topology:
            out.append(_member_resolution(
                device, "non-host",
                "absent from local registry on the authoritative pure hub",
                source="local-registry-absent"))
        else:
            detail = "absent from local registry; upstream membership cannot be resolved locally"
            if links_error:
                detail += f" ({links_error})"
            out.append(_member_resolution(
                device, "unresolved", detail,
                source="local-registry-absent"))
    return out


def _upstream_inventory(
        hub_id: str, link: dict, lookup, cache: dict
) -> tuple[set[str] | None, str]:
    if hub_id not in cache:
        try:
            ids, error = lookup(hub_id, link)
        except Exception as exc:  # noqa: BLE001 - lookup failure is unresolved, never evidence
            ids, error = None, str(exc)
        if ids is None:
            cache[hub_id] = (None, str(error or "upstream inventory unavailable"))
        elif not isinstance(ids, (list, tuple, set, frozenset)):
            cache[hub_id] = (None, "upstream lookup returned malformed inventory")
        else:
            cache[hub_id] = ({str(d) for d in ids if str(d).strip()}, "")
    return cache[hub_id]


def _resolve_upstream_members(hosts: list[str], *, hub_id: str, link: dict,
                              devices: dict, lookup, cache: dict) -> list[dict]:
    """Resolve mixed member ids using local rows plus one upstream inventory."""
    if all(device in devices for device in hosts):
        # A fully local member set is already exact; do not make a manual
        # audit wait on (or depend on) the upstream management plane.
        return [_local_registry_resolution(device, devices) for device in hosts]
    host_ids, inventory_error = _upstream_inventory(
        hub_id, link, lookup, cache)
    out: list[dict] = []
    if host_ids is not None:
        for device in hosts:
            local = _local_registry_resolution(device, devices)
            if local is not None:
                # Mixed hub+spoke member sets can contain downstream ids and
                # upstream ids side by side. A concrete downstream registry
                # row is exact evidence for that id; only absent rows need
                # the upstream inventory.
                out.append(local)
                continue
            absent = "absent from local registry; "
            if device in host_ids:
                out.append(_member_resolution(
                    device, "host",
                    absent + f"upstream hub '{hub_id}' lists a host-role device",
                    role="host", source="upstream-peers"))
            else:
                out.append(_member_resolution(
                    device, "non-host",
                    absent + f"upstream hub '{hub_id}' has no host-role row (non-host)",
                    source="upstream-peers"))
        return out

    # Read-only fallback: the redeem-time marker can classify THIS host's own
    # credential even when the upstream inventory is offline.  It says nothing
    # about anybody else's membership, so those rows remain unresolved.
    own_device = str(link.get("device_id") or "").strip()
    link_role, link_source = _redeem_link_role(link)
    for device in hosts:
        local = _local_registry_resolution(device, devices)
        if local is not None:
            out.append(local)
            continue
        absent = "absent from local registry; "
        if device == own_device and link_role:
            classification = "host" if link_role == "host" else "non-host"
            out.append(_member_resolution(
                device, classification,
                absent + f"{link_source} on upstream link '{hub_id}' records "
                f"'{link_role}'",
                role=link_role, source="upstream-link-marker"))
            continue
        reason = absent + (
            f"upstream membership cannot be resolved locally; upstream hub "
            f"'{hub_id}' unavailable ({inventory_error})")
        if device == own_device and not link_role:
            reason += "; link row predates the role/owner_link marker"
        out.append(_member_resolution(
            device, "unresolved", reason, source="upstream-unavailable"))
    return out


def _matching_upstream_links(hosts: list[str], owner: str, links: dict) -> list[str]:
    """Hub ids whose device identity participates in this workspace."""
    member_ids = set(hosts)
    if owner:
        member_ids.add(owner)
    matches = []
    for hub_id, row in sorted((links or {}).items()):
        device_id = str((row or {}).get("device_id") or "").strip()
        if device_id and device_id in member_ids:
            matches.append(str(hub_id))
    return matches


def scan_workspace_privacy(host=None, *, upstream_lookup=None) -> dict:
    """Read-only scan for legacy guest-carrying ``synced`` workspaces.

    The result partitions synced/non-empty-sync_hosts workspaces into:

    - ``confirmed``: every sync host resolved and at least one is non-host;
      exactly these are eligible for manual heal;
    - ``owner_fleet``: every sync host resolved as host-role owner fleet;
    - ``unresolved``: at least one member cannot be resolved in the correct
      namespace.  These are named for the operator and must stay untouched.

    ``upstream_lookup`` is the test seam.  It is called as
    ``lookup(hub_id, hubs_json_row)`` and returns ``(host_id_set, error)``.
    """
    if host is None:
        from agents_workspace import Host

        host = Host.from_env()
    lookup = upstream_lookup or _fetch_upstream_host_ids
    devices, registry_error = _read_local_device_registry(host)
    links, links_error = _read_upstream_links(host)
    report: dict = {
        "confirmed": {},
        "owner_fleet": {},
        "unresolved": {},
        "errors": [],
        "scan_failed": False,
    }
    if registry_error:
        report["errors"].append(f"local device registry unreadable: {registry_error}")
    if links_error:
        report["errors"].append(links_error)
    try:
        workspaces = host.list_workspaces()
    except Exception as exc:  # noqa: BLE001 - read-only scan reports, never crashes the CLI
        report["scan_failed"] = True
        report["errors"].append(f"workspace scan failed: {exc}")
        return report

    inventory_cache: dict = {}
    for ws in workspaces:
        ws_id = str(getattr(ws, "id", "") or "")
        policy = str(getattr(ws, "sync_policy", "local")
                     or "local").strip().lower()
        hosts = [str(d).strip() for d in (getattr(ws, "sync_hosts", None) or ())
                 if str(d).strip()]
        if not ws_id or policy != "synced" or not hosts:
            continue
        owner = str((getattr(ws, "execution", None) or {}).get("owner") or "")
        row = _scan_base(ws, hosts, owner)
        matches = _matching_upstream_links(hosts, owner, links)
        if registry_error:
            # Without a trustworthy downstream registry, upstream absence can
            # never be exact non-host evidence: the id might have been a
            # downstream host row concealed by the corruption.
            members = _resolve_local_members(
                hosts, devices, registry_error=registry_error,
                links=links, links_error=links_error)
        elif len(matches) > 1:
            detail = ("membership matches multiple upstream hub identities "
                      f"({', '.join(matches)}); refusing to guess the namespace")
            members = [_member_resolution(device, "unresolved", detail,
                                          source="upstream-ambiguous")
                       for device in hosts]
        elif len(matches) == 1 or len(links) == 1:
            # A participating link id is exact namespace evidence. When no
            # member id matches but this host has exactly one upstream, that
            # hub is still the only possible foreign namespace for ids the
            # local registry cannot resolve; query it rather than guessing.
            # Several upstreams stay ambiguous unless membership selects one.
            hub_id = matches[0] if matches else next(iter(sorted(links)))
            members = _resolve_upstream_members(
                hosts, hub_id=hub_id, link=links[hub_id], devices=devices,
                lookup=lookup, cache=inventory_cache)
        else:
            members = _resolve_local_members(
                hosts, devices, registry_error=registry_error,
                links=links, links_error=links_error)
        row = _finish_privacy_scan_row(row, members)
        if row["unresolved"]:
            report["unresolved"][ws_id] = row
        elif row["non_host"]:
            report["confirmed"][ws_id] = row
        else:
            report["owner_fleet"][ws_id] = row
    return report


def _member_by_device(scan_row: dict) -> dict:
    return {str(m.get("device") or ""): m
            for m in (scan_row.get("members") or [])
            if isinstance(m, dict)}


def _print_privacy_scan(report: dict) -> None:
    confirmed = report.get("confirmed") or {}
    unresolved = report.get("unresolved") or {}
    print(f"privacy audit: {len(confirmed)} confirmed legacy workspace(s), "
          f"{len(unresolved)} unresolved")
    if confirmed:
        print("confirmed legacy workspaces:")
        for ws_id in sorted(confirmed):
            row = confirmed[ws_id]
            label = f" ({row.get('label')})" if row.get("label") else ""
            print(f"  {ws_id}{label} — owner: {row.get('owner') or '-'}")
            members = _member_by_device(row)
            for device in sorted(row.get("non_host") or []):
                evidence = str((members.get(device) or {}).get("evidence") or "")
                print(f"    guest evidence: {device}: {evidence}")
    if unresolved:
        print("unresolved workspaces (left untouched):")
        for ws_id in sorted(unresolved):
            row = unresolved[ws_id]
            label = f" ({row.get('label')})" if row.get("label") else ""
            print(f"  {ws_id}{label}")
            for member in row.get("members") or []:
                classification = str(member.get("classification") or "")
                if classification == "unresolved":
                    print(f"    unresolved {member.get('device')}: {member.get('evidence')}")
                elif classification == "non-host":
                    print(f"    guest evidence: {member.get('device')}: {member.get('evidence')}")
    for error in report.get("errors") or []:
        print(f"warning: {error}", file=sys.stderr)


def heal_confirmed_workspace(host, ws_id: str, scan_row: dict) -> dict:
    """Apply the manual repair to one scan-confirmed workspace.

    The privacy policy is closed before member rows are written.  A member-row
    failure is therefore partial but never leaves the legacy open policy in
    place.  The exact scanned member set must still be current; otherwise the
    workspace is skipped rather than healing evidence that no longer applies.
    """
    out = {
        "policy_changed": False,
        "member_rows": [],
        "row_errors": [],
        "skipped": "",
        "error": "",
    }
    try:
        ws = host.workspace(ws_id)
    except Exception as exc:  # noqa: BLE001
        out["error"] = f"workspace unreadable: {exc}"
        return out
    policy = str(getattr(ws, "sync_policy", "local") or "local").strip().lower()
    if policy not in ("synced", "shared"):
        out["skipped"] = f"policy changed to {policy}"
        return out
    current_hosts = {str(d).strip() for d in (getattr(ws, "sync_hosts", None) or ())
                     if str(d).strip()}
    scanned_hosts = {str(d).strip() for d in (scan_row.get("sync_hosts") or ())
                     if str(d).strip()}
    if current_hosts != scanned_hosts:
        out["skipped"] = "sync_hosts changed since the audit scan"
        return out
    current_owner = str((getattr(ws, "execution", None) or {}).get("owner") or "")
    if current_owner != str(scan_row.get("owner") or ""):
        out["skipped"] = "workspace owner changed since the audit scan"
        return out
    try:
        if policy != "shared":
            ws = host.update_workspace(ws_id, sync_policy="shared")
            out["policy_changed"] = True
    except (TypeError, ValueError) as exc:
        out["error"] = f"could not write shared policy: {exc}"
        return out

    from .wssync import _upsert_member_row

    rows_written: list[str] = []
    owner = str(scan_row.get("owner") or "")
    if owner:
        try:
            if _upsert_member_row(ws, owner, role="owner"):
                rows_written.append(f"{owner}:owner")
        except Exception as exc:  # noqa: BLE001 - policy remains closed; report partial rows
            out["row_errors"].append(f"{owner}: {exc}")
    for device in sorted(scan_row.get("non_host") or []):
        try:
            if _upsert_member_row(ws, device, role="member"):
                rows_written.append(f"{device}:member")
        except Exception as exc:  # noqa: BLE001 - policy remains closed; report partial rows
            out["row_errors"].append(f"{device}: {exc}")
    out["member_rows"] = rows_written
    return out


def heal_confirmed_privacy(host, report: dict) -> dict:
    """Heal every scan-confirmed workspace; unresolved rows are never touched."""
    result = {"healed": {}, "skipped": {}, "failed": {}}
    for ws_id, scan_row in sorted((report.get("confirmed") or {}).items()):
        row = heal_confirmed_workspace(host, ws_id, scan_row)
        if row.get("error"):
            result["failed"][ws_id] = row
        elif row.get("skipped"):
            result["skipped"][ws_id] = row
        else:
            result["healed"][ws_id] = row
    return result


def cmd_ws_privacy_heal(args) -> int:
    """`klanker workspace privacy heal` operator entry point."""
    from agents_workspace import Host

    host = Host.from_env()
    report = scan_workspace_privacy(host)
    _print_privacy_scan(report)
    if getattr(args, "audit", False):
        return 1 if report.get("scan_failed") else 0
    if report.get("scan_failed"):
        return 1
    confirmed = report.get("confirmed") or {}
    if not confirmed:
        print("privacy heal: no confirmed legacy workspaces to repair")
        return 0
    if not getattr(args, "yes", False):
        if not sys.stdin.isatty():
            print("Error: refusing privacy heal without explicit confirmation "
                  "in non-interactive mode — review --audit and pass --yes",
                  file=sys.stderr)
            return 2
        try:
            answer = input(
                f"Apply privacy heal to {len(confirmed)} confirmed workspace(s)? [y/N] "
            ).strip().lower()
        except (EOFError, KeyboardInterrupt):
            print()
            print("privacy heal aborted", file=sys.stderr)
            return 2
        if answer not in ("y", "yes"):
            print("privacy heal aborted")
            return 2

    result = heal_confirmed_privacy(host, report)
    for ws_id, row in sorted((result.get("healed") or {}).items()):
        rows = ", ".join(row.get("member_rows") or []) or "already present"
        print(f"healed {ws_id}: sync_policy=shared; member rows: {rows}")
        for error in row.get("row_errors") or []:
            print(f"warning: {ws_id} member row partial: {error}", file=sys.stderr)
    for ws_id, row in sorted((result.get("skipped") or {}).items()):
        print(f"skipped {ws_id}: {row.get('skipped')}", file=sys.stderr)
    for ws_id, row in sorted((result.get("failed") or {}).items()):
        print(f"failed {ws_id}: {row.get('error')}", file=sys.stderr)
    partial = any((row.get("row_errors") or [])
                  for row in (result.get("healed") or {}).values())
    return 1 if partial or result.get("failed") else 0


def _store_hub_rows(rows: dict) -> None:
    from agents_relay.state import write_json_atomic
    from agents_workspace import Host

    write_json_atomic(
        Host.from_env().clients / "hubs.json", {"hubs": rows})


def cmd_ws_members(args) -> int:
    from agents_workspace import Host

    host = Host.from_env()
    ws_id = args.id.strip()
    if not host.workspace_exists(ws_id):
        print(f"Error: unknown workspace id: {ws_id}", file=sys.stderr)
        return 2
    ws, members = _member_state(host, ws_id)
    owner = (getattr(ws, "execution", None) or {}).get("owner") or ""
    print(f"{ws.id}  {ws.label or ''}")
    print(f"  sync_policy: {getattr(ws, 'sync_policy', '') or 'local'}")
    print(f"  owner:       {owner or '-'}")
    # frozenset() = CLOSED — there is no open-herd mode (klanker#146)
    print(f"  members:     {', '.join(sorted(members)) or 'closed (no members)'}")
    own = _own_device_ids()
    if own:
        print(f"  own devices: {', '.join(sorted(own))}")
    return 0

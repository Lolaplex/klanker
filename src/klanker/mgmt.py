"""Live hub-link + session host management hooks (agents-relay#43).

Wired by ``klanker serve`` into ``agents_relay.http_adapter``:

- ``hub_links()``: public hubs.json rows + live connected state —
  never tokens.
- ``hub_connect(body)``: redeem an invite code/URL against a hub,
  persist the hubs.json row + host-vault token, and let the running
  SyncRuntime attach a ChannelClient on its next tick — no serve
  restart.
- ``hub_disconnect(hub_id)``: stop the live client + retire workers,
  drop the row + vault secret.
- ``session_host_switch(ws, sid, host, force)``: the HTTP entry into
  ``session.switch_host`` — checkpoint -> rebind -> cleanup.
"""
from __future__ import annotations

import inspect
import ipaddress
import json
import logging
import os
import re
import threading
import time
import gc
import stat
import urllib.error
import urllib.parse
import urllib.request

from . import calendar_http, http_pool
from .outbound import outbound_headers

log = logging.getLogger(__name__)

_INVITE_RE = re.compile(r"^#?pair=([A-Za-z0-9_-]{3,64})$")
_CODE_RE = re.compile(r"^[A-Za-z0-9_-]{3,64}$")


def _runtime():
    from .wssync import _runtime as _rt

    return _rt()


def _user_runtime():
    try:
        from .usersync import _runtime as _rt

        return _rt()
    except Exception:  # noqa: BLE001 - user sync is additive
        return None


def _invalidate_relay_read_cache() -> None:
    """Drop relay read-cache entries when the management plane mutates state."""
    try:
        from agents_relay import http_adapter as adapter
    except Exception:  # noqa: BLE001 - cache is additive
        return
    cache = getattr(adapter, "relay_read_cache", None)
    invalidate = getattr(cache, "invalidate", None)
    if callable(invalidate):
        try:
            invalidate()
        except Exception:  # noqa: BLE001 - cache invalidation is best-effort
            pass


def _hubs_path():
    from agents_workspace import Host

    return Host.from_env().clients / "hubs.json"


def _hub_rows() -> dict:
    try:
        from .store_pool import read_json_cached

        data = read_json_cached(_hubs_path(), default={})
        return dict((data or {}).get("hubs") or {}) if isinstance(data, dict) else {}
    except Exception:  # noqa: BLE001 - absent/corrupt hub metadata is the legacy empty row set
        return {}


def _write_hub_rows(rows: dict) -> None:
    """Persist hub rows in the exact redeem-time shape (metadata only)."""
    from agents_relay.state import write_json_atomic

    write_json_atomic(_hubs_path(), {"hubs": rows})


def _hub_file_bytes() -> bytes | None:
    try:
        return _hubs_path().read_bytes()
    except FileNotFoundError:
        return None


def _restore_hub_file_bytes(data: bytes | None) -> None:
    path = _hubs_path()
    if data is None:
        try:
            path.unlink()
        except FileNotFoundError:
            pass
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{time.time_ns()}.tmp")
    try:
        tmp.write_bytes(data)
        os.replace(tmp, path)
    finally:
        try:
            tmp.unlink()
        except FileNotFoundError:
            pass


def _hub_token_snapshot() -> dict[str, str] | None:
    try:
        from agents_workspace import Host
        from agents_workspace.secrets import secrets_host_file

        path = secrets_host_file(Host.from_env())
        if not path.is_file():
            return {}
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return {}
        return {
            str(key): value
            for key, value in data.items()
            if str(key).startswith("HUB_") and str(key).endswith("_TOKEN")
            and isinstance(value, str) and value
        }
    except Exception:  # noqa: BLE001 - snapshot failure must never become destructive rollback
        return None


def _restore_hub_token_snapshot(before: dict[str, str] | None) -> tuple[bool, list[str]]:
    from agents_workspace import delete_secret, write_secret

    if before is None:
        return False, ["hub token snapshot unavailable"]
    after = _hub_token_snapshot()
    if after is None:
        return False, ["hub token snapshot unavailable after failed redeem"]
    changed = False
    errors: list[str] = []
    for key in sorted(set(before) | set(after)):
        if before.get(key) == after.get(key):
            continue
        try:
            if key in before:
                write_secret(key, before[key], scope="host")
            else:
                delete_secret(key, scope="host")
            changed = True
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{key}: {exc}")
    return changed, errors


def _http_json(url: str, *, token: str = "", device_id: str = "",
               method: str = "GET", body: dict | None = None,
               timeout: float = 5.0) -> tuple[int, dict]:
    """Authenticated JSON fetch; status 0 means transport failure."""
    headers = {"Accept": "application/json", **outbound_headers()}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if device_id:
        headers["X-Device-Id"] = device_id
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers,
                                 method=method)
    resp = None
    try:
        resp = http_pool.urlopen_unary(req, timeout)
        raw = resp.read()
        status = int(getattr(resp, "status", 200) or 200)
    except urllib.error.HTTPError as exc:
        resp = exc
        raw = exc.read()
        status = int(exc.code)
    except Exception:  # noqa: BLE001 - refused/dns/timeout
        return 0, {}
    finally:
        if resp is not None:
            try:
                resp.close()
            except Exception:  # noqa: BLE001
                pass
    try:
        out = json.loads(raw.decode("utf-8") or "{}")
    except (UnicodeDecodeError, json.JSONDecodeError):
        out = {}
    return status, out if isinstance(out, dict) else {}


def _connected_hub_row() -> tuple[str, dict] | tuple[None, None]:
    rows = _hub_rows()
    if not rows:
        return None, None
    rt = _runtime()
    if rt is not None:
        for hub_id, row in rows.items():
            try:
                if rt.client_connected(hub_id):
                    return hub_id, row
            except Exception:  # noqa: BLE001
                pass
    hub_id = next(iter(rows))
    return hub_id, rows[hub_id]


def _channel_connected(hub_id: str) -> bool:
    """Live SSE channel to ``hub_id`` in this process' SyncRuntime."""
    rt = _runtime()
    if rt is None:
        return False
    try:
        return bool(rt.client_connected(hub_id))
    except Exception:  # noqa: BLE001
        return False


def _host_row_clean(raw: dict, *, default_role: str = "host") -> dict:
    row = dict(raw or {})
    device_id = str(row.get("device_id") or row.get("id")
                    or row.get("host_id") or "")
    host_id = str(row.get("host_id") or "")
    online = bool(row.get("online") or row.get("connected"))
    row.update({
        "device_id": device_id,
        "host_id": host_id,
        "label": str(row.get("label") or row.get("host_label")
                    or row.get("name") or device_id or host_id),
        "role": str(row.get("role") or default_role),
        "online": online,
        "via": str(row.get("via") or "hub"),
        "last_seen": row.get("last_seen") or row.get("ts") or 0,
        "status": str(row.get("status")
                      or ("online" if online else "offline")),
        "leases": list(row.get("leases") or []),
    })
    return row


def _merge_host_row(hosts: list[dict], raw: dict) -> None:
    row = _host_row_clean(raw)
    key = row["device_id"] or row["host_id"]
    if not key:
        return
    for idx, prev in enumerate(hosts):
        if key not in (prev.get("device_id"), prev.get("host_id")):
            continue
        merged = dict(prev)
        for k, v in row.items():
            if k in ("online", "self"):
                merged[k] = bool(prev.get(k)) or bool(v)
            elif k == "leases":
                merged[k] = v or prev.get(k) or []
            elif v not in ("", None, [], {}) and (
                    k in ("status", "leases") or not prev.get(k)):
                merged[k] = v
        hosts[idx] = merged
        return
    hosts.append(row)


def _public_pending_collisions(rt, ws_id: str) -> list[dict]:
    """JSON-safe collision rows for management clients — never channel internals."""
    fn = getattr(rt, "pending_collisions", None) if rt is not None else None
    if not callable(fn):
        return []
    try:
        rows = fn(ws_id)
    except Exception:  # noqa: BLE001 - collision state must not break hosts map
        return []
    out: list[dict] = []
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        hub = str(row.get("hub") or "").strip()
        if not hub:
            continue
        frame = row.get("frame") if isinstance(row.get("frame"), dict) else {}
        clean: dict = {"hub": hub, "ws": str(row.get("ws") or ws_id)}
        for key in ("label", "owner", "origin_host_id"):
            value = str(frame.get(key) or "").strip()
            if value:
                clean[key] = value[:200]
        hosts = frame.get("sync_hosts")
        if isinstance(hosts, (list, tuple)):
            clean["sync_hosts"] = [str(h)[:200] for h in hosts if str(h or "").strip()]
        for key in ("seq", "stored_at"):
            value = row.get(key) if key == "stored_at" else frame.get(key)
            if isinstance(value, (int, float)) and value >= 0:
                clean[key] = value
        out.append(clean)
    return out


def spoke_hosts(ws_id: str) -> dict | None:
    """Spoke-side hosts map relayed from the paired hub.

    None means transport failure. Workspace 403/404 rows are admission or
    provisioning states, never hub-offline evidence.
    """
    rows = _hub_rows()
    if not rows:
        return None
    hub_id, row = _connected_hub_row()
    if not hub_id or not row:
        return None
    from agents_relay.channel_client import hub_token
    from agents_workspace import Host

    token = hub_token(hub_id)
    own_device_id = str(row.get("device_id") or "")
    hub_url = str(row.get("hub_url") or "").rstrip("/")
    if not hub_url:
        return None
    peers_degraded = False
    status, peers_payload = _http_json(
        f"{hub_url}/v1/hub/peers", token=token,
        device_id=own_device_id, timeout=5.0)
    if status == 0:
        return None
    synthesized = False
    if status != 200:
        log.warning("spoke_hosts %s: /v1/hub/peers returned %s",
                    hub_id, status)
    if status == 404:
        health, _ = _http_json(
            f"{hub_url}/health", token=token,
            device_id=own_device_id, timeout=5.0)
        if health != 200:
            return None
        peers_payload = {}
        synthesized = True
    elif status != 200:
        # A live SSE channel proves the hub link is up — an edge-proxy
        # refusal (403/502/503) on the management plane must not paint
        # the workspace red. Degrade to the synthesized self+hub map
        # instead of reporting hub-offline (klanker#183).
        if not _channel_connected(hub_id):
            return None
        peers_payload = {}
        synthesized = True
        peers_degraded = True

    host = Host.from_env()
    local_host_id = str(host.host_id() or "")
    label_fn = getattr(host, "host_label", None)
    local_label = str(label_fn() if callable(label_fn) else "") \
        or local_host_id or own_device_id

    raw_rows: list[dict] = []
    for key in ("peers", "hosts", "devices"):
        val = peers_payload.get(key)
        if isinstance(val, list):
            raw_rows.extend(r for r in val if isinstance(r, dict))
    if isinstance(peers_payload.get("self"), dict):
        raw_rows.append(peers_payload["self"])

    hosts: list[dict] = []
    _merge_host_row(hosts, {
        "device_id": hub_id, "host_id": hub_id,
        "label": str(row.get("hub_label") or row.get("label") or hub_id), "role": "hub",
        "online": True, "via": "hub", "status": "online"})
    for raw in raw_rows:
        role = str(raw.get("role") or "host").lower()
        if role in ("host", "hub", "owner", "default", ""):
            _merge_host_row(hosts, raw)

    sync_policy = "local"
    owner = ""
    default_host = ""
    try:
        ws = host.workspace(ws_id) if ws_id else host.select_workspace()
        sync_policy = str(getattr(ws, "sync_policy", "local")
                          or "local").strip().lower()
        owner = str((getattr(ws, "execution", None) or {}).get("owner") or "")
        default_host = str(getattr(ws, "default_host", "") or "")
    except Exception:  # noqa: BLE001
        pass
    sync_rejected = False
    sync_error = ""
    if ws_id and sync_policy != "local":
        st, ws_payload = _http_json(
            f"{hub_url}/v1/workspaces/{urllib.parse.quote(ws_id)}/hosts",
            token=token, device_id=own_device_id, timeout=5.0)
        if st == 200:
            sync_policy = str(ws_payload.get("sync_policy") or sync_policy)
            owner = str(ws_payload.get("owner") or owner)
            default_host = str(ws_payload.get("default_host") or default_host)
            for raw in ws_payload.get("hosts") or []:
                if isinstance(raw, dict):
                    _merge_host_row(hosts, raw)
        elif st in (403, 409):
            error_name = str((ws_payload or {}).get("error") or "") if isinstance(ws_payload, dict) else ""
            collision = st == 409 or error_name in ("workspace_id_collision", "collision")
            if collision:
                sync_rejected = True
                sync_error = (
                    f"Hub reported a workspace ID collision for '{ws_id}'."
                )
                hosts = [h for h in hosts if h.get("role") != "hub"]
            else:
                # Fresh owner-fleet admission is control-plane atomic but the
                # legacy workspace.json projection can still lag behind it.
                # That convergence state is bootstrapping, not a share collision.
                sync_error = ""
                for rt in (_runtime(), _user_runtime()):
                    if rt is not None:
                        try:
                            rt.notify()
                        except Exception:  # noqa: BLE001
                            pass

    self_row = None
    rest: list[dict] = []
    for h in hosts:
        is_self = bool(
            (own_device_id and h.get("device_id") == own_device_id)
            or (local_host_id and h.get("host_id") == local_host_id)
            or (local_host_id and h.get("device_id") == local_host_id))
        if not is_self:
            rest.append(h)
        elif self_row is None:
            self_row = dict(h)
        else:
            for k, v in h.items():
                if k in ("online", "self"):
                    self_row[k] = bool(self_row.get(k)) or bool(v)
                elif v not in ("", None, [], {}) and not self_row.get(k):
                    self_row[k] = v
    if self_row is None:
        self_row = {"device_id": own_device_id or local_host_id,
                    "host_id": local_host_id, "label": local_label,
                    "role": "host", "leases": []}
    self_row.update({
        "device_id": str(self_row.get("device_id") or own_device_id
                         or local_host_id),
        "host_id": str(self_row.get("host_id") or local_host_id),
        "label": str(self_row.get("label") or local_label),
        "role": str(self_row.get("role") or "host"),
        "self": True, "online": True, "via": "local",
        "status": "online"})
    pending_collisions = _public_pending_collisions(_runtime(), ws_id)
    sync_state = "local" if sync_policy == "local" else "offline"
    try:
        rt = _runtime()
        states = rt.workspace_states() if rt is not None else {}
        sync_state = str((states.get(ws_id) or {}).get("state") or sync_state)
    except Exception:  # noqa: BLE001 - live telemetry is additive
        pass
    if sync_policy != "local" and not sync_rejected and sync_state == "offline"             and _channel_connected(hub_id):
        sync_state = "bootstrapping"
    out = {"ok": True, "workspace": ws_id, "sync_policy": sync_policy,
           "owner": owner, "default_host": default_host,
           "hub_offline": False, "self_device_id": own_device_id,
           "hosts": [self_row, *rest],
           "peers_synthesized": synthesized,
           "peers_degraded": peers_degraded,
           "pending_collisions": pending_collisions,
           "sync_state": sync_state}
    if sync_rejected:
        out["sync_rejected"] = True
        out["sync_error"] = sync_error
    return out


def hub_links() -> dict:
    """GET /v1/hub/links — public row metadata + live attach state.

    The owner-link fields are evidence state, never a write: unmarked legacy
    rows stay ambiguous until the operator explicitly repairs them with
    ``klanker hub mark-owner <hub>`` or redeems a fresh link.
    """
    from .usersync import owner_link_state

    rt = _runtime()
    links = []
    legacy_hubs: list[str] = []
    for hub_id, raw in sorted(_hub_rows().items()):
        row = raw if isinstance(raw, dict) else {}
        state = owner_link_state(row)
        legacy = state == "legacy"
        if legacy:
            legacy_hubs.append(hub_id)
        status = (rt.client_status(hub_id) if rt is not None
                  else {"connected": False, "revoked": False,
                        "last_error": ""})
        marker = row.get("owner_link")
        links.append({
            "hub_id": hub_id,
            "hub_url": str(row.get("hub_url") or ""),
            "device_id": str(row.get("device_id") or ""),
            "label": str(row.get("label") or ""),
            "connected_at": int(row.get("connected_at") or 0),
            "connected": bool(status.get("connected")),
            "revoked": bool(status.get("revoked")),
            "last_error": str(status.get("last_error") or ""),
            "owner_link": marker if isinstance(marker, bool) else None,
            "owner_link_state": state,
            "needs_owner_link_assertion": legacy,
        })
    return {
        "links": links,
        "legacy_owner_links": legacy_hubs,
        "owner_link_nudge": {
            "needed": bool(legacy_hubs),
            "count": len(legacy_hubs),
            "hubs": legacy_hubs,
            "command": "klanker hub mark-owner <hub>",
        },
    }


def hub_mark_owner(hub_id: str) -> dict:
    """Explicitly assert one legacy hub link as an owner-fleet pairing.

    This is deliberately narrow: the command exists because pre-marker rows
    are unknowable post hoc, not because credential kind is negotiable. A row
    already marked ``owner_link: false`` is redeem-time proof of a non-owner
    credential and is never rewritten; only missing/malformed markers
    may be asserted by the operator.
    """
    from .usersync import owner_link_state

    hub_id = str(hub_id or "").strip()
    if not hub_id:
        return {"ok": False, "error": "hub id is required", "status": 400}
    rows = _hub_rows()
    row = rows.get(hub_id)
    if not isinstance(row, dict):
        return {"ok": False, "error": f"unknown hub: {hub_id}", "status": 404}
    if row.get("owner_link") is False:
        return {
            "ok": False,
            "error": (
                f"hub {hub_id} is marked as a non-owner credential; "
                "refusing to assert owner_link"
            ),
            "status": 409,
            "hub_id": hub_id,
        }
    if owner_link_state(row) == "owner":
        return {
            "ok": True,
            "hub_id": hub_id,
            "device_id": str(row.get("device_id") or ""),
            "owner_link": True,
            "changed": False,
        }
    row["owner_link"] = True
    try:
        _write_hub_rows(rows)
    except OSError as exc:
        return {"ok": False, "error": f"hubs.json write failed: {exc}",
                "status": 500}
    return {
        "ok": True,
        "hub_id": hub_id,
        "device_id": str(row.get("device_id") or ""),
        "owner_link": True,
        "changed": True,
    }


def _parse_connect(body: dict) -> tuple[str, str]:
    """(hub_url, code) from a pair URL or bare url+code fields.

    Fragment shapes minted by pairing.py: ``#pair=<code>`` and
    ``#kind=remote&pair=<code>``."""
    url = str(body.get("url") or "").strip().rstrip("/")
    code = str(body.get("code") or body.get("token") or "").strip()
    frag = urllib.parse.urlparse(url).fragment
    if frag:
        params = urllib.parse.parse_qs(frag, keep_blank_values=True)
        pair = str((params.get("pair") or [""])[0])
        if pair:
            code = pair
            url = url.split("#", 1)[0].rstrip("/")
    if not url or not url.startswith(("http://", "https://")):
        return "", ""
    if not _CODE_RE.match(code):
        return url, ""
    return url, code


def hub_connect(body: dict) -> dict:
    """POST /v1/hub/connect — redeem + persist + truthful live-attach."""
    from agents_relay.channel_client import connect_hub

    url, code = _parse_connect(body)
    if not url or not code:
        return {"ok": False, "error": "need url + pair code",
                "status": 400}
    label = str(body.get("label") or "")
    hub_label = str(body.get("hub_label") or "")
    try:
        before_hub_file = _hub_file_bytes()
    except OSError as exc:
        return {"ok": False, "error": f"hubs.json snapshot failed before redeem: {exc}",
                "status": 500}
    before_tokens = _hub_token_snapshot()
    try:
        kwargs = {"label": label}
        try:
            if "hub_label" in inspect.signature(connect_hub).parameters:
                kwargs["hub_label"] = hub_label
        except (TypeError, ValueError):
            pass
        row = connect_hub(url, code, **kwargs)
        if hub_label and "hub_label" not in kwargs:
            # Older agents-relay conflated the device label with the stored
            # hub-row label. Correct the local display row after redeem; the
            # device label already crossed the wire in `label`.
            try:
                rows = _hub_rows()
                hub_id = str(row.get("hub_id") or "")
                if hub_id in rows:
                    rows[hub_id]["label"] = hub_label
                    _write_hub_rows(rows)
            except Exception:  # noqa: BLE001
                pass
    except Exception as exc:  # noqa: BLE001
        rollback_error = ""
        rolled_back = False
        try:
            after_hub_file = _hub_file_bytes()
            if after_hub_file != before_hub_file:
                try:
                    _restore_hub_file_bytes(before_hub_file)
                    rolled_back = True
                except Exception as rollback_exc:  # noqa: BLE001
                    rollback_error = str(rollback_exc)
        except Exception as rollback_exc:  # noqa: BLE001
            rollback_error = str(rollback_exc)
        try:
            tokens_restored, token_errors = _restore_hub_token_snapshot(before_tokens)
            rolled_back = rolled_back or tokens_restored
            if token_errors:
                detail = "; ".join(token_errors)
                rollback_error = f"{rollback_error}; {detail}" if rollback_error else detail
        except Exception as rollback_exc:  # noqa: BLE001
            detail = str(rollback_exc)
            rollback_error = f"{rollback_error}; {detail}" if rollback_error else detail
        out = {"ok": False,
               "error": f"redeem failed: {exc}", "status": 502,
               "rolled_back": rolled_back}
        if rollback_error:
            out["rollback_error"] = rollback_error
        return out
    hub_id = str(row.get("hub_id") or "")
    warnings: list[str] = []
    if hub_id:
        # Pairing only mints owner-fleet host credentials. Persist that
        # credential kind on the link row so user-plane sync can trust it;
        # legacy rows without the marker remain ambiguous until repaired.
        try:
            rows = _hub_rows()
            if hub_id in rows:
                rows[hub_id]["owner_link"] = True
                _write_hub_rows(rows)
        except Exception as exc:  # noqa: BLE001
            warnings.append(f"owner_link marker write failed: {exc}")
            log.warning("hub %s owner_link marker write failed: %s",
                        hub_id, exc)
    rt = _runtime()
    attach_error = ""
    if rt is not None:
        try:
            rt._attach_new_hubs()  # immediate attach, not next-tick
        except Exception as exc:  # noqa: BLE001 - persisted link is still truthful success
            attach_error = str(exc)
            log.warning("hub %s immediate attach failed: %s", hub_id, exc)
    try:
        connected = bool(
            rt is not None and rt.client_connected(str(row.get("hub_id") or "")))
    except Exception as exc:  # noqa: BLE001
        connected = False
        warnings.append(f"connected-state probe failed: {exc}")
    out = {"ok": True, "hub_id": row.get("hub_id"),
           "device_id": row.get("device_id"),
           "reused": bool(row.get("reused")),
           "connected": connected}
    if hub_id and not bool(body.get("no_auto_flip")):
        local_adv = str(body.get("local_advertised_url") or "").strip().rstrip("/")
        if local_adv:
            try:
                from agents_workspace import Host

                from .hub_topology import is_reachable_url
                from .ownership import merge_user_machine, owner_uid

                if is_reachable_url(local_adv):
                    _h = Host.from_env()
                    _uid = owner_uid(_h, create=False)
                    _hid = str(_h.host_id() or "")
                    if _uid and _hid:
                        merge_user_machine(_h, _uid, _hid, advertised_url=local_adv, node=_hid)
            except Exception:  # noqa: BLE001 - best-effort persistence
                pass
        flip = _maybe_auto_flip_hub(
            remote_url=url,
            remote_hub_id=hub_id,
            local_advertised_url=local_adv,
        )
        if isinstance(flip, dict):
            if flip.get("role_flipped"):
                out["role_flipped"] = True
                out["hub_host_id"] = str(flip.get("hub_host_id") or "")
                out["hub_elected"] = "local"
            elif flip.get("warning"):
                warnings.append(str(flip["warning"]))
    if attach_error:
        out["attach_error"] = attach_error
    if warnings:
        out["warnings"] = warnings
    return out


_HANDLED_HUB_TRANSFERS_LOCK = threading.Lock()
_HANDLED_HUB_TRANSFERS: set[str] = set()
_HUB_TRANSFER_WAIT_SEC = 5.0


def hub_profile_payload(host=None, *, advertised_url: str = "", bind_host: str = "") -> dict:
    """Return this host's server/desktop hub-election profile."""
    from agents_workspace import Host

    from .hub_topology import detect_host_kind
    from .ownership import _host_serves_inbound_hub, owner_uid, project_user_fleet

    host_obj = host or Host.from_env()
    hid = str(host_obj.host_id() or "")
    label_fn = getattr(host_obj, "host_label", None)
    hlbl = str(label_fn() if callable(label_fn) else "") or hid
    profile = detect_host_kind(
        host_obj,
        advertised_url=advertised_url,
        bind_host=bind_host,
    )
    is_hub = bool(_host_serves_inbound_hub(host_obj))
    has_server_hub = bool(is_hub and profile.get("is_server"))
    uid = owner_uid(host_obj, create=False)
    if uid and not has_server_hub:
        # Fleet rows are machine inventory, not proof that this relay is an
        # active inbound hub. A remote canonical server hub may inhibit a
        # local flip; folded reset spellings and the local machine never do.
        for row in project_user_fleet(host_obj, uid, strict=True).get("execution_targets") or []:
            if str(row.get("host_id") or "") == hid or row.get("execution_alias_of"):
                continue
            if str(row.get("status") or "active") == "active" \
                    and (row.get("is_hub") or row.get("role") == "hub") \
                    and str(row.get("host_kind") or "") == "server":
                has_server_hub = True
                break
    return {
        "ok": True,
        "host_id": hid,
        "host_label": hlbl,
        "host_kind": profile["host_kind"],
        "is_server": bool(profile["is_server"]),
        "hub_score": int(profile["hub_score"]),
        "advertised_url": str(profile["advertised_url"] or ""),
        "reasons": list(profile.get("reasons") or []),
        "is_hub": is_hub,
        "has_server_hub": has_server_hub,
    }


def _emit_devices_changed(payload: dict | None = None) -> None:
    try:
        from agents_relay import events as _events

        _events.emit_event("devices.changed", dict(payload or {"source": "api"}))
    except Exception:  # noqa: BLE001 - event bus is additive
        pass


def _wake_sync_runtimes() -> None:
    for getter in (_runtime, _user_runtime):
        rt = getter()
        if rt is not None:
            try:
                rt.notify()
            except Exception:  # noqa: BLE001
                pass


def _maybe_auto_flip_hub(
    *,
    remote_url: str,
    remote_hub_id: str,
    local_advertised_url: str = "",
) -> dict | None:
    """When a server connects outbound to a desktop/PC, automatically flip so the server becomes hub."""
    from agents_relay import pairing
    from agents_relay.channel_client import hub_token
    from agents_workspace import Host

    from .hub_topology import is_reachable_url, should_flip_hub_to_local
    from .ownership import owner_uid, set_user_machine_hub_role

    host = Host.from_env()
    local_profile = hub_profile_payload(host, advertised_url=local_advertised_url)
    local_url = str(local_profile.get("advertised_url") or "").strip().rstrip("/")
    if not local_profile.get("is_server") or not is_reachable_url(local_url):
        return None
    token = hub_token(remote_hub_id)
    if not token:
        return None
    st, remote_profile = _http_json(
        f"{remote_url.rstrip('/')}/v1/klanker/hub/profile",
        token=token,
        timeout=5.0,
    )
    if st != 200 or not isinstance(remote_profile, dict):
        return None
    if not should_flip_hub_to_local(local_profile, remote_profile):
        return None

    own_hid = str(local_profile.get("host_id") or "")
    own_label = str(local_profile.get("host_label") or own_hid)
    try:
        pair_data = pairing.create_pair(
            mode="remote",
            ttl_sec=60,
            host_id=own_hid,
            base_url=local_url,
        )
    except Exception as exc:  # noqa: BLE001
        return {"warning": f"auto hub election pair mint failed: {exc}"}
    code = str(pair_data.get("token") or pair_data.get("code") or "").strip()
    if not code:
        return {"warning": "auto hub election pair mint returned empty code"}

    adopt_status, adopt_body = _http_json(
        f"{remote_url.rstrip('/')}/v1/klanker/hub/adopt",
        token=token,
        method="POST",
        body={
            "hub_url": local_url,
            "code": code,
            "hub_label": own_label,
            "switch_hub": True,
        },
        timeout=15.0,
    )
    if adopt_status != 200 or not isinstance(adopt_body, dict) or not adopt_body.get("ok"):
        detail = str((adopt_body or {}).get("error") or f"HTTP {adopt_status}")
        return {"warning": f"server could not take over as hub ({detail}); kept existing link"}

    hub_disconnect(remote_hub_id)
    uid = owner_uid(host, create=False)
    if uid and own_hid:
        try:
            set_user_machine_hub_role(host, uid, own_hid, node=own_hid)
        except Exception:  # noqa: BLE001
            pass
    _wake_sync_runtimes()
    _emit_devices_changed({"source": "auto-hub-flip", "hub_host_id": own_hid})
    return {"role_flipped": True, "hub_host_id": own_hid}


def _is_active_owner_device_caller(host, device_id: str) -> bool:
    did = str(device_id or "").strip()
    if not did:
        return False
    from .ownership import owner_uid, read_user_devices_with_machines

    uid = owner_uid(host, create=False)
    if not uid:
        try:
            from agents_relay.devices import load_devices

            meta = (load_devices() or {}).get(did)
            return isinstance(meta, dict) and str(meta.get("role") or "") == "host"
        except Exception:  # noqa: BLE001
            return False
    rows = read_user_devices_with_machines(host, uid, strict=False)
    for row in rows:
        if str(row.get("device_id") or "") == did:
            return str(row.get("status") or "active") == "active" and not row.get("dismissed")
    try:
        from agents_relay.devices import load_devices

        meta = (load_devices() or {}).get(did)
        return isinstance(meta, dict) and str(meta.get("role") or "") == "host"
    except Exception:  # noqa: BLE001
        return False


def hub_adopt(
    body: dict,
    *,
    caller_device_id: str = "",
    caller_role: str = "",
    is_operator: bool = False,
) -> dict:
    """POST /v1/klanker/hub/adopt — switch this host to connect outbound to a new hub."""
    from agents_workspace import Host

    from .ownership import (
        owner_uid,
        remove_transport_credential_only,
        set_user_machine_hub_role,
    )

    host = Host.from_env()
    if not is_operator:
        if str(caller_role or "").lower() != "host" or not _is_active_owner_device_caller(host, caller_device_id):
            return {"ok": False, "error": "owner host authorization required", "status": 403}

    hub_url = str((body or {}).get("hub_url") or (body or {}).get("url") or "").strip().rstrip("/")
    code = str((body or {}).get("code") or (body or {}).get("token") or "").strip()
    hub_label = str((body or {}).get("hub_label") or "").strip()
    if not hub_url or not code:
        return {"ok": False, "error": "hub_url and code are required", "status": 400}

    previous_links = list(_hub_rows().keys())
    res = hub_connect({
        "url": hub_url,
        "code": code,
        "hub_label": hub_label,
        "no_auto_flip": True,
    })
    if not res.get("ok"):
        return res

    new_hub_id = str(res.get("hub_id") or "").strip()
    own_hid = str(host.host_id() or "").strip()
    if new_hub_id and own_hid and new_hub_id == own_hid:
        hub_disconnect(new_hub_id)
        return {"ok": False, "error": "cannot adopt self as hub", "status": 400}

    to_drop: set[str] = set()
    if caller_device_id:
        to_drop.add(caller_device_id)
    if new_hub_id:
        try:
            from agents_relay.devices import load_devices

            for did, meta in (load_devices() or {}).items():
                if isinstance(meta, dict) and str(meta.get("host_id") or "") == new_hub_id:
                    to_drop.add(str(did))
        except Exception:  # noqa: BLE001
            pass
    for did in sorted(to_drop):
        remove_transport_credential_only(did)

    if bool((body or {}).get("switch_hub")):
        from .usersync import owner_link_state

        rows = _hub_rows()
        for old_hid in previous_links:
            if old_hid != new_hub_id and owner_link_state(rows.get(old_hid) or {}) == "owner":
                hub_disconnect(old_hid)

    uid = owner_uid(host, create=False)
    if uid and new_hub_id:
        try:
            set_user_machine_hub_role(host, uid, new_hub_id, node=own_hid or "local")
        except Exception:  # noqa: BLE001
            pass
    _wake_sync_runtimes()
    _emit_devices_changed({"source": "hub-adopt", "hub_host_id": new_hub_id})
    return {
        "ok": True,
        "adopted": True,
        "hub_id": new_hub_id,
        "device_id": res.get("device_id") or "",
        "connected": bool(res.get("connected")),
    }


def promote_self_to_hub(
    host=None,
    *,
    advertised_url: str = "",
    hub_id_filter: str = "",
    allow_loopback: bool = False,
) -> dict:
    """Promote THIS host to become the fleet hub by having existing owner hubs adopt us."""
    from agents_relay import pairing
    from agents_relay.channel_client import hub_token
    from agents_workspace import Host

    from .hub_topology import is_reachable_url
    from .ownership import clear_hub_transfer, owner_uid, set_user_machine_hub_role
    from .usersync import owner_link_state

    host_obj = host or Host.from_env()
    own_hid = str(host_obj.host_id() or "").strip()
    label_fn = getattr(host_obj, "host_label", None)
    own_label = str(label_fn() if callable(label_fn) else "") or own_hid
    profile = hub_profile_payload(host_obj, advertised_url=advertised_url)
    target_url = str(profile.get("advertised_url") or "").strip().rstrip("/")
    if not target_url or (not allow_loopback and not is_reachable_url(target_url)):
        return {
            "ok": False,
            "error": "This device has no reachable network address to act as hub. Enable LAN or configure a public URL first.",
            "status": 400,
        }

    owner_links: list[tuple[str, dict]] = []
    for hid, row in sorted(_hub_rows().items()):
        if not isinstance(row, dict):
            continue
        if hub_id_filter and hid != hub_id_filter:
            continue
        if owner_link_state(row) != "owner":
            continue
        owner_links.append((hid, row))

    adopted_peers: list[str] = []
    for old_hid, row in owner_links:
        old_url = str(row.get("hub_url") or "").strip().rstrip("/")
        token = hub_token(old_hid)
        if not old_url or not token:
            continue
        pair_data = pairing.create_pair(
            mode="remote",
            ttl_sec=60,
            host_id=own_hid,
            base_url=target_url,
        )
        code = str(pair_data.get("token") or pair_data.get("code") or "").strip()
        if not code:
            return {"ok": False, "error": "failed to mint hub switch pair code", "status": 500}
        st, resp = _http_json(
            f"{old_url}/v1/klanker/hub/adopt",
            token=token,
            method="POST",
            body={
                "hub_url": target_url,
                "code": code,
                "hub_label": own_label,
                "switch_hub": True,
            },
            timeout=15.0,
        )
        if st != 200 or not isinstance(resp, dict) or not resp.get("ok"):
            detail = str((resp or {}).get("error") or f"HTTP {st}")
            return {
                "ok": False,
                "error": f"hub switch refused by {row.get('label') or old_hid}: {detail}",
                "status": 502,
            }
        hub_disconnect(old_hid)
        adopted_peers.append(old_hid)

    uid = owner_uid(host_obj, create=False)
    if uid and own_hid:
        set_user_machine_hub_role(host_obj, uid, own_hid, node=own_hid)
        clear_hub_transfer(host_obj, uid, own_hid, node=own_hid)
    _wake_sync_runtimes()
    _emit_devices_changed({"source": "hub-switch", "hub_host_id": own_hid})
    return {
        "ok": True,
        "hub_host_id": own_hid,
        "switched": True,
        "adopted_peers": adopted_peers,
    }


def schedule_incoming_hub_transfer(transfer: dict) -> bool:
    """Execute one replicated owner-plane hub-transfer request asynchronously."""
    if not isinstance(transfer, dict):
        return False
    nonce = str(transfer.get("nonce") or "").strip()
    target = str(transfer.get("target_host_id") or "").strip()
    if not nonce or not target:
        return False
    req_at = str(transfer.get("requested_at") or "").strip()
    if req_at:
        try:
            from datetime import datetime, timezone

            dt = datetime.fromisoformat(req_at.replace("Z", "+00:00"))
            age = (datetime.now(timezone.utc) - dt).total_seconds()
            if age > 120:
                return False
        except Exception:  # noqa: BLE001
            pass
    with _HANDLED_HUB_TRANSFERS_LOCK:
        if nonce in _HANDLED_HUB_TRANSFERS:
            return False
        _HANDLED_HUB_TRANSFERS.add(nonce)

    def _run() -> None:
        try:
            res = promote_self_to_hub(
                advertised_url=str(transfer.get("target_url") or ""),
                hub_id_filter=str(transfer.get("from_host_id") or ""),
            )
            if not res.get("ok"):
                log.warning("incoming hub transfer %s failed: %s", nonce, res.get("error"))
        except Exception as exc:  # noqa: BLE001
            log.warning("incoming hub transfer %s error: %s", nonce, exc)

    t = threading.Thread(target=_run, name=f"klanker-hub-transfer-{nonce[:8]}", daemon=True)
    t.start()
    return True


def hub_disconnect(hub_id: str) -> dict:
    """DELETE /v1/hub/links/<id> — retire client, row, and token."""
    from agents_relay.channel_client import disconnect_hub

    rt = _runtime()
    if rt is not None:
        rt.detach_client(hub_id)
    user_rt = _user_runtime()
    if user_rt is not None:
        user_rt.detach_client(hub_id)
    if not disconnect_hub(hub_id):
        return {"ok": False, "error": "unknown hub", "status": 404}
    _emit_devices_changed({"source": "hub-disconnect", "hub_id": hub_id})
    return {"ok": True, "hub_id": hub_id}


def session_host_switch(ws_id: str, session_id: str, new_host: str,
                        *, force: bool = False) -> dict:
    """POST /v1/workspaces/<ws>/sessions/<sid>/host.

    ``new_host`` may be ``self``: the serve answering this request.
    """
    from agents_store.db import connect
    from agents_workspace import Host

    from .remote_dispatch import _host_path_for
    from .session import (remove_worktree, session_view,
                          switch_host)

    host = Host.from_env()
    try:
        if not host.workspace_exists(ws_id):
            return {"error": "unknown workspace", "status": 404}
        ws = host.workspace(ws_id)
    except Exception:  # noqa: BLE001
        return {"error": "unknown workspace", "status": 404}
    if new_host == "self":
        from .remote_dispatch import _lease_holder

        new_host = _lease_holder()
    conn = None
    try:
        conn = connect(ws.dir / "store.db", check_same_thread=False)
        view = session_view(conn, session_id)
        old = str(view.get("host") or "")
        if old == new_host:
            return {"session": session_id, "host": new_host,
                    "unchanged": True}
        slug = str(view.get("repo") or "").split(":", 1)[0]
        checkout = _host_path_for(ws, slug) if slug else None
        res = switch_host(
            conn, session_id, new_host, repo=checkout,
            old_host=old, ws_id=ws.id, force=force)
        if not res.get("bound"):
            return {"error": res.get("error"),
                    "status": int(res.get("status") or 409),
                    "holder": res.get("holder", "")}
        if checkout is not None and res.get("checkpoint") \
                and not res["checkpoint"].get("unpushed"):
            remove_worktree(checkout, session_id)
        return {"session": session_id, "host": res.get("host", new_host),
                "checkpoint": res.get("checkpoint")}
    finally:
        if conn is not None:
            conn.close()


def ws_policy_changed(ws_id: str) -> None:
    """PATCH /v1/workspaces policy write -> reconcile immediately.

    On a spoke, flipping a workspace out of local mode must also stamp the
    channel owner/member identity in the same management turn — otherwise
    reconciliation emits an ownerless announce the hub correctly refuses.
    """
    try:
        rows = _hub_rows()
        if rows:
            from agents_workspace import Host

            host = Host.from_env()
            ws = host.workspace(ws_id)
            policy = str(getattr(ws, "sync_policy", "local")
                         or "local").strip().lower()
            if policy != "local":
                _hid, hub_row = _connected_hub_row()
                own = str((hub_row or {}).get("device_id") or "")
                ex = dict(getattr(ws, "execution", None) or {})
                owner = str(ex.get("owner") or "")
                members = set(getattr(ws, "sync_hosts", None) or ())
                changed = False
                if own and owner in ("", str(host.host_id() or "")):
                    ex["owner"] = own
                    changed = True
                if own and own not in members:
                    members.add(own)
                    changed = True
                if changed:
                    host.update_workspace(
                        ws_id, sync_hosts=sorted(members), execution=ex)
    except Exception as exc:  # noqa: BLE001
        log.warning("ws %s ownership normalize failed: %s", ws_id, exc)
    rt = _runtime()
    if rt is None:
        return
    try:
        rt._reconcile_shares()
    except Exception as exc:  # noqa: BLE001
        log.warning("share reconcile after policy change failed: %s",
                    exc)


def workspace_adopt(ws_id: str, body: dict | None = None) -> dict:
    """Apply a persisted ws-share collision on explicit operator command."""
    rt = _runtime()
    if rt is None:
        return {"ok": False, "error": "sync runtime unavailable",
                "status": 503}
    hub_id = str((body or {}).get("hub") or "")
    if rt.adopt_pending_collision(ws_id, hub_id):
        return {"ok": True, "workspace": ws_id, "adopted": True}
    pending = rt.pending_collisions(ws_id)
    if pending:
        return {"ok": False, "workspace": ws_id,
                "error": "pending collision exists but its hub link is not attached",
                "status": 409}
    return {"ok": False, "workspace": ws_id,
            "error": "no pending collision", "status": 404}


# --- ``/v1/klanker/*`` dashboard surface -------------------------------------
#
# ``klanker serve`` runs the agents-relay HTTP adapter in-process;
# ``install()`` wraps ``TurnHandler`` so the dashboard manages skills,
# routines and memory over the same origin and auth, not only through
# chat turns. ``/v1/hub/*`` and session-switch hooks above are wired
# through the adapter's ``*_fn`` seams; these older routes keep the
# handler-subclass graft.

import shutil  # noqa: E402
from pathlib import Path  # noqa: E402
from typing import Any  # noqa: E402

from . import __version__  # noqa: E402

_PREFIX = "/v1/klanker"
_BID_RE = re.compile(r"^bg_[A-Za-z0-9_-]{1,64}$")
_SKILL_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,80}$")
_MAX_GIT_DIFF_BYTES = 128 * 1024
_MAX_MEMORY_WRITE_BYTES = 1_048_576
_MAX_SKILL_WRITE_BYTES = 524_288


def _resolve_ws(workspace: str):
    from agents_workspace import Host, Workspace

    if workspace:
        return Host.from_env().workspace(workspace)
    return Workspace.from_env()


_SECRET_VALUE_RE = re.compile(
    r"\b(api_key|token)\b(\s*[:=]\s*)([^\s,;]+)",
    re.IGNORECASE,
)
_AUTH_VALUE_RE = re.compile(
    r"\b(authorization)\b(\s*[:=]\s*)([^\r\n,;]+)",
    re.IGNORECASE,
)
_BEARER_RE = re.compile(r"\bBearer\s+\S+", re.IGNORECASE)
_SK_RE = re.compile(r"(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{8,}")


def _redact_diag_line(line: str) -> str:
    """Mask credential-shaped values in one diagnostics log line."""
    out = _BEARER_RE.sub("Bearer [REDACTED]", str(line))
    out = _SK_RE.sub("sk-[REDACTED]", out)
    out = _AUTH_VALUE_RE.sub(r"\1\2[REDACTED]", out)
    return _SECRET_VALUE_RE.sub(r"\1\2[REDACTED]", out)


def _read_serve_log_tail(max_lines: int = 200, max_bytes: int = 65536) -> list[str]:
    """Best-effort redacted tail of the local serve log."""
    try:
        max_lines = max(0, int(max_lines))
        max_bytes = max(1, int(max_bytes))
    except (TypeError, ValueError):
        max_lines, max_bytes = 200, 65536
    if max_lines == 0:
        return []
    try:
        from . import daemon

        path = daemon.serve_log_path()
        size = path.stat().st_size
        with path.open("rb") as fh:
            if size > max_bytes:
                fh.seek(max(0, size - max_bytes))
            raw = fh.read(max_bytes)
        truncated = size > max_bytes
        text = raw.decode("utf-8", errors="replace")
        lines = text.splitlines()
        if truncated and lines:
            lines = lines[1:]
        return [_redact_diag_line(line) for line in lines[-max_lines:]]
    except Exception:  # noqa: BLE001 - diagnostics export is best-effort
        return []


def _workspace_config_dict(ws: Any) -> dict:
    cfg = getattr(ws, "config", None)
    if isinstance(cfg, dict):
        return cfg
    try:
        path = Path(str(cfg)) if cfg else None
        if path is not None and path.is_file():
            data = json.loads(path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
    except Exception:  # noqa: BLE001 - malformed config must not break export
        pass
    return {}


def _workspace_surface_health(ws: Any) -> dict:
    try:
        from .surface import WORKSPACE_SURFACE, check_surface

        report = check_surface(ws.dir, WORKSPACE_SURFACE)
        return {
            "healthy": bool(report.get("ok")),
            "error_count": int(report.get("error_count") or 0),
            "warning_count": int(report.get("warning_count") or 0),
            "quarantined": list(report.get("quarantined") or []),
            "issues": list(report.get("issues") or [])[:20],
        }
    except Exception as exc:  # noqa: BLE001 - report unavailable, loudly unhealthy
        return {
            "healthy": False,
            "error_count": 1,
            "warning_count": 0,
            "quarantined": [],
            "issues": [{"severity": "error", "message": f"surface health unavailable: {exc}"}],
        }


def _workspace_diag_meta(ws: Any) -> dict:
    cfg = _workspace_config_dict(ws)
    workdir = getattr(ws, "workdir", "") or cfg.get("workdir", "")
    workdir_name = ""
    if workdir:
        try:
            workdir_name = Path(str(workdir).rstrip("/\\")).name
        except Exception:  # noqa: BLE001
            workdir_name = ""
    workdir_lock = getattr(ws, "workdir_lock", cfg.get("workdir_lock", False))
    sync_policy = getattr(ws, "sync_policy", cfg.get("sync_policy", ""))
    return {
        "id": str(getattr(ws, "id", "") or ""),
        "workdir": workdir_name,
        "workdir_lock": bool(workdir_lock),
        "sync_policy": str(sync_policy or ""),
        "surface_health": _workspace_surface_health(ws),
    }


def _session_trace_events(ws: Any, session_id: str) -> list:
    if not session_id:
        return []
    try:
        from agents_traces.store import TraceStore

        from .session import validate_session_id

        sid = validate_session_id(session_id)
        events = TraceStore(ws.traces).get_events_for_session(sid)
        return list(events or [])[-200:]
    except Exception:  # noqa: BLE001 - unreadable traces export as an empty lane
        return []


def _session_artifact_rows(ws: Any) -> list[dict]:
    root = getattr(ws, "dir", None)
    if root is None:
        return []
    base = Path(root)
    artifact_dir = base / "out"
    if not artifact_dir.is_dir():
        artifact_dir = base / "artifacts"
    if not artifact_dir.is_dir():
        return []
    rows: list[dict] = []
    try:
        for item in sorted(artifact_dir.iterdir(), key=lambda p: p.name):
            if len(rows) >= 100:
                break
            try:
                if not item.is_file():
                    continue
                rows.append({"name": item.name, "bytes": int(item.stat().st_size)})
            except OSError:
                continue
    except OSError:
        return []
    return rows


def _diagnostics_export_payload(workspace_id: str, session_id: str = "", log_lines: int = 200) -> dict:
    """Assemble a privacy-conscious diagnostics bundle as JSON-safe data."""
    import platform
    import sys
    from datetime import datetime, timezone

    try:
        log_lines = max(20, min(500, int(log_lines)))
    except (TypeError, ValueError):
        log_lines = 200
    ws = _resolve_ws(workspace_id)

    try:
        sync = _sync_status_payload()
    except Exception:  # noqa: BLE001 - sync telemetry is additive
        sync = {}

    host_id = ""
    try:
        from agents_workspace import Host

        host_id = str(Host.from_env().host_id() or "")
    except Exception:  # noqa: BLE001
        pass
    try:
        import klanker as klanker_pkg

        klanker_version = str(getattr(klanker_pkg, "__version__", "") or "")
    except Exception:  # noqa: BLE001
        klanker_version = str(globals().get("__version__", "") or "")

    sid = str(session_id or "")
    return {
        "ok": True,
        "schema_version": 1,
        "exported_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "host": {
            "host_id": host_id,
            "platform": platform.platform(),
            "python_version": sys.version.split()[0],
            "klanker_version": klanker_version,
        },
        "workspace": _workspace_diag_meta(ws),
        "sync": sync,
        "session": {
            "id": sid,
            "trace_events": _session_trace_events(ws, sid),
            "artifacts": _session_artifact_rows(ws),
        },
        "logs": {"source": "serve.log", "lines": _read_serve_log_tail(log_lines)},
    }


def _safe_rel(root: Path, rel: str) -> Path | None:
    target = (root / rel).resolve()
    try:
        target.relative_to(root.resolve())
    except ValueError:
        return None
    return target


def _is_reparse_or_symlink(p: Path) -> bool:
    import os
    import stat

    try:
        st = os.lstat(p)
    except FileNotFoundError:
        return False
    except OSError:
        return True
    if stat.S_ISLNK(st.st_mode):
        return True
    attrs = getattr(st, "st_file_attributes", 0)
    return bool(attrs & 0x400)


def _safe_write_rel(root: Path, rel: str) -> tuple[Path | None, int, str]:
    """Confine a relative write/read path under ``root`` without symlink/reparse escape."""
    raw = (rel or "").strip().replace("\\", "/")
    if not raw or "\x00" in raw or "\n" in raw or "\r" in raw:
        return None, 400, "invalid path"
    if raw.startswith("/") or ":" in raw:
        return None, 403, "path escapes root"
    parts = [p for p in raw.split("/") if p]
    if not parts or any(p in (".", "..") for p in parts):
        return None, 403, "path escapes root"
    if root.exists() and _is_reparse_or_symlink(root):
        return None, 403, "symlink root denied"
    cur = root
    for seg in parts:
        cur = cur / seg
        if _is_reparse_or_symlink(cur):
            return None, 403, "symlink/reparse component denied"
    target = cur.resolve()
    try:
        target.relative_to(root.resolve())
    except ValueError:
        return None, 403, "path escapes root"
    return target, 200, ""


def _safe_source_write_rel(root: Path, rel: str) -> tuple[Path | None, int, str]:
    """Confine a source-file write/delete, reserving generated overlay roots."""
    from agents_workspace.fileoverlay import is_projection_part

    raw = (rel or "").strip().replace("\\", "/")
    first = raw.split("/", 1)[0]
    if is_projection_part(first):
        return None, 400, "projection is generated"
    return _safe_write_rel(root, rel)


def _write_text_atomic(target: Path, text: str) -> int:
    import os
    import tempfile

    data = text.encode("utf-8")
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".klanker_", suffix=".tmp", dir=str(target.parent))
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        os.replace(tmp_name, target)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return len(data)


def _readonly_error_status(exc: Exception) -> tuple[int, str]:
    msg = str(exc) or "file error"
    code = getattr(exc, "code", 1)
    if code == 2 or any(k in msg for k in ("not a file", "not a directory", "binary file", "invalid path", "invalid pattern", "empty pattern")):
        return 400, msg
    if any(k in msg for k in ("escapes", "permission denied")):
        return 403, msg
    if "not found" in msg:
        return 404, msg
    return 500, msg


def _git_utf8(repo: Path, *args: str, timeout: float = 15.0) -> tuple[int, str, str]:
    import os
    import subprocess

    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GIT_OPTIONAL_LOCKS"] = "0"  # looking must not get in the way of a working agent
    proc = subprocess.run(
        ["git", "-c", "core.quotepath=off", "-c", "diff.autoRefreshIndex=false", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        env=env,
        check=False,
    )
    return proc.returncode, proc.stdout or "", proc.stderr or ""


def _git_diff_bounded(repo: Path, rel_posix: str = "", paths: list[str] | None = None, *, new: bool = False) -> tuple[str, bool]:
    extra = ["--", *(f":(literal){p}" for p in paths)] if paths else ["--", rel_posix] if rel_posix else []
    rc_head, _, _ = _git_utf8(repo, "rev-parse", "--verify", "HEAD")
    cmd = ["diff", "--no-ext-diff", "--no-textconv"]
    if new and paths:
        # Git does not know the file yet: compare it with nothing.
        cmd.append("--no-index")
        extra = ["--", "/dev/null", paths[-1]]
        rc_head = 1
    if rc_head == 0:
        cmd.append("HEAD")
    cmd.extend(extra)
    rc, out, _ = _git_utf8(repo, *cmd)
    if rc != 0 and rc_head == 0 and not rel_posix:
        _, out, _ = _git_utf8(repo, "diff", "--no-ext-diff", "--no-textconv")
    # Files that were only touched come as a bare header, since looking does
    # not refresh the index.
    out = re.sub(r"(?m)^diff --git .*\n(?=diff --git |\Z)", "", out)
    raw_bytes = out.encode("utf-8", errors="replace")
    if len(raw_bytes) <= _MAX_GIT_DIFF_BYTES:
        return out, False
    clipped = raw_bytes[:_MAX_GIT_DIFF_BYTES].decode("utf-8", errors="ignore")
    return clipped, True


def _workspace_git_target(ws: Any) -> Path | None:
    wd = getattr(ws, "workdir", None)
    if not wd or not Path(wd).is_dir():
        return None
    cand = Path(wd).resolve()
    rc_git, _, _ = _git_utf8(cand, "rev-parse", "--is-inside-work-tree")
    return cand if rc_git == 0 else None


def _session_git_target(h: Any, session: str, workspace: str) -> tuple[Path | None, dict[str, Any], str] | None:
    """The folder a chat works in: its own worktree, else the workspace's."""
    from .session import InvalidSessionId, _bound_workdir, _inside_root, _resolved_root, session_view, validate_session_id

    try:
        sid = validate_session_id(session)
    except InvalidSessionId as exc:
        h.send_error(400, str(exc))
        return None
    ws = _resolve_ws(workspace)
    view: dict[str, Any] = {}
    bound = ""
    try:
        from agents_store import open_db

        if Path(ws.store_db).is_file():
            conn = open_db(ws.store_db)
            try:
                view = session_view(conn, sid)
                bound = _bound_workdir(conn, ws, sid)
            finally:
                conn.close()
    except Exception:
        view = {}
        bound = ""
    if bound and Path(bound).is_dir() and _inside_root(Path(bound), _resolved_root()):
        return Path(bound).resolve(), view, bound
    return _workspace_git_target(ws), view, ""


def _git_status_payload(
    target: Path | None,
    rel_file: str,
    *,
    view: dict[str, Any] | None = None,
    bound: str = "",
) -> tuple[dict[str, Any] | None, tuple[int, str] | None]:
    """The JSON payload behind ``/v1/klanker/git`` — shared with the abi/v1
    ``files.git`` provider so both surfaces emit the identical projection.
    Returns ``(payload, None)`` or ``(None, (status, message))``."""
    view = view or {}
    if target is None:
        return (
            {
                "ok": True,
                "is_git": False,
                "branch": str(view.get("branch") or ""),
                "repo": str(view.get("repo") or ""),
                "worktree": "",
                "dirty_files": [],
                "wip_unpushed": bool(view.get("wip_unpushed")),
                "diff": "",
                "diff_truncated": False,
            },
            None,
        )
    from .changes import changed_files, diff_target

    rel_posix = ""
    changed = diff_target(target, rel_file) if rel_file else None
    if rel_file and changed is None:
        from agents_terminal.readonly import ReadonlyError, resolve_path

        try:
            resolved_file = resolve_path(target, rel_file, follow_final=True)
            rel_posix = resolved_file.relative_to(target.resolve()).as_posix()
        except ReadonlyError as exc:
            return None, _readonly_error_status(exc)
        except ValueError:
            return None, (403, "path escapes git root")
    rc_b, branch_out, _ = _git_utf8(target, "rev-parse", "--abbrev-ref", "HEAD")
    branch = branch_out.strip() if rc_b == 0 else str(view.get("branch") or "")
    if changed is not None:
        diff_text, diff_truncated = _git_diff_bounded(changed[0], paths=changed[1], new=changed[2])
    else:
        diff_text, diff_truncated = _git_diff_bounded(target, rel_posix)
    return (
        {
            "ok": True,
            "is_git": True,
            "branch": branch,
            "repo": str(view.get("repo") or ""),
            "worktree": str(target) if bound else "",
            "dirty_files": changed_files(target),
            "wip_unpushed": bool(view.get("wip_unpushed")),
            "diff": diff_text,
            "diff_truncated": diff_truncated,
        },
        None,
    )


def _write_git_status(
    h: Any,
    target: Path | None,
    rel_file: str,
    *,
    view: dict[str, Any] | None = None,
    bound: str = "",
) -> None:
    payload, error = _git_status_payload(target, rel_file, view=view, bound=bound)
    if error is not None:
        h.send_error(error[0], error[1])
        return
    h._write_json(payload, 200)


def _skill_md_path(ws: Any, name: str) -> tuple[Path | None, int, str]:
    if not _SKILL_NAME_RE.fullmatch(name) or name in (".", ".."):
        status = 403 if name in (".", "..") else 400
        return None, status, f"invalid skill name: {name!r}"
    from agents_workspace.fileoverlay import is_projection_part

    if is_projection_part(name):
        return None, 400, "projection is generated"
    return _safe_write_rel(ws.skills, f"{name}/SKILL.md")


def _skill_effective_entry(ws: Any, name: str):
    """Union entry for ``<name>/SKILL.md`` after write-name validation."""
    target, status, err = _skill_md_path(ws, name)
    if target is None:
        return None
    from agents_workspace.fileoverlay import effective_file_entry

    return effective_file_entry(Path(ws.skills), f"{name}/SKILL.md")


def _skill_md_read_path(ws: Any, name: str) -> tuple[Path | None, int, str]:
    """Resolve a skill document for reads through the source+sync union.

    Writes and deletes intentionally continue to use ``_skill_md_path`` — the
    canonical source path. A projection tombstone resolves to ``None`` so a
    hidden same-named source cannot leak through the management surface.
    """
    target, status, err = _skill_md_path(ws, name)
    if target is None:
        return None, status, err
    from agents_workspace.fileoverlay import effective_file, read_projection_manifest

    rel = f"{name}/SKILL.md"
    effective = effective_file(ws.skills, rel)
    if effective is not None:
        return effective, 200, ""
    if rel in read_projection_manifest(ws.skills):
        return None, 200, ""
    return target, 200, ""


def _skills_rows(ws) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    root = ws.skills
    if root.is_dir():
        from agents_workspace.fileoverlay import effective_entries

        grouped: dict[str, list[Any]] = {}
        has_doc: set[str] = set()
        for rel, effective in effective_entries(root).items():
            parts = rel.split("/")
            if len(parts) < 2 or not parts[0] or parts[0] == "projection":
                continue
            grouped.setdefault(parts[0], []).append(effective)
            if len(parts) == 2 and parts[1] == "SKILL.md":
                has_doc.add(parts[0])
        from .surface import (WORKSPACE_SURFACE, parse_skill_frontmatter,
                              quarantined_paths, read_surface, validate_surface)

        tree = read_surface(ws.dir, WORKSPACE_SURFACE)
        issues = validate_surface(tree, WORKSPACE_SURFACE)
        quarantined = set(quarantined_paths(issues))
        for name in sorted(has_doc):
            key = f"skills/{name}/SKILL.md"
            if key in quarantined:
                continue
            files = grouped.get(name) or []
            description = ""
            entry = tree.entries.get(key)
            if entry is not None:
                meta, _ = parse_skill_frontmatter(entry.content)
                description = str(meta.get("description") or "").strip()
            rows.append({
                "name": name,
                "description": description,
                "files": len(files),
                "bytes": sum(p.path.stat().st_size for p in files),
            })
    return rows


def _memory_rows(ws, query: str = "") -> list[dict[str, Any]]:
    return _memory_rows_root(Path(ws.memory), query)


def _memory_rows_root(root: Path, query: str = "") -> list[dict[str, Any]]:
    from .linkguard import scan_blocked

    rows: list[dict[str, Any]] = []
    if root.is_dir():
        for path in sorted(root.rglob("*")):
            # rglob descends into Windows junctions (reparse points, not
            # symlinks): without scan_blocked a planted junction lists
            # out-of-tree paths+sizes into the management surface
            # (klanker#312).
            if scan_blocked(path, root):
                continue
            if not path.is_file() or path.suffix not in (".md", ".json"):
                continue
            rel = path.relative_to(root).as_posix()
            if "/.index/" in f"/{rel}" or rel.startswith(".index/"):
                continue
            if query and query.lower() not in rel.lower():
                continue
            rows.append({"path": rel, "bytes": path.stat().st_size})
    return rows


def _cached_user(host, uid: str):
    """Read one user through the exact metadata cache with Host.user semantics."""
    from agents_workspace import User

    from .store_pool import read_json_cached

    udir = host.users_dir / uid
    meta = read_json_cached(udir / "user.json", default={})
    meta = dict(meta) if isinstance(meta, dict) else {}
    policy_error = False
    policy_raw = str(meta.get("sync_policy") or "").strip().lower()
    policy = policy_raw or "local"
    if policy not in ("local", "synced"):
        policy = "local"
        if policy_raw:
            policy_error = True
    hosts_raw = meta.get("sync_hosts")
    sync_hosts: tuple[str, ...] = ()
    if hosts_raw:
        if isinstance(hosts_raw, list) and all(
            isinstance(item, str) and item.strip() for item in hosts_raw
        ):
            sync_hosts = tuple(str(item).strip() for item in hosts_raw)
        else:
            policy_error = True
    if policy == "local" and sync_hosts:
        sync_hosts = ()
        policy_error = True
    return User(
        host=host,
        dir=udir,
        id=uid,
        did=str(meta.get("did") or "").strip(),
        display_name=str(meta.get("display_name") or "").strip(),
        sync_policy=policy,
        sync_hosts=sync_hosts,
        _policy_error=policy_error,
    )


def _resolve_user(ref: str = ""):
    """Resolve an explicit user id or the host owner; errors stay loud."""
    from agents_workspace import Host

    host = Host.from_env()
    uid = str(ref or "").strip()
    if uid:
        if not host.user_exists(uid):
            raise KeyError(f"unknown user: {uid}")
        return _cached_user(host, uid)
    uid = host.owner_user_id(create=True)
    if host.user_exists(uid):
        return _cached_user(host, uid)
    return host.ensure_owner_user()


def _user_public(user) -> dict[str, Any]:
    return {
        "id": str(getattr(user, "id", "") or ""),
        "did": str(getattr(user, "did", "") or ""),
        "display_name": str(getattr(user, "display_name", "") or ""),
        "sync_policy": str(getattr(user, "sync_policy", "local") or "local"),
        "sync_hosts": [str(x) for x in (getattr(user, "sync_hosts", ()) or ())],
        "policy_error": bool(getattr(user, "policy_error", False)),
    }


def _validate_user_sync_hosts(value) -> list[str]:
    """Validate user-plane sync_hosts against local host evidence.

    The paired-device registry role is the primary proof that a device is a
    compute host. A spoke's own device id in an explicitly owner-marked hub
    link is equally strong evidence: the marker was written only when redeem
    proved the pairing was owner-fleet, and reconcile already relies on that
    id for user-plane upload. Unknown, legacy-unmarked, non-owner, and client
    devices all fail closed — a user-plane ACL must never be widened
    on a guess.
    """
    if value is None:
        return []
    if isinstance(value, (str, bytes)) or not isinstance(value, (list, tuple)):
        raise ValueError("sync_hosts must be a list of hub device ids")
    out: list[str] = []
    from .wssync import _device_role
    from .usersync import owner_link_state

    owner_link_ids = set()
    for row in _hub_rows().values():
        if not isinstance(row, dict) or owner_link_state(row) != "owner":
            continue
        did = str(row.get("device_id") or "").strip()
        if did:
            owner_link_ids.add(did)

    for item in value:
        if not isinstance(item, str):
            raise ValueError(f"sync_hosts entries must be strings: {item!r}")
        peer = item.strip()
        if not peer:
            raise ValueError("sync_hosts entries must be non-empty device ids")
        if _device_role(peer) != "host" and peer not in owner_link_ids:
            raise ValueError(
                f"sync_hosts device {peer!r} is not a paired host device")
        if peer not in out:
            out.append(peer)
    return out


def _notify_user_plane() -> None:
    rt = _user_runtime()
    if rt is not None and hasattr(rt, "notify"):
        rt.notify()


def _routine_rows(ws=None, *, scope: str = "all") -> list[dict[str, Any]]:
    from .routine import list_routines, list_schedule_runs

    try:
        jobs = list_routines(ws, scope=scope)
    except ValueError:
        raise
    rows = []
    workspace_by_label: dict[str, Any] = {}
    workspace_by_id: dict[str, Any] = {}
    try:
        from agents_workspace import Workspace

        for item in Workspace.list_all():
            workspace_by_label[str(item.label or item.id or item.dir.name)] = item
            workspace_by_id[str(item.id)] = item
    except Exception:  # noqa: BLE001 - hydration remains best-effort
        pass
    user_conn = None
    user_conn_open = False
    for job in jobs:
        row = {k: v for k, v in job.items() if not k.startswith("_")}
        row.setdefault("scope", "workspace")
        runs: list[dict[str, Any]] = []
        try:
            if row.get("scope") == "user":
                if user_conn is None and not user_conn_open:
                    from agents_store.db import connect
                    from agents_workspace import Host

                    host = Host.from_env()
                    uid = str(host.owner_user_id(create=False) or "")
                    user = host.user(uid) if uid and host.user_exists(uid) else None
                    if user is not None and Path(user.store_db).is_file():
                        user_conn = connect(user.store_db)
                    user_conn_open = True
                if user_conn is not None:
                    runs = list_schedule_runs(user_conn, name=str(job.get("name") or ""), limit=5)
            else:
                target = ws
                if target is None:
                    ref = str(job.get("workspace") or "")
                    target = workspace_by_id.get(ref) or workspace_by_label.get(ref)
                if target is not None:
                    runs = list_schedule_runs(target, name=str(job.get("name") or ""), limit=5)
        except Exception:  # noqa: BLE001 - a missing replica renders as never-run
            runs = []
        row["recent_runs"] = runs
        row["last_run"] = runs[0] if runs else None
        rows.append(row)
    if user_conn is not None:
        try:
            user_conn.close()
        except Exception:  # noqa: BLE001
            pass
    return rows


def _load_config(ws) -> dict[str, Any]:
    path = Path(ws.config)
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def _onboarding_fail(h: Any, exc: Exception) -> None:
    from .onboarding import OnboardingError

    if not isinstance(exc, OnboardingError):
        raise exc
    msg = str(exc)
    code = 404 if msg == "The workspace is not on this host." else 400
    h.send_error(code, msg)


def _onboarding_get(h: Any, q: dict[str, str]) -> None:
    from .onboarding import OnboardingError, read_progress

    try:
        h._write_json(read_progress(workspace=q.get("workspace", ""), user=q.get("user", "")), 200)
    except OnboardingError as exc:
        _onboarding_fail(h, exc)


def _onboarding_post(h: Any, q: dict[str, str], body: dict) -> None:
    from .onboarding import OnboardingError, apply_progress

    if not isinstance(body, dict):
        h.send_error(400, "The action is not valid.")
        return
    action = str(body.get("action") or "")
    workspace = str(body.get("workspace") or q.get("workspace") or "")
    user = str(body.get("user") or q.get("user") or "")
    page = str(body.get("page") or "")
    answers = body.get("answers") if isinstance(body.get("answers"), dict) else None
    try:
        h._write_json(
            apply_progress(action, workspace=workspace, user=user, page=page, answers=answers),
            200,
        )
    except OnboardingError as exc:
        _onboarding_fail(h, exc)


def _klanker_get(h: Any, path: str, q: dict[str, str]) -> None:
    """Publicly named GET dispatcher for the klanker management surface."""
    _get(h, path, q)


def _get(h: Any, path: str, q: dict[str, str]) -> None:
    if path == "/v1/onboarding/setup-items":
        from .onboarding import OnboardingError, read_progress, setup_items

        try:
            ws = q.get("workspace", "")
            record = read_progress(workspace=ws, user=q.get("user", ""))
            h._write_json(setup_items(workspace=ws, record=record), 200)
        except OnboardingError as exc:
            _onboarding_fail(h, exc)
        return
    if path == "/v1/onboarding":
        _onboarding_get(h, q)
        return
    if path == f"{_PREFIX}/skills":
        ws = _resolve_ws(q.get("workspace", ""))
        h._write_json({"ok": True, "skills": _skills_rows(ws)}, 200)
        return
    if path == f"{_PREFIX}/surface/health":
        ws = _resolve_ws(q.get("workspace", ""))
        from agents_memory.rules import max_chars, max_lines, parse_rules

        from .surface import (_HARD_RULES_MAX_CHARS, WORKSPACE_SURFACE,
                              check_surface, read_surface)

        report = check_surface(ws.dir, WORKSPACE_SURFACE)
        tree = read_surface(ws.dir, WORKSPACE_SURFACE)
        all_rules: list[str] = []
        for key in sorted(tree.entries):
            if key.startswith("rules/") and key.endswith(".md"):
                all_rules.extend(parse_rules(tree.entries[key].content))
        lines = len(all_rules)
        chars = len("\n".join(all_rules))
        if all_rules:
            rendered = "\n".join(["<memory_rules>"] + [f"- {r}" for r in all_rules] + ["</memory_rules>"])
            rendered_len = len(rendered)
        else:
            rendered_len = 0
        truncated = rendered_len > _HARD_RULES_MAX_CHARS
        rules_budget = {
            "lines": lines,
            "max_lines": int(max_lines()),
            "chars": chars,
            "max_chars": int(max_chars()),
            "hard_rules_max_chars": _HARD_RULES_MAX_CHARS,
            "truncated": truncated,
        }
        skill_warnings = [
            i for i in report["issues"]
            if i.get("domain") == "skills" and i.get("severity") == "warning"
        ]
        h._write_json({
            "ok": True,
            "workspace": ws.id,
            "healthy": report["ok"],
            "hash": report["hash"],
            "entry_count": report["entry_count"],
            "error_count": report["error_count"],
            "warning_count": report["warning_count"],
            "rules_budget": rules_budget,
            "quarantined": report["quarantined"],
            "skill_warnings": skill_warnings,
            "issues": report["issues"],
        }, 200)
        return
    if path == f"{_PREFIX}/diagnostics/export":
        try:
            limit = int(q.get("log_lines", "200") or 200)
        except ValueError:
            limit = 200
        payload = _diagnostics_export_payload(
            q.get("workspace", ""),
            session_id=q.get("session", ""),
            log_lines=limit,
        )
        h._write_json(payload, 200)
        return
    if path.startswith(f"{_PREFIX}/skills/"):
        name = path[len(f"{_PREFIX}/skills/") :]
        ws = _resolve_ws(q.get("workspace", ""))
        target, st, err = _skill_md_read_path(ws, name)
        if target is None:
            if st != 200:
                h.send_error(st, err)
            else:
                h.send_error(404, "unknown skill")
            return
        if not target.is_file():
            h.send_error(404, "unknown skill")
            return
        h._write_json(
            {"ok": True, "name": name, "content": target.read_text(encoding="utf-8", errors="replace")},
            200,
        )
        return
    if path == f"{_PREFIX}/recall":
        ws = _resolve_ws(q.get("workspace", ""))
        cfg = _load_config(ws)
        recall = cfg.get("recall") if isinstance(cfg.get("recall"), dict) else {}
        h._write_json({"ok": True, "recall": {"enabled": bool(recall.get("enabled"))}}, 200)
        return
    if path == f"{_PREFIX}/planned":
        from . import planned

        h._write_json({"ok": True, "planned": planned.rows()}, 200)
        return
    if path == f"{_PREFIX}/routines":
        ws_filter = (q.get("workspace") or "").strip()
        ws = _resolve_ws(ws_filter) if ws_filter else None
        scope = (q.get("scope") or "all").strip().lower()
        if scope not in ("all", "workspace", "user"):
            h.send_error(400, "scope must be all, workspace, or user")
            return
        h._write_json({"ok": True, "routines": _routine_rows(ws, scope=scope)}, 200)
        return
    if path == f"{_PREFIX}/apps":
        from agents_workspace.apps import list_apps

        h._write_json({"ok": True, "apps": list_apps()}, 200)
        return
    if path == f"{_PREFIX}/user/conflicts":
        from .usersync import owner_identity_conflicts

        h._write_json(
            {"ok": True, "conflicts": owner_identity_conflicts()}, 200)
        return
    if path == f"{_PREFIX}/user":
        try:
            user = _resolve_user(q.get("user", ""))
        except KeyError as exc:
            h.send_error(404, str(exc).strip("'"))
            return
        h._write_json({"ok": True, "user": _user_public(user)}, 200)
        return
    if path == f"{_PREFIX}/user/memory":
        try:
            user = _resolve_user(q.get("user", ""))
        except KeyError as exc:
            h.send_error(404, str(exc).strip("'"))
            return
        h._write_json(
            {"ok": True, "user": _user_public(user),
             "files": _memory_rows_root(Path(user.memory), q.get("q", ""))},
            200,
        )
        return
    if path == f"{_PREFIX}/user/memory/file":
        try:
            user = _resolve_user(q.get("user", ""))
        except KeyError as exc:
            h.send_error(404, str(exc).strip("'"))
            return
        rel = q.get("path", "")
        target, st, err = _safe_write_rel(Path(user.memory), rel)
        if target is None:
            h.send_error(st if rel else 404, err or "unknown user memory file")
            return
        if not target.is_file():
            h.send_error(404, "unknown user memory file")
            return
        h._write_json(
            {"ok": True, "path": rel,
             "content": target.read_text(encoding="utf-8", errors="replace")},
            200,
        )
        return
    if path == f"{_PREFIX}/memory":
        ws = _resolve_ws(q.get("workspace", ""))
        h._write_json({"ok": True, "files": _memory_rows(ws, q.get("q", ""))}, 200)
        return
    if path == f"{_PREFIX}/memory/file":
        ws = _resolve_ws(q.get("workspace", ""))
        rel = q.get("path", "")
        target, st, err = _safe_write_rel(ws.memory, rel)
        if target is None:
            h.send_error(st if rel else 404, err or "unknown memory file")
            return
        if not target.is_file():
            h.send_error(404, "unknown memory file")
            return
        h._write_json({"ok": True, "path": rel, "content": target.read_text(encoding="utf-8", errors="replace")}, 200)
        return
    if path == f"{_PREFIX}/doctor":
        from .doctor import collect_checks

        report = collect_checks().to_dict()
        h._write_json({"ok": True, **report}, 200)
        return
    if path == f"{_PREFIX}/files/pull-request":
        from .changes import pull_request

        session = (q.get("session") or "").strip()
        found = _session_git_target(h, session, q.get("workspace", "")) if session else (
            _workspace_git_target(_resolve_ws(q.get("workspace", ""))), {}, "")
        if found is None:
            return
        h._write_json({"ok": True, **(pull_request(found[0]) if found[0] else {"pull_request": None})}, 200)
        return
    if path == f"{_PREFIX}/git":
        ws = _resolve_ws(q.get("workspace", ""))
        _write_git_status(h, _workspace_git_target(ws), (q.get("file") or "").strip())
        return
    if path == f"{_PREFIX}/stats":
        from agents_traces.stats import compute_stats
        from agents_traces.store import TraceStore

        ws = _resolve_ws(q.get("workspace", ""))
        sid = (q.get("session") or "").strip()
        if sid:
            from .session import InvalidSessionId, validate_session_id

            try:
                sid = validate_session_id(sid)
            except InvalidSessionId as exc:
                h.send_error(400, str(exc))
                return
        days_raw = (q.get("days") or "7").strip()
        try:
            days = max(1, min(365, int(days_raw)))
        except ValueError:
            h.send_error(400, "invalid days")
            return
        store = TraceStore(ws.traces)
        events = store.get_events_for_session(sid) if sid else list(store.iter_events(files=store.list_trace_files(days=days)))
        stats = compute_stats(events)
        h._write_json({"ok": True, "workspace": str(getattr(ws, "id", "") or ""), "stats": stats}, 200)
        return
    if path in (f"{_PREFIX}/files", f"{_PREFIX}/files/read", f"{_PREFIX}/files/grep"):
        from agents_terminal.readonly import ReadonlyError, grep_files, list_directory, read_file

        ws = _resolve_ws(q.get("workspace", ""))
        wd = getattr(ws, "workdir", None)
        if not wd or not Path(wd).is_dir():
            h.send_error(404, "workspace workdir unavailable")
            return
        root = Path(wd).resolve()
        try:
            if path == f"{_PREFIX}/files":
                res = list_directory(root, q.get("path") or ".")
            elif path == f"{_PREFIX}/files/read":
                rel = q.get("path") or ""
                if not rel:
                    h.send_error(400, "path is required")
                    return
                offset = int(q.get("offset") or 1)
                limit = int(q.get("limit") or 2000)
                res = read_file(root, rel, offset=offset, limit=limit)
            else:
                query_txt = q.get("q") or ""
                if not query_txt:
                    h.send_error(400, "q is required")
                    return
                max_m = int(q.get("max_matches") or 200)
                ign = str(q.get("ignore_case") or "").lower() in ("1", "true", "yes")
                res = grep_files(
                    root,
                    query_txt,
                    q.get("path") or ".",
                    glob=q.get("glob") or None,
                    ignore_case=ign,
                    max_matches=max_m,
                )
        except ReadonlyError as exc:
            st, msg = _readonly_error_status(exc)
            h.send_error(st, msg)
            return
        except ValueError:
            h.send_error(400, "invalid numeric parameter")
            return
        h._write_json({"ok": True, **res}, 200)
        return
    if path == f"{_PREFIX}/bg":
        from . import bg

        ws_filter = (q.get("workspace") or "").strip()
        rows = [
            {k: v for k, v in row.items() if k != "log"}
            for row in bg.list_sessions(workspace=ws_filter)
        ]
        h._write_json({"ok": True, "sessions": rows}, 200)
        return
    parts = path.split("/")
    if len(parts) == 6 and parts[1] == "v1" and parts[2] == "klanker" and parts[3] == "bg" and parts[5] == "logs":
        from . import bg

        bid = parts[4]
        if not _BID_RE.fullmatch(bid):
            h.send_error(400, f"invalid bg id: {bid!r}")
            return
        meta = bg.find(bid)
        if not meta:
            h.send_error(404, "unknown bg session")
            return
        try:
            lines = max(1, min(2000, int(q.get("lines") or 200)))
        except ValueError:
            h.send_error(400, "invalid lines")
            return
        h._write_json(
            {"ok": True, "id": bid, "status": meta.get("status"), "logs": bg.log_tail(bid, lines=lines)},
            200,
        )
        return
    if len(parts) == 6 and parts[1] == "v1" and parts[2] == "klanker" and parts[3] == "sessions" and parts[5] == "git":
        found = _session_git_target(h, parts[4], q.get("workspace", ""))
        if found is None:
            return
        target, view, bound_used = found
        _write_git_status(
            h,
            target,
            (q.get("file") or "").strip(),
            view=view,
            bound=bound_used,
        )
        return
    h.send_error(404)


def _session_op(h: Any, body: dict, op: str) -> None:
    """POST /v1/klanker/sessions/{checkpoint,prepare} — the spoke side of
    a remote host switch (klanker#155): the old host checkpoints its
    worktree, the new host fetches + materializes it. Admin-only via the
    device gate in _dispatch; the channel RPC rides loopback."""
    import os

    from agents_store.db import connect
    from agents_workspace import Host

    from .session import (
        _git, _git_ok, checkpoint, ensure_worktree, remove_worktree,
        session_branch, session_view)
    from .remote_dispatch import _host_path_for

    sid = str(body.get("session") or body.get("id") or "").strip()
    if not sid:
        h.send_error(400, "session is required")
        return
    host = Host.from_env()
    ws_id = str(body.get("workspace") or os.environ.get(
        "AGENTS_WORKSPACE", "") or "").strip()
    try:
        ws = host.workspace(ws_id) if ws_id else host.select_workspace()
    except Exception:  # noqa: BLE001
        h.send_error(404, "unknown workspace")
        return
    conn = None
    try:
        conn = connect(ws.dir / "store.db", check_same_thread=False)
        view = session_view(conn, sid)
    finally:
        if conn is not None:
            conn.close()
    slug = str(view.get("repo") or "").split(":", 1)[0]
    checkout = _host_path_for(ws, slug) if slug else None
    if checkout is None:
        # no repo recorded/resolved on this host — a pure-conversation
        # session has nothing to checkpoint/prepare
        h._write_json({"ok": True, "skipped": True,
                       "unpushed": False}, 200)
        return
    if op == "checkpoint":
        try:
            hid = str(host.host_id())
        except Exception:  # noqa: BLE001
            hid = ""
        res = checkpoint(checkout, sid, hid)
        h._write_json({"ok": not bool(res.get("error")),
                       **res}, 200)
        return
    if op == "cleanup":
        # orphaned session worktree after a hub-routed switch: the
        # caller only asks once the checkpoint pushed (unpushed work is
        # never stranded); a dirty worktree refuses on git's own check
        res = remove_worktree(checkout, sid)
        h._write_json({"ok": not bool(res.get("error")),
                       **res}, 200)
        return
    # prepare: fetch the session branch (best effort) + ensure worktree
    fetch_err = ""
    branch = str(view.get("branch") or session_branch(sid))
    try:
        remotes = _git(checkout, "remote").stdout.split()
        if remotes:
            remote = "origin" if "origin" in remotes else remotes[0]
            if not _git_ok(checkout, "fetch", remote, branch,
                           timeout=30.0):
                fetch_err = "fetch failed"
    except Exception as exc:  # noqa: BLE001
        fetch_err = str(exc)
    try:
        wt = ensure_worktree(checkout, sid)
    except Exception as exc:  # noqa: BLE001
        h._write_json({"ok": False, "error": str(exc),
                       "fetch_error": fetch_err}, 200)
        return
    h._write_json({"ok": True, "worktree": str(wt),
                   "fetch_error": fetch_err}, 200)


def _post(h: Any, path: str, q: dict[str, str]) -> None:
    body = h._read_json()
    if body is None:
        return
    if path == "/v1/onboarding":
        _onboarding_post(h, q, body)
        return
    if path == f"{_PREFIX}/apps":
        from agents_workspace.apps import set_connected

        if not isinstance(body.get("connected"), bool):
            h.send_error(400, "connected must be true or false")
            return
        try:
            rows = set_connected(str(body.get("app") or ""), body["connected"])
        except KeyError as exc:
            h.send_error(404, str(exc).strip("'"))
            return
        h._write_json({"ok": True, "apps": rows}, 200)
        return
    if path == f"{_PREFIX}/files/decide":
        from .changes import ChangeError, decide

        session = str(body.get("session") or "").strip()
        if session:
            found = _session_git_target(h, session, q.get("workspace", ""))
            if found is None:
                return
            target = found[0]
        else:
            target = _workspace_git_target(_resolve_ws(q.get("workspace", "")))
        if target is None:
            h.send_error(400, "this folder is not a git repository")
            return
        try:
            decide(target, str(body.get("action") or ""), str(body.get("path") or ""))
        except ChangeError as exc:
            h.send_error(exc.status, str(exc))
            return
        h._write_json({"ok": True}, 200)
        return
    if path in (f"{_PREFIX}/sessions/checkpoint",
                f"{_PREFIX}/sessions/prepare",
                f"{_PREFIX}/sessions/cleanup"):
        _session_op(h, body, path.rsplit("/", 1)[-1])
        return
    if path == f"{_PREFIX}/sessions/fork":
        from .fork import fork_session

        ws_ref = (q.get("workspace") or str(body.get("workspace") or "")).strip()
        try:
            ws = _resolve_ws(ws_ref)
        except Exception:
            h.send_error(404, "unknown workspace")
            return
        src = str(body.get("source_session") or body.get("source") or "").strip()
        new_id = str(body.get("new_session") or body.get("new_id") or "").strip()
        if not src:
            h.send_error(400, "source_session is required")
            return
        try:
            sid = fork_session(
                src,
                new_id,
                ws=ws,
                through_message=body.get("through_message"),
            )
        except ValueError as exc:
            msg = str(exc)
            st = 404 if "unknown or empty" in msg else 400
            h.send_error(st, msg)
            return
        h._write_json(
            {"ok": True, "session": sid, "source_session": src, "workspace": str(getattr(ws, "id", "") or "")},
            200,
        )
        return
    parts = path.split("/")
    if len(parts) == 6 and parts[1] == "v1" and parts[2] == "klanker" and parts[3] == "bg" and parts[5] == "kill":
        from . import bg

        bid = parts[4]
        if not _BID_RE.fullmatch(bid):
            h.send_error(400, f"invalid bg id: {bid!r}")
            return
        if not bg.find(bid):
            h.send_error(404, "unknown bg session")
            return
        updated = bg.kill(bid)
        safe_row = {k: v for k, v in updated.items() if k != "log"}
        h._write_json({"ok": True, "session": safe_row}, 200)
        return
    if path.startswith(f"{_PREFIX}/workspaces/") and path.rstrip("/").endswith("/home"):
        parts = path.rstrip("/").split("/")
        ws_id = urllib.parse.unquote(parts[4]) if len(parts) == 6 else ""
        if not ws_id:
            h.send_error(400, "workspace id is required")
            return
        from agents_relay.http_adapter import _check_secret

        if not _check_secret(h, getattr(h, "relay_secret", ""), q):
            h.send_error(401, "unauthorized")
            return
        ctx = h._auth_ctx() if hasattr(h, "_auth_ctx") else {}
        if ctx.get("kind") == "device":
            h.send_error(403, "workspace home is operator-only")
            return
        try:
            from agents_relay.workspaces import set_workspace_home

            row = set_workspace_home(ws_id)
            # set_workspace_home already invalidates the relay read cache
            # in-process; repeat it here so this route never depends on
            # relay-internal ordering — an immediate sidebar/workspaces
            # refetch must never read stale is_home on the old workspace.
            from agents_relay.workspaces import invalidate_workspace_read_cache

            invalidate_workspace_read_cache()
            row["is_home"] = True
            h._write_json({"ok": True, "workspace": row, "home_workspace": ws_id}, 200)
        except KeyError:
            h.send_error(404, "unknown workspace")
        except ValueError as exc:
            h.send_error(400, str(exc))
        except NotImplementedError as exc:
            h.send_error(501, str(exc))
        return
    if path == f"{_PREFIX}/recall":
        ws = _resolve_ws(q.get("workspace", "") or str(body.get("workspace") or ""))
        cfg = _load_config(ws)
        recall = cfg.get("recall") if isinstance(cfg.get("recall"), dict) else {}
        recall["enabled"] = bool(body.get("enabled"))
        cfg["recall"] = recall
        target = Path(ws.config)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
        h._write_json({"ok": True, "recall": {"enabled": recall["enabled"]}}, 200)
        return
    if path == f"{_PREFIX}/routines":
        from .routine import add_routine

        try:
            job = add_routine(
                name=str(body.get("name") or ""),
                prompt=str(body.get("prompt") or ""),
                user=str(body.get("user") or "web"),
                at=body.get("at") or None,
                cron=body.get("cron") or None,
                timezone_name=str(body.get("timezone") or ""),
                channel="web",
                workspace=str(body.get("workspace") or ""),
                ws=_resolve_ws(str(body.get("workspace") or ""))
                if str(body.get("workspace") or "").strip()
                else None,
                scope=str(body.get("scope") or "workspace"),
                specialist_id=str(body.get("specialist_id") or ""),
            )
        except ValueError as exc:
            h.send_error(400, str(exc))
            return
        h._write_json({"ok": True, "routine": {k: v for k, v in job.items() if not k.startswith("_")}}, 200)
        return
    if path == f"{_PREFIX}/planned" or path.startswith(f"{_PREFIX}/planned/"):
        _post_planned(h, path, body)
        return
    if path.startswith(f"{_PREFIX}/routines/"):
        name = path.rsplit("/", 1)[-1]
        from agents_relay.turn import valid_id

        slug = "".join(c for c in name if c.isalnum() or c in "-_")
        if not slug or not valid_id(slug):
            h.send_error(400, f"invalid routine name: {name!r}")
            return
        action = str(body.get("action") or "")
        from .routine import load_routine, pause_routine, perform_routine, remove_routine, resume_routine

        ws_ref = (q.get("workspace") or str(body.get("workspace") or "")).strip()
        ws = _resolve_ws(ws_ref) if ws_ref else None
        scope = (q.get("scope") or str(body.get("scope") or "workspace")).strip().lower()
        if scope not in ("workspace", "user"):
            h.send_error(400, "scope must be workspace or user")
            return
        try:
            if action == "pause":
                job = pause_routine(slug, ws, scope=scope)
                h._write_json({"ok": True, "routine": {k: v for k, v in job.items() if not k.startswith("_")}}, 200)
                return
            if action == "resume":
                job = resume_routine(slug, ws, scope=scope)
                h._write_json({"ok": True, "routine": {k: v for k, v in job.items() if not k.startswith("_")}}, 200)
                return
            if action == "run":
                result = perform_routine(load_routine(slug, ws, scope=scope), force=True, workspace=ws)
                h._write_json({"ok": True, "result": {k: result.get(k) for k in ("status", "reply", "name")}}, 200)
                return
            if action == "remove":
                if not remove_routine(slug, ws, scope=scope):
                    h.send_error(404, "unknown routine")
                    return
                h._write_json({"ok": True}, 200)
                return
        except PermissionError as exc:
            h.send_error(403, str(exc))
            return
        except (FileNotFoundError, ValueError) as exc:
            h.send_error(404, str(exc))
            return
        h.send_error(400, f"unknown action: {action!r}")
        return
    h.send_error(404)


def _post_planned(h: Any, path: str, body: dict[str, Any]) -> None:
    """Add an entry, or change, delete or run the one named in the path."""
    from urllib.parse import unquote

    from . import planned

    where = {key: str(body.get(key) or "") for key in ("workspace", "scope")}
    name, action = unquote(path[len(f"{_PREFIX}/planned"):].strip("/")), str(body.get("action") or "")
    try:
        if not name:
            result = {"entry": planned.add(body)}
        elif action == "change":
            result = {"entry": planned.change(name, dict(body.get("fields") or {}), **where)}
        elif action == "remove":
            result = {"removed": planned.remove(name, **where)}
        else:
            raise ValueError(f"unknown action: {action!r}")
    except PermissionError as exc:
        h.send_error(403, str(exc))
        return
    except FileNotFoundError as exc:
        h.send_error(404, str(exc))
        return
    except (ValueError, KeyError) as exc:
        h.send_error(400, str(exc))
        return
    _notify_user_plane()
    h._write_json({"ok": True, **result}, 200)


def _put(h: Any, path: str, q: dict[str, str]) -> None:
    body = h._read_json()
    if body is None:
        return
    if path == f"{_PREFIX}/user":
        user_ref = (q.get("user") or str(body.get("user") or "")).strip()
        try:
            user = _resolve_user(user_ref)
        except KeyError as exc:
            h.send_error(404, str(exc).strip("'"))
            return
        allowed = {"user", "sync_policy", "sync_hosts"}
        extra = sorted(str(k) for k in body if k not in allowed)
        if extra:
            h.send_error(400, f"unknown user profile fields: {', '.join(extra)}")
            return
        if "sync_policy" not in body and "sync_hosts" not in body:
            h.send_error(400, "sync_policy or sync_hosts is required")
            return
        kwargs: dict[str, Any] = {}
        if "sync_policy" in body:
            policy_raw = body.get("sync_policy")
            if not isinstance(policy_raw, str):
                h.send_error(400, "sync_policy must be a string")
                return
            policy = policy_raw.strip().lower()
            if policy not in ("local", "synced"):
                h.send_error(400, "sync_policy must be local or synced")
                return
            kwargs["sync_policy"] = policy
        if "sync_hosts" in body:
            try:
                kwargs["sync_hosts"] = _validate_user_sync_hosts(body.get("sync_hosts"))
            except ValueError as exc:
                h.send_error(400, str(exc))
                return
        try:
            updated = user.host.update_user(user.id, **kwargs)
        except (TypeError, ValueError) as exc:
            h.send_error(400, str(exc))
            return
        _notify_user_plane()
        h._write_json({"ok": True, "user": _user_public(updated)}, 200)
        return
    if path == f"{_PREFIX}/user/memory/file":
        user_ref = (q.get("user") or str(body.get("user") or "")).strip()
        try:
            user = _resolve_user(user_ref)
        except KeyError as exc:
            h.send_error(404, str(exc).strip("'"))
            return
        rel = str(body.get("path") or q.get("path") or "").strip()
        if not rel:
            h.send_error(400, "path is required")
            return
        content = body.get("content")
        if not isinstance(content, str):
            h.send_error(400, "content must be a string")
            return
        if len(content.encode("utf-8")) > _MAX_MEMORY_WRITE_BYTES:
            h.send_error(413, "memory content too large")
            return
        target, st, err = _safe_source_write_rel(Path(user.memory), rel)
        if target is None:
            h.send_error(st, err)
            return
        written = _write_text_atomic(target, content)
        _notify_user_plane()
        h._write_json({"ok": True, "path": rel, "bytes": written}, 200)
        return
    if path == f"{_PREFIX}/memory/file":
        ws_ref = (q.get("workspace") or str(body.get("workspace") or "")).strip()
        ws = _resolve_ws(ws_ref)
        rel = str(body.get("path") or q.get("path") or "").strip()
        if not rel:
            h.send_error(400, "path is required")
            return
        content = body.get("content")
        if not isinstance(content, str):
            h.send_error(400, "content must be a string")
            return
        if len(content.encode("utf-8")) > _MAX_MEMORY_WRITE_BYTES:
            h.send_error(413, "memory content too large")
            return
        target, st, err = _safe_source_write_rel(ws.memory, rel)
        if target is None:
            h.send_error(st, err)
            return
        written = _write_text_atomic(target, content)
        h._write_json({"ok": True, "path": rel, "bytes": written}, 200)
        return
    if path.startswith(f"{_PREFIX}/skills/"):
        name = path[len(f"{_PREFIX}/skills/") :]
        ws_ref = (q.get("workspace") or str(body.get("workspace") or "")).strip()
        ws = _resolve_ws(ws_ref)
        content = body.get("content")
        if not isinstance(content, str):
            h.send_error(400, "content must be a string")
            return
        if len(content.encode("utf-8")) > _MAX_SKILL_WRITE_BYTES:
            h.send_error(413, "skill content too large")
            return
        target, st, err = _skill_md_path(ws, name)
        if target is None:
            h.send_error(st, err)
            return
        from .surface import WORKSPACE_SURFACE, validate_write

        issues = validate_write(f"skills/{name}/SKILL.md", content, WORKSPACE_SURFACE)
        errors = [i for i in issues if i.severity == "error"]
        if errors:
            h._write_json(
                {"ok": False, "error": errors[0].message,
                 "issues": [i.to_dict() for i in issues]},
                422,
            )
            return
        written = _write_text_atomic(target, content)
        payload: dict[str, Any] = {"ok": True, "name": name, "bytes": written}
        warnings = [i.to_dict() for i in issues if i.severity == "warning"]
        if warnings:
            payload["warnings"] = warnings
        h._write_json(payload, 200)
        return
    h.send_error(404)


def _delete(h: Any, path: str, q: dict[str, str]) -> None:
    if path == f"{_PREFIX}/user/memory/file":
        try:
            user = _resolve_user(q.get("user", ""))
        except KeyError as exc:
            h.send_error(404, str(exc).strip("'"))
            return
        rel = q.get("path", "")
        target, _st, _err = _safe_source_write_rel(Path(user.memory), rel) if rel else (None, 400, "")
        if target is None or not target.is_file():
            h.send_error(404, "unknown user memory file")
            return
        target.unlink()
        _notify_user_plane()
        h._write_json({"ok": True, "path": rel}, 200)
        return
    if path.startswith(f"{_PREFIX}/skills/"):
        name = path.rsplit("/", 1)[-1]
        ws = _resolve_ws(q.get("workspace", ""))
        skill_md, st, err = _skill_md_path(ws, name)
        target = skill_md.parent if skill_md is not None else None
        effective = _skill_effective_entry(ws, name)
        if effective is not None and effective.origin == "projection":
            h.send_error(
                409,
                "skill is a newer replicated projection; delete the source on its owning host",
            )
            return
        if effective is None or target is None or not target.is_dir() or not (target / "SKILL.md").is_file():
            h.send_error(404, "unknown skill")
            return
        shutil.rmtree(target)
        h._write_json({"ok": True, "skill": name}, 200)
        return
    if path == f"{_PREFIX}/memory/file":
        ws = _resolve_ws(q.get("workspace", ""))
        rel = q.get("path", "")
        target, _st, _err = _safe_source_write_rel(ws.memory, rel) if rel else (None, 400, "")
        if target is None or not target.is_file():
            h.send_error(404, "unknown memory file")
            return
        target.unlink()
        h._write_json({"ok": True, "path": rel}, 200)
        return
    h.send_error(404)


def _repo_paths(h: Any, method: str, path: str,
                query: dict[str, str]) -> None:
    """``GET``/``PUT /v1/workspaces/<ws>/repo-paths`` — the backend for
    ``<host>/host_paths.json`` (klanker#155; the desktop settings modal
    previously faked this in localStorage).

    Operator surface: admin/cookie callers always; a device token only
    when it names the ws execution.owner — guests never read or write
    host-local checkout paths."""
    from agents_relay.http_adapter import _check_secret

    if not _check_secret(h, h.relay_secret, query):
        h.send_error(401, "unauthorized")
        return
    parts = path.split("/")
    ws_id = parts[3] if len(parts) == 5 else ""
    if not ws_id:
        h.send_error(404)
        return
    from agents_workspace import Host

    host = Host.from_env()
    try:
        ws = host.workspace(ws_id)
    except Exception:  # noqa: BLE001
        h.send_error(404, "unknown workspace")
        return
    ctx = h._auth_ctx() if hasattr(h, "_auth_ctx") else {}
    if ctx.get("kind") == "device":
        owner = str(
            (getattr(ws, "execution", None) or {}).get("owner") or "")
        if not owner or str(ctx.get("device_id") or "") != owner:
            h.send_error(403, "repo-paths is owner/admin only")
            return
    if method == "GET":
        paths = (host.read_host_paths().get(ws_id) or {})
        h._write_json({"ok": True, "workspace": ws_id, "paths": paths},
                      200)
        return
    if method == "PUT":
        body = h._read_json()
        if body is None:
            return
        items = body.get("paths")
        if not isinstance(items, dict):
            # flat {slug: path} bodies are accepted too
            items = {k: v for k, v in body.items()
                     if isinstance(k, str) and isinstance(v, str)
                     and k != "workspace"}
        try:
            for slug, target in items.items():
                host.set_host_repo_path(str(slug), str(target),
                                        ws_id=ws_id)
        except (TypeError, ValueError) as exc:
            h.send_error(400, str(exc))
            return
        paths = (host.read_host_paths().get(ws_id) or {})
        h._write_json({"ok": True, "workspace": ws_id, "paths": paths},
                      200)
        return
    h.send_error(405)


def _member_profile_self_id(ws: Any, rows: list[dict[str, Any]], ctx: dict[str, Any]) -> str:
    """Resolve ``member=self`` from authenticated context only.

    Request bodies never carry identity.  Device callers map to their device
    id.  Cookie callers map first to the direct cookie user id, then to an
    active ``known_as(web, <cookie-user>)`` binding.  There is deliberately
    no owner fallback: a cookie proves operator access to this host, not a
    durable human identity, and must not silently become a different member.
    Master-secret admin callers likewise have no durable human identity and
    must name a member explicitly.
    """
    ids = {str(row.get("id") or "") for row in rows}
    kind = str(ctx.get("kind") or "")
    if kind == "device":
        return str(ctx.get("device_id") or "")
    if kind != "cookie":
        return ""
    web_user = str(ctx.get("user") or "").strip()
    if web_user and web_user in ids:
        return web_user
    if web_user:
        try:
            from agents_workspace.members import find_member_by_known_as

            bound = find_member_by_known_as(ws, "web", web_user)
            if isinstance(bound, dict):
                return str(bound.get("id") or "")
        except Exception:  # noqa: BLE001 - fall through to owner fallback
            pass
    return ""


def _member_profile_route(h: Any, method: str, path: str,
                          query: dict[str, str]) -> None:
    """``GET|PUT /v1/workspaces/<ws>/members/<id|self>/profile``.

    Bounded member speaker cards are collaboration metadata. Host devices
    and operator credentials may manage cards; other device roles are denied.
    """
    from agents_relay.http_adapter import _check_secret

    if not _check_secret(h, h.relay_secret, query):
        h.send_error(401, "unauthorized")
        return
    parts = path.split("/")
    ws_id = urllib.parse.unquote(parts[3] if len(parts) == 7 else "")
    raw_member = urllib.parse.unquote(parts[5] if len(parts) == 7 else "")
    if not ws_id or not raw_member:
        h.send_error(404)
        return
    from agents_workspace import Host
    from agents_workspace.members import (
        read_members, set_member_profile, validate_member_profile)

    try:
        ws = Host.from_env().workspace(ws_id)
    except Exception:  # noqa: BLE001
        h.send_error(404, "unknown workspace")
        return
    ctx = h._auth_ctx() if hasattr(h, "_auth_ctx") else {}
    kind = str(ctx.get("kind") or "")
    if kind == "device":
        role = str(ctx.get("role") or "")
        if role != "host":
            h.send_error(403, "device role cannot manage member profiles")
            return
    rows = read_members(ws)
    member_id = raw_member
    if raw_member == "self":
        member_id = _member_profile_self_id(ws, rows, ctx)
        if not member_id:
            h.send_error(404, "authenticated caller has no member binding")
            return
    row = next((m for m in rows if str(m.get("id") or "") == member_id), None)
    if row is None:
        h.send_error(404, "unknown workspace member")
        return
    if method == "GET":
        h._write_json(
            {"ok": True, "workspace": ws_id, "member": dict(row),
             "profile": dict(row.get("profile") or {})},
            200,
        )
        return
    if method != "PUT":
        h.send_error(405)
        return
    body = h._read_json()
    if body is None:
        return
    raw_profile = body.get("profile")
    if raw_profile is None:
        raw_profile = {
            key: body.get(key)
            for key in ("display_name", "language", "tone", "style_note")
            if key in body
        }
    if not isinstance(raw_profile, dict):
        h.send_error(400, "profile must be an object")
        return
    try:
        # Validate here as well so the error is a clean 400 before registry
        # lookup/write; set_member_profile performs the authoritative write.
        validate_member_profile(raw_profile)
        updated = set_member_profile(ws, member_id, raw_profile)
    except KeyError:
        h.send_error(404, "unknown workspace member")
        return
    except (TypeError, ValueError) as exc:
        h.send_error(400, str(exc))
        return
    h._write_json(
        {"ok": True, "workspace": ws_id, "member": dict(updated),
         "profile": dict(updated.get("profile") or {})},
        200,
    )


# --- plugin dist statics: ``/plugins/<id>/dist/*`` -------------------------
#
# Plugin dist trees are untrusted content on a trusted origin, so they get
# the strict L2 baseline; ``connect-src 'self'`` for delta-stream SSE is a
# later addition once a plugin actually needs it. The graft owns the mount
# outright — matched requests never fall through to the relay's static
# catch-all. Static files stay public like the ``_web`` surface (auth lives
# on ``/v1/*`` + the login cookie); the only gate is ``web_enabled`` —
# ``--no-auth`` means no static surface at all, so the branch answers a
# loud 404 rather than silently serving.
_PLUGIN_DIST_CSP = (
    "default-src 'none'; script-src {own}; connect-src 'none'; "
    "style-src {own} 'unsafe-inline'; img-src {own} data:; font-src {own}; "
    "frame-ancestors {app}"
)
# The desktop app shows plugins of a server from an address of its own.
_DESKTOP_APP = ("tauri://localhost http://tauri.localhost https://tauri.localhost "
                "http://localhost:* http://127.0.0.1:*")


def _plugin_csp(h: Any, folder: str) -> str:
    """The rule for one plugin window: only its own files.

    The window has no origin of its own (sandboxed), and Safari then matches
    ``'self'`` with nothing: the page stays white. So its address is named.

    ``frame-ancestors`` names who may show it. A proxy in front often adds
    ``X-Frame-Options: DENY`` to everything; browsers ignore that one when
    ``frame-ancestors`` is there.
    """
    own = app = "'self'"
    host = str(h.headers.get("Host") or "").strip()
    if re.fullmatch(r"[A-Za-z0-9.-]+(:\d+)?|\[[0-9A-Fa-f:]+\](:\d+)?", host):
        path = f"{host}/plugins/{urllib.parse.quote(urllib.parse.unquote(folder), safe='@')}/dist/"
        own = f"'self' https://{path} http://{path}"
        app = f"'self' https://{host} http://{host}"
    return _PLUGIN_DIST_CSP.format(own=own, app=f"{app} {_DESKTOP_APP}")

# Mirrors agents_relay.web._MIME (which lacks .mjs) — the graft owns its own
# response so an upstream gap cannot downgrade vendored ESM to octet-stream.
_STATIC_MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".txt": "text/plain; charset=utf-8",
    ".woff2": "font/woff2",
}
_STATIC_NO_CACHE = frozenset({".html", ".js", ".mjs", ".css", ".webmanifest"})


def _web_statics_enabled(h: Any) -> bool:
    """Mirror the relay static gate: ``RELAY_WEB_TOKEN`` set -> statics on."""
    try:
        from agents_relay.web import web_enabled

        cfg = h._cfg() if hasattr(h, "_cfg") else None
        return bool(cfg is not None and web_enabled(cfg))
    except Exception:  # noqa: BLE001 - fail closed like a disabled surface
        return False


def _send_static_file(h: Any, target: Path, *, csp: str) -> None:
    try:
        data = target.read_bytes()
    except OSError:
        h.send_error(404)
        return
    suffix = target.suffix.lower()
    cache = ("no-cache" if suffix in _STATIC_NO_CACHE
             else "public, max-age=86400")
    h.send_response(200)
    h.send_header("Content-Type",
                  _STATIC_MIME.get(suffix, "application/octet-stream"))
    h.send_header("Content-Length", str(len(data)))
    h.send_header("Cache-Control", cache)
    if csp:
        h.send_header("Content-Security-Policy", csp)
    h.send_header("X-Content-Type-Options", "nosniff")
    h.end_headers()
    h.wfile.write(data)


def _serve_jailed(h: Any, root: Path, rel: str, *, csp: str) -> None:
    """Serve ``root/<rel>`` confined by ``_safe_write_rel``.

    Directory requests resolve to ``index.html`` (``serve_static``
    semantics); there is deliberately no SPA fallback."""
    rel = rel.strip("/")
    if not rel:
        rel = "index.html"
    target, status, err = _safe_write_rel(root, rel)
    if target is None:
        h.send_error(status, err)
        return
    if target.is_dir():
        target = target / "index.html"
    # _safe_write_rel only walks the components of ``rel``; a symlinked
    # index.html appended above would slip past it, so re-check the final
    # file (spec: symlinks/reparse points denied).
    if _is_reparse_or_symlink(target):
        h.send_error(403, "symlink/reparse component denied")
        return
    if not target.is_file():
        h.send_error(404)
        return
    _send_static_file(h, target, csp=csp)


def _handle_token_query(h: Any, token: str) -> bool:
    from agents_relay.web import handle_token_query

    return bool(handle_token_query(h, token))


def _serve_plugin_dist(h: Any, path: str, query: dict[str, str]) -> bool:
    """``/plugins/<id>@<ws>/dist/*`` -> the plugin as that workspace has it.

    The workspace is part of the path, so files a page loads by a relative
    address come from the same workspace. Without it the request maps like the
    rest of the klanker graft: ``?workspace=<id>`` when present, else
    ``Workspace.from_env()`` (the ws ``klanker serve`` exported into
    ``AGENTS_WORKSPACE`` at boot).
    """
    rest = path[len("/plugins/"):]
    folder, _, tail = rest.partition("/")
    plugin_id, _, ws_ref = folder.partition("@")
    if tail != "dist" and not tail.startswith("dist/"):
        h.send_error(404)
        return True
    from agents_workspace.fileoverlay import projection_root

    from .kernel import plugin_home
    from .kernel.plugin_server import copy_dir
    from .kernel.plugins import MANIFEST_FILENAME, _PLUGIN_ID_RE

    if not _PLUGIN_ID_RE.match(plugin_id):
        h.send_error(400, f"invalid plugin id: {plugin_id!r}")
        return True
    try:
        ws = _resolve_ws(urllib.parse.unquote(ws_ref) or str(query.get("workspace") or ""))
    except Exception:  # noqa: BLE001 - unresolvable selector is a 404
        h.send_error(404, "unknown workspace")
        return True
    found = plugin_home.find(ws, plugin_id)
    if found is None:
        h.send_error(404, "unknown plugin")
        return True
    # A plugin that may run something shows only the files that were agreed to.
    plugin_dir = copy_dir(ws, plugin_id)
    if not (plugin_dir / MANIFEST_FILENAME).is_file():
        # Its files may be split between this computer and what others sent.
        home, files = found
        plugin_dir = home.root / plugin_id
        path = files.get(f"dist/{tail[len('dist'):].strip('/') or 'index.html'}")
        if path is not None and not path.is_relative_to(plugin_dir):
            plugin_dir = projection_root(home.root) / plugin_id
    _serve_jailed(h, plugin_dir / "dist", tail[len("dist"):],
                  csp=_plugin_csp(h, folder))
    return True


def _serve_plugin_statics(h: Any, path: str, query: dict[str, str]) -> bool:
    """GET branch for ``/plugins/<id>/dist/*``.  True when the request was
    consumed."""
    if path == "/plugins" or path.startswith("/plugins/"):
        if not _web_statics_enabled(h):
            h.send_error(404)
            return True
        return _serve_plugin_dist(h, path, query)
    return False


def _notification_create_route(h: Any, path: str, query: dict[str, str]) -> None:
    """Relay-compatible create lane with klanker's stricter plane inference.

    The wire contract stays exactly the relay contract (validation, status,
    aliases); the only semantic difference is that an omitted scope is resolved
    before relay's legacy ``workspace implies workspace-scope`` default, so a
    solo-workspace owner alert remains user-plane.
    """
    from agents_relay.http_adapter import _check_secret
    from agents_relay.turn import valid_id

    if not _check_secret(h, h.relay_secret, query):
        h.send_error(401, "unauthorized")
        return
    parts = path.rstrip("/").split("/")
    workspace_route = ""
    if len(parts) == 5 and parts[1] == "v1" and parts[2] == "workspaces" and parts[4] == "notifications":
        workspace_route = urllib.parse.unquote(parts[3])
    body = h._read_json()
    if body is None:
        return
    body_ws = str(body.get("workspace") or "").strip()
    ws_ref = workspace_route or body_ws
    if workspace_route and body_ws and body_ws != workspace_route:
        h.send_error(400, "workspace mismatch")
        return
    if ws_ref and not valid_id(ws_ref):
        h.send_error(400, f"invalid workspace id: {ws_ref!r}")
        return
    title = str(body.get("title") or "").strip()
    if not title:
        h.send_error(400, "title is required")
        return
    scope = str(body.get("scope") or "").strip().lower()
    if scope and scope not in ("user", "workspace"):
        h.send_error(400, "scope must be user or workspace")
        return
    from .notifsync import infer_notification_scope

    effective_scope = scope or infer_notification_scope({"workspace": ws_ref})
    raw_skip = body.get("skip_channels") or ()
    skip_channels = {str(item) for item in raw_skip} if isinstance(raw_skip, (list, tuple, set)) else ()
    from .notifsync import emit_klanker_notification

    record = emit_klanker_notification(
        type=str(body.get("type") or "system"),
        title=title,
        body=str(body.get("body") or ""),
        severity=str(body.get("severity") or ""),
        url=str(body.get("url") or ""),
        workspace=ws_ref,
        persona=str(body.get("persona") or ""),
        session=str(body.get("session") or ""),
        source=str(body.get("source") or "http"),
        ref_id=str(body.get("ref_id") or body.get("ref") or ""),
        dedupe_key=str(body.get("dedupe_key") or ""),
        target=str(body.get("target") or ""),
        deliver_spec=str(body.get("deliver_spec") or body.get("deliver") or body.get("deliver_to") or ""),
        skip_channels=skip_channels,
        emit_external=bool(body.get("emit_external", True)),
        scope=scope,
        _force_local=True,
    )
    h._write_json({"ok": True, "notification": record, "id": record.get("id")}, 201)


def _continue_route(h: Any, method: str, query: dict[str, str]) -> None:
    """GET: when a chat goes on after a usage limit. DELETE: it does not."""
    if not _operator_edge_allowed(h, query, "continue"):
        return
    from agents_workspace import Host

    from .interrupted_turns import stop_waiting, waiting_until

    session, ref = str(query.get("session") or ""), str(query.get("workspace") or "")
    host = Host.from_env()
    if not session or (ref and not host.workspace_exists(ref)):
        h._write_json({"ok": False, "error": "unknown chat"}, 404)
        return
    ws = host.workspace(ref) if ref else host.select_workspace()
    if method == "DELETE":
        stop_waiting(ws, session)
    h._write_json({"ok": True, "resume_at": waiting_until(ws, session)}, 200)


def _operator_edge_allowed(h: Any, query: dict[str, str], surface: str) -> bool:
    """Shared auth edge for workspace operator convenience routes."""
    from agents_relay.http_adapter import _check_secret

    try:
        if not _check_secret(h, h.relay_secret, query):
            h.send_error(401, "unauthorized")
            return False
    except Exception as exc:  # noqa: BLE001
        log.warning("operator edge auth failed for %s: %s", surface, exc)
        h.send_error(401, "unauthorized")
        return False
    try:
        ctx = h._auth_ctx() if hasattr(h, "_auth_ctx") else {}
    except Exception as exc:  # noqa: BLE001
        log.warning("operator edge auth context failed for %s: %s", surface, exc)
        h.send_error(403, f"{surface} is operator-only")
        return False
    if ctx.get("kind") == "device":
        h.send_error(403, f"{surface} is operator-only")
        return False
    return True


def _voice_config_route(h: Any, method: str, query: dict[str, str]) -> None:
    """Host voice configuration edge; snapshots never expose provider keys."""
    if not _operator_edge_allowed(h, query, "voice config"):
        return
    from agents_workspace import Host

    from . import speech

    host = Host.from_env()
    if method == "GET":
        h._write_json(speech.voice_config_snapshot(host), 200)
        return
    try:
        body = h._read_json()
    except ValueError as exc:
        h.send_error(400, str(exc))
        return
    if body is None:
        return
    try:
        snapshot = speech.update_voice_config(host, body)
    except ValueError as exc:
        h.send_error(400, str(exc))
        return
    _invalidate_relay_read_cache()
    h._write_json(snapshot, 200)


def _write_controlled_error(h: Any, status: int, error: str, detail: str = "") -> None:
    payload = {"ok": False, "error": f"{error}: {detail}" if detail else error}
    if detail:
        payload["detail"] = detail
    try:
        h._write_json(payload, status)
    except Exception:  # noqa: BLE001
        try:
            h.send_error(status, error)
        except Exception:  # noqa: BLE001
            pass


def _archive_failure(h: Any, surface: str, exc: Exception) -> None:
    log.exception("%s unavailable: %s", surface, exc)
    _write_controlled_error(h, 503, f"{surface} unavailable", str(exc))


def _archive_workspace(ws_ref: str):
    from agents_relay.workspaces import get_workspace
    from agents_workspace import Host

    host = Host.from_env()
    if ws_ref == "default" and not host.workspace_exists(ws_ref):
        rows = list(host.list_workspaces())
        if not rows:
            raise KeyError(ws_ref)
        try:
            selected = host.select_workspace()
        except ValueError as exc:
            raise KeyError(ws_ref) from exc
        selected_id = str(getattr(selected, "id", "") or "")
        for ws in rows:
            if str(ws.id) == selected_id:
                return ws
        raise KeyError(ws_ref)
    return get_workspace(ws_ref)


def _make_tree_writable(root: Path) -> None:
    """Best-effort: add the owner-write bit on every entry under ``root``.

    Windows ``shutil.move``/``rmtree`` fail with WinError 5 on read-only
    files (e.g. ufilesync ``projection/`` entries written with
    ``_atomic_write_readonly``).  Never raises — individual chmod
    failures are ignored because the delete retry path is the real gate.
    """

    def _chmod(p: Path) -> None:
        try:
            st = os.stat(p)
        except OSError:
            return
        if not st.st_mode & stat.S_IWRITE:
            try:
                os.chmod(p, st.st_mode | stat.S_IWRITE)
            except OSError:
                pass

    _chmod(root)
    try:
        walker = os.walk(root)
        for dirpath, dirnames, filenames in walker:
            for name in dirnames + filenames:
                _chmod(Path(dirpath) / name)
    except OSError:
        pass


def _delete_workspace_route(h: Any, ws_id: str, query: dict[str, str]) -> None:
    """DELETE /v1/workspaces/<ws_id> with Windows read-only/lock resilience.

    The relay adapter only catches ``ValueError`` around ``Host.delete`` —
    a read-only projection file or a transient SQLite lock surfaces as an
    uncaught ``PermissionError`` 500.  This route strips read-only bits
    first, retries through transient locks, and degrades persistent ones
    to a controlled 409.
    """
    if not _operator_edge_allowed(h, query, "workspace delete"):
        return
    from agents_relay.turn import valid_id
    from agents_workspace import Host

    if not valid_id(ws_id):
        _write_controlled_error(h, 400, f"invalid workspace id: {ws_id!r}")
        return
    if str(os.environ.get("AGENTS_WORKSPACE") or "").strip() == ws_id:
        _write_controlled_error(
            h, 409,
            f"cannot delete the selected workspace {ws_id!r} "
            "(unset AGENTS_WORKSPACE first)")
        return
    hard = str(query.get("hard") or "") == "1"
    try:
        host = Host.from_env()
        ws_root = host._workspaces_dir() / ws_id
        if ws_root.exists():
            _make_tree_writable(ws_root)
        out = None
        attempts = 12  # a sync round that is running ends within seconds
        for attempt in range(attempts):
            gc.collect()
            try:
                out = host.delete(ws_id, hard=hard)
                break
            except PermissionError:
                if attempt + 1 >= attempts:
                    raise
                time.sleep(min(0.15 * (attempt + 1), 0.5))
                gc.collect()
    except ValueError as exc:
        msg = str(exc)
        code = (409 if ("selected workspace" in msg
                        or "home workspace" in msg) else 400)
        _write_controlled_error(h, code, msg)
        return
    except (PermissionError, OSError) as exc:
        log.warning("workspace delete blocked by open file handles: %s", exc)
        _write_controlled_error(
            h, 409,
            "workspace files are currently in use — close open files or "
            "terminals and retry", str(exc))
        return
    try:
        from agents_relay.http_adapter import (
            _emit_relay_event, _invalidate_workspace_reads)

        try:
            _invalidate_workspace_reads()
        except Exception:  # noqa: BLE001 - cache invalidation is additive
            pass
        try:
            _emit_relay_event(
                "workspace.changed",
                {"action": "delete", "workspace": ws_id}, workspace=ws_id)
        except Exception:  # noqa: BLE001 - event bus is additive
            pass
    except Exception:  # noqa: BLE001 - event bus is additive
        pass
    h._write_json({"ok": True, "workspace": ws_id, "archived": str(out)}, 200)


def _archived_workspaces_route(h: Any, query: dict[str, str]) -> None:
    if not _operator_edge_allowed(h, query, "workspace archive"):
        return
    try:
        from agents_relay.workspaces import list_archived_workspaces

        rows = list_archived_workspaces()
        h._write_json({"ok": True, "workspaces": rows}, 200)
    except Exception as exc:  # noqa: BLE001
        _archive_failure(h, "workspace archive", exc)


def _archived_personas_route(h: Any, ws_ref: str, query: dict[str, str]) -> None:
    if not _operator_edge_allowed(h, query, "persona archive"):
        return
    try:
        from agents_relay.turn import valid_id

        if not valid_id(ws_ref):
            h.send_error(400, f"invalid workspace id: {ws_ref!r}")
            return
        try:
            ws = _archive_workspace(ws_ref)
        except KeyError:
            h.send_error(404, "unknown workspace")
            return
        from agents_relay.workspaces import list_archived_personas

        rows = list_archived_personas(ws)
        h._write_json({"ok": True, "personas": rows}, 200)
    except Exception as exc:  # noqa: BLE001
        _archive_failure(h, "persona archive", exc)


def _workspace_route_parts(path: str, tail: str) -> str:
    """Return the workspace id for ``/v1/workspaces/<ws>/<tail>`` else ``""``."""
    parts = path.rstrip("/").split("/")
    if len(parts) == 5 and parts[1] == "v1" and parts[2] == "workspaces" and parts[4] == tail:
        return urllib.parse.unquote(parts[3])
    return ""


def _omnisearch_route(h: Any, path: str, query: dict[str, str]) -> None:
    """``GET /v1/workspaces/<ws>/omnisearch`` — unified memory/tree/traces/docs search.

    Omnisearch is an additive convenience projection. A missing optional
    agents-memory lane is a 503 with an empty result set, never a handler
    crash that would take the surrounding relay route down with it.
    """
    ws_id = _workspace_route_parts(path, "omnisearch")
    if not ws_id:
        h.send_error(404)
        return
    if not _operator_edge_allowed(h, query, "omnisearch"):
        return
    try:
        ws = _resolve_ws(ws_id)
    except Exception:  # noqa: BLE001 - workspace lookup is the route boundary
        h.send_error(404, "unknown workspace")
        return
    q = str(query.get("q") or "").strip()
    try:
        limit = max(1, min(50, int(query.get("limit") or 12)))
    except (TypeError, ValueError):
        h.send_error(400, "invalid limit")
        return
    if not q:
        h._write_json({"ok": True, "workspace": ws.id, "query": "", "results": []}, 200)
        return
    try:
        import inspect

        from agents_memory.omnisearch import omnisearch

        kwargs = {}
        if str(query.get("everywhere") or "") == "1":
            try:
                params = inspect.signature(omnisearch).parameters
                supports_everywhere = "everywhere" in params or any(
                    p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
            except (TypeError, ValueError):
                supports_everywhere = False
            if supports_everywhere:
                kwargs["everywhere"] = True
        payload = omnisearch(q, limit=limit, workspace=ws, **kwargs)
    except Exception as exc:  # noqa: BLE001 - optional search planes fail soft
        h._write_json(
            {"ok": False, "workspace": ws.id, "query": q, "results": [],
             "error": f"omnisearch unavailable: {type(exc).__name__}: {exc}"},
            503,
        )
        return
    rows = payload.get("hits") if isinstance(payload, dict) else []
    results = []
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict):
            continue
        plane = str(row.get("plane") or row.get("source") or "")
        ref = str(row.get("ref") or row.get("path") or row.get("id") or "")
        out = {
            "source": plane,
            "title": str(row.get("title") or ref or "untitled"),
            "path": ref,
            "snippet": str(row.get("snippet") or ""),
            "score": row.get("score") if isinstance(row.get("score"), (int, float)) else 0,
        }
        if kwargs.get("everywhere"):
            out["workspace"] = str(row.get("workspace") or "")
        results.append(out)
    h._write_json({"ok": True, "workspace": ws.id, "query": q, "results": results[:limit]}, 200)


def _public_workspace_job(row: dict[str, Any]) -> dict[str, Any]:
    out = dict(row or {})
    status = str(out.get("status") or "queued").lower()
    if status == "stopped":
        status = "cancelled"
    out["status"] = status
    out.setdefault("id", str(out.get("session") or out.get("session_id") or ""))
    out.setdefault("prompt", str(out.get("goal") or ""))
    out.setdefault("summary", str(out.get("result") or out.get("reply_summary") or ""))
    return out


def _public_supervised_job(row: dict[str, Any]) -> dict[str, Any]:
    """ORCH job wire shape for one RunSupervisor manifest."""
    run_id = str(row.get("run_id") or "")
    return {
        "run_id": run_id,
        "job_id": str(row.get("job_id") or run_id),
        "id": str(row.get("job_id") or run_id),
        "persona": str(row.get("persona") or ""),
        "session_id": str(row.get("session_id") or ""),
        "mode": str(row.get("mode") or "interactive"),
        "status": str(row.get("status") or ""),
        "started_at": row.get("started_at"),
        "updated_at": row.get("updated_at"),
        "last_seq": int(row.get("last_seq") or 0),
        "mission_id": str(row.get("mission_id") or ""),
        "specialist_id": str(row.get("specialist_id") or ""),
        "title": str(row.get("title") or ""),
        "prompt": str(row.get("title") or ""),
        "step_summary": str(row.get("step_summary") or ""),
        "summary": str(row.get("step_summary") or ""),
        "trigger_id": str(row.get("trigger_id") or ""),
        "turns": list(row.get("turns") or []),
        "artifacts": list(row.get("artifacts") or []),
        "error": str(row.get("error") or ""),
    }


def _is_plain_interactive_row(row: dict[str, Any]) -> bool:
    return (
        str(row.get("mode") or "interactive").lower() == "interactive"
        and not row.get("mission_id")
        and not row.get("specialist_id")
        and not row.get("trigger_id")
    )


def _supervised_workspace_jobs(ws, *, include_interactive: bool = False) -> list[dict[str, Any]]:
    try:
        from agents_relay.run_supervisor import RunSupervisor

        supervisor = RunSupervisor(ws.relay_state / "runs")
        rows = [_public_supervised_job(row) for row in supervisor.list_runs(ws_id=ws.id)]
    except Exception:  # noqa: BLE001 - legacy compatibility rows still surface below
        return []
    if include_interactive:
        return rows
    return [row for row in rows if not _is_plain_interactive_row(row)]


def _workspace_job_store(ws):
    from agents_relay.workspaces import _session_store

    return _session_store(ws)


def _cancel_workspace_job(h: Any, ws, job_id: str) -> None:
    """Cancel one legacy goal-session job through the unified turn-control seam."""
    from agents_relay.coding_jobs import get_job

    job = get_job(ws, job_id)
    if job is None:
        h.send_error(404, "unknown job")
        return
    status = str(job.get("status") or "").lower()
    if status not in ("queued", "running"):
        h.send_error(409, f"job is already {status or 'terminal'}")
        return

    stopped: list[str] = []
    body = {"workspace": ws.id, "session": job_id, "run": job_id}
    stop_hook = getattr(h, "web_turn_stop_hook", None)
    if callable(stop_hook):
        stopped.extend(str(item) for item in (stop_hook(body, h) or []) if str(item))
    try:
        from agents_relay.web import _ACTIVE, _ACTIVE_LOCK

        with _ACTIVE_LOCK:
            for key, entry in list(_ACTIVE.items()):
                meta = entry.get("meta") or {}
                if str(meta.get("workspace") or "") != str(ws.id):
                    continue
                if str(meta.get("session") or "") != job_id:
                    continue
                entry["cancel"].set()
                if key not in stopped:
                    stopped.append(key)
    except Exception:  # noqa: BLE001 - the kernel control seam above remains authoritative
        pass

    try:
        store = _workspace_job_store(ws)
        rec = store.get(job_id, persona=str(job.get("persona") or ""))
        if rec is None:
            rec = store.get(job_id)
        if rec is not None:
            rec.status = "cancelled"
            if not getattr(rec, "result", ""):
                rec.result = "cancelled"
            store.put(rec, persona=str(job.get("persona") or ""))
    except Exception as exc:  # noqa: BLE001 - loud HTTP failure, never a false cancel ack
        h.send_error(500, f"cancel state write failed: {exc}")
        return
    try:
        from agents_relay.events import emit_event

        emit_event("run.done", {"id": job_id, "status": "cancelled"}, workspace=ws.id)
    except Exception:  # noqa: BLE001 - cancellation itself is already durable
        pass
    out = _public_workspace_job({**job, "status": "cancelled"})
    h._write_json({"ok": True, "job": out, "stopped": stopped}, 200)


def _workspace_jobs_route(h: Any, method: str, path: str, query: dict[str, str]) -> None:
    """Workspace-scoped compatibility lane over goal-session jobs.

    ``GET /v1/workspaces/<ws>/jobs`` lists active+recent rows;
    ``POST /v1/workspaces/<ws>/jobs/<id>/cancel`` cancels one row.
    """
    parts = path.rstrip("/").split("/")
    if len(parts) not in (5, 7) or parts[1] != "v1" or parts[2] != "workspaces" or parts[4] != "jobs":
        h.send_error(404)
        return
    ws_id = urllib.parse.unquote(parts[3])
    if not _operator_edge_allowed(h, query, "job control"):
        return
    try:
        ws = _resolve_ws(ws_id)
    except Exception:  # noqa: BLE001
        h.send_error(404, "unknown workspace")
        return
    if method == "GET" and len(parts) == 5:
        rows = _supervised_workspace_jobs(
            ws, include_interactive=(str(query.get("include_interactive") or "") == "1")
        )
        seen = {str(row.get("job_id") or row.get("run_id") or row.get("id") or "") for row in rows}
        try:
            from agents_relay.coding_jobs import list_jobs

            for row in [_public_workspace_job(row) for row in list_jobs(ws)]:
                key = str(row.get("job_id") or row.get("run_id") or row.get("id") or "")
                if key and key in seen:
                    continue
                rows.append(row)
                if key:
                    seen.add(key)
        except Exception as exc:  # noqa: BLE001
            if not rows:
                h._write_json({"ok": False, "workspace": ws.id, "jobs": [], "error": str(exc)}, 503)
                return
        mission_filter = str(query.get("mission_id") or "").strip()
        specialist_filter = str(query.get("specialist_id") or "").strip()
        if mission_filter:
            rows = [row for row in rows if str(row.get("mission_id") or "") == mission_filter]
        if specialist_filter:
            rows = [row for row in rows if str(row.get("specialist_id") or row.get("persona") or "") == specialist_filter]
        rows.sort(key=lambda row: str(row.get("created_at") or row.get("updated_at") or ""), reverse=True)
        h._write_json({"ok": True, "workspace": ws.id, "jobs": rows}, 200)
        return
    if method == "POST" and len(parts) == 7 and parts[6] == "message":
        job_id = urllib.parse.unquote(parts[5])
        body = h._read_json() or {}
        try:
            from . import jobs

            out = jobs.message_job(ws, job_id, str(body.get("text") or ""))
        except KeyError as exc:
            h.send_error(404, str(exc).strip("'"))
            return
        except ValueError as exc:
            h.send_error(400, str(exc))
            return
        except Exception as exc:  # noqa: BLE001
            from .delegation import DelegationError

            if isinstance(exc, DelegationError):
                h.send_error(exc.status, exc.message)
            else:
                h.send_error(500, f"job message failed: {exc}")
            return
        h._write_json(out, 200)
        return
    if method == "POST" and len(parts) == 7 and parts[6] == "cancel":
        job_id = urllib.parse.unquote(parts[5])
        if not job_id:
            h.send_error(400, "job id is required")
            return
        try:
            from agents_relay.run_supervisor import RunSupervisor

            supervisor = RunSupervisor(ws.relay_state / "runs")
            supervised = supervisor.get_run(job_id)
        except Exception:  # noqa: BLE001 - fall through to the legacy lane
            supervisor = None
            supervised = None
        if supervised is not None:
            from agents_relay.web import cancel_run

            outcome = cancel_run(job_id, workspace=ws.id)
            if outcome is None:
                h.send_error(404, "unknown job")
                return
            if outcome.get("already_terminal"):
                h.send_error(409, f"job is already {outcome.get('status') or 'terminal'}")
                return
            latest = supervisor.get_run(job_id) if supervisor is not None else None
            job = _public_supervised_job(latest or {**supervised, "status": "canceled"})
            job["status"] = str(job.get("status") or "canceled")
            h._write_json({
                "ok": True,
                "job": job,
                "run_id": job_id,
                "status": job["status"],
                "worker_terminated": bool(outcome.get("worker_terminated")),
            }, 200)
            return
        _cancel_workspace_job(h, ws, job_id)
        return
    h.send_error(405)


def _bind_host_info(h: Any) -> tuple[str, int]:
    """Best local evidence for the relay bind address (host, port)."""
    host = ""
    port = 0
    server = getattr(h, "server", None)
    try:
        addr = getattr(server, "server_address", None)
        if addr:
            host = str(addr[0] or "")
            port = int(addr[1] or 0)
    except (AttributeError, IndexError, TypeError, ValueError):
        pass
    cfg = None
    try:
        cfg_fn = getattr(h, "_cfg", None)
        cfg = cfg_fn() if callable(cfg_fn) else None
    except Exception:  # noqa: BLE001
        cfg = None
    if not host:
        host = str(getattr(cfg, "relay_host", "") or os.environ.get("RELAY_HOST", "") or "127.0.0.1")
    if not port:
        try:
            port = int(getattr(cfg, "relay_port", 0) or os.environ.get("RELAY_PORT", 0) or 8787)
        except (TypeError, ValueError):
            port = 8787
    return host, port


def _loopback_only_bind(host: str) -> bool:
    text = str(host or "").strip().lower().rstrip(".")
    if text in ("localhost", "localhost.localdomain"):
        return True
    try:
        ip = ipaddress.ip_address(text.strip("[]"))
    except ValueError:
        return False
    # 0.0.0.0/:: are unspecified wildcard binds, not loopback-only binds.
    return bool(ip.is_loopback)


def _unspecified_bind(host: str) -> bool:
    try:
        return bool(ipaddress.ip_address(str(host or "").strip().strip("[]")).is_unspecified)
    except ValueError:
        return False


def _remote_pair_url_parts(h: Any) -> tuple[str, dict[str, Any]]:
    """Use the relay's advertised-base machinery for owner-fleet pair links."""
    try:
        from agents_relay.http_adapter import _pair_advertisement

        cfg_fn = getattr(h, "_cfg", None)
        cfg = cfg_fn() if callable(cfg_fn) else None
        base, meta = _pair_advertisement(h, cfg, "remote")
        if not str(base or "").strip():
            raise ValueError("empty relay pair advertisement base")
    except Exception:  # noqa: BLE001 - tests/minimal embedders still need absolute links
        base = (os.environ.get("AGENTS_RELAY_PUBLIC_URL", "")
                or os.environ.get("AGENTS_RELAY_URL", "") or "").strip().rstrip("/")
        substituted = False
        if not base:
            bind_host, port = _bind_host_info(h)
            try:
                from agents_relay.http_adapter import detect_non_loopback_ipv4

                detected = detect_non_loopback_ipv4()
            except Exception:  # noqa: BLE001
                detected = ""
            needs_interface = _loopback_only_bind(bind_host) or _unspecified_bind(bind_host)
            substituted = bool(detected and needs_interface)
            host = detected if substituted else bind_host
            if _loopback_only_bind(host) or _unspecified_bind(host) or not host:
                host = "127.0.0.1"
            base = f"http://{host}:{port}"
        meta = {"advertised_url": base,
                "loopback_warning": _loopback_only_bind(urllib.parse.urlsplit(base).hostname or ""),
                "loopback_substituted": substituted}
    bind_host, _port = _bind_host_info(h)
    meta = dict(meta or {})
    meta["advertised_url"] = str(meta.get("advertised_url") or base).rstrip("/")
    meta["bind_host"] = bind_host
    meta["loopback_only"] = _loopback_only_bind(bind_host)
    return str(base).rstrip("/"), meta


def _machine_online(machine: dict) -> bool:
    """Best-effort live edge state for one canonical machine row."""
    if machine.get("is_self"):
        return True
    credentials = {str(d) for d in (machine.get("eligible_channel_ids") or []) if d}
    try:
        from agents_relay import channel as _ch

        hub = _ch.hub()
        connected = {str(d) for d in (hub.connected_devices() or [])}
        if credentials & connected:
            return True
    except Exception:  # noqa: BLE001 - relay hub absent in narrow unit tests
        pass
    host_id = str(machine.get("host_id") or "")
    try:
        rt = _runtime()
        if rt is not None and host_id and rt.client_connected(host_id):
            return True
    except Exception:  # noqa: BLE001
        pass
    try:
        user_rt = _user_runtime()
        if user_rt is not None and host_id and user_rt.client_connected(host_id):
            return True
    except Exception:  # noqa: BLE001
        pass
    return False


def _canonical_machine_rows(host, uid: str, *, strict: bool = True) -> list[dict]:
    """Deduplicated canonical execution-machine rows in the devices API shape.

    ``credential_ids``/``binding_ids`` are historical machine evidence only;
    transport selection and liveness use ``eligible_channel_ids``. Reset hub
    spellings stay in typed ``host_id_aliases`` and are never credentials.
    """
    from .fleet import _dismissed
    from .ownership import project_user_fleet, read_device_sync

    cfg = read_device_sync(host).get("devices", {})
    own_host = str(host.host_id() or "")
    rows = []
    machines = list(project_user_fleet(host, uid, strict=strict).get("machines") or [])
    for machine in machines:
        if _dismissed(machine) or machine.get("execution_alias_of"):
            continue
        host_id = str(machine.get("host_id") or "")
        credentials = [str(d) for d in (machine.get("binding_ids") or machine.get("credential_ids") or []) if str(d)]
        eligible = [str(d) for d in (machine.get("eligible_channel_ids") or []) if str(d)]
        device_id = eligible[0] if eligible else (credentials[0] if credentials else host_id)
        display = str(machine.get("display_name") or host_id or device_id)
        local_cfg = {}
        for key in [host_id, *credentials]:
            value = cfg.get(key)
            if isinstance(value, dict):
                local_cfg = value
                break
        role = str(machine.get("role") or "host")
        host_kind = str(machine.get("host_kind") or "").strip().lower()
        advertised_url = str(machine.get("advertised_url") or "").strip().rstrip("/")
        if host_id == own_host and (not host_kind or not advertised_url):
            try:
                from .hub_topology import detect_host_kind

                prof = detect_host_kind(host)
                if not host_kind:
                    host_kind = str(prof.get("host_kind") or "")
                if not advertised_url:
                    advertised_url = str(prof.get("advertised_url") or "")
            except Exception:  # noqa: BLE001
                pass
        row = {
            "host_id": host_id,
            "device_id": device_id,
            "label": display,
            "display_name": display,
            "role": role,
            "is_hub": role == "hub",
            "host_kind": host_kind,
            "is_server": host_kind == "server",
            "advertised_url": advertised_url,
            "is_self": bool(machine.get("is_self")) or host_id == own_host,
            "os": str(machine.get("os") or ""),
            "pubkey": str(machine.get("pubkey") or ""),
            "credential_ids": credentials,
            "binding_ids": list(credentials),
            "host_id_aliases": sorted(str(item) for item in (machine.get("host_id_aliases") or []) if str(item)),
            "eligible_channel_ids": list(eligible),
            "capabilities": machine.get("capabilities") if isinstance(machine.get("capabilities"), (list, dict)) else [],
            "status": str(machine.get("status") or "active"),
            "sync_mode": str(local_cfg.get("sync_mode") or machine.get("sync_mode") or "full"),
            "excluded_workspaces": list(local_cfg.get("excluded_workspaces")
                                        or machine.get("excluded_workspaces") or []),
            "paired_at": str(machine.get("paired_at") or ""),
            "revoked_at": str(machine.get("revoked_at") or ""),
            "transport_known": bool(credentials),
        }
        row["online"] = _machine_online(row)
        rows.append(row)
    rows.sort(key=lambda row: (not row["is_self"], str(row.get("display_name") or "").lower(),
                               str(row.get("host_id") or "")))
    return rows


def _device_workspace_catalog(host, uid: str) -> list[dict]:
    """Union of active replicated catalog entries and local workspaces."""
    out: dict[str, dict] = {}
    if uid:
        try:
            from .ownership import read_user_workspaces

            for row in read_user_workspaces(host, uid):
                ws_id = str(row.get("workspace_id") or "")
                if ws_id and str(row.get("status") or "active") == "active" \
                        and not row.get("deleted_at"):
                    out[ws_id] = {"id": ws_id, "label": str(row.get("label") or ws_id)}
        except Exception:  # noqa: BLE001 - local registry union below remains truthful
            pass
    try:
        from agents_workspace import Workspace

        for ws in Workspace.list_all():
            ws_id = str(getattr(ws, "id", "") or "")
            if ws_id:
                local_label = str(getattr(ws, "label", "") or "").strip()
                prev_label = str((out.get(ws_id) or {}).get("label") or "").strip()
                chosen = (
                    local_label
                    if local_label and (local_label != ws_id or not prev_label)
                    else (prev_label or ws_id)
                )
                out[ws_id] = {"id": ws_id, "label": chosen}
    except Exception:  # noqa: BLE001 - catalog read is additive
        pass
    return [out[key] for key in sorted(out)]


def _canonical_device_row(host, uid: str, target: str) -> dict | None:
    target = str(target or "").strip()
    if not uid or not target:
        return None
    for row in _canonical_machine_rows(host, uid, strict=False):
        if target in (row.get("host_id"), row.get("device_id")) \
                or target in (row.get("credential_ids") or []) \
                or target in (row.get("binding_ids") or []) \
                or target in (row.get("host_id_aliases") or []) \
                or target in (row.get("eligible_channel_ids") or []):
            return row
    return None


def _device_identity_ids(target: str, *rows: dict) -> set[str]:
    """Union target/device/host/credential ids for one owner-fleet machine."""
    ids = {str(target or "").strip()} if str(target or "").strip() else set()
    for row in rows:
        if not isinstance(row, dict):
            continue
        for key in ("device_id", "host_id"):
            value = str(row.get(key) or "").strip()
            if value:
                ids.add(value)
        for key in ("credential_ids", "binding_ids", "host_id_aliases", "eligible_channel_ids"):
            for cid in (row.get(key) or []):
                cid = str(cid or "").strip()
                if cid:
                    ids.add(cid)
    return ids


def _purge_device_from_workspaces(host, ids: set[str]) -> None:
    """Remove dead device ids from every workspace sync_hosts projection."""
    wanted = {str(item or "").strip() for item in (ids or set()) if str(item or "").strip()}
    if not wanted:
        return
    try:
        from agents_workspace import Workspace

        workspaces = Workspace.list_all()
    except Exception:  # noqa: BLE001 - purging is best-effort after the authoritative revoke
        return
    changed = False
    for ws in workspaces or []:
        try:
            current = [str(item).strip() for item in (getattr(ws, "sync_hosts", None) or ())
                       if str(item).strip()]
            if not any(item in wanted for item in current):
                continue
            keep = [item for item in current if item not in wanted]
            update = getattr(ws, "update", None)
            save = getattr(ws, "save", None)
            if callable(update):
                update(sync_hosts=keep)
                changed = True
            elif callable(save):
                try:
                    setattr(ws, "sync_hosts", tuple(keep))
                except Exception:  # noqa: BLE001 - mutable save implementations may already hold state
                    pass
                save()
                changed = True
            else:
                ws_id = str(getattr(ws, "id", "") or "")
                host_update = getattr(host, "update_workspace", None)
                if ws_id and callable(host_update):
                    host_update(ws_id, sync_hosts=keep)
                    changed = True
        except Exception as exc:  # noqa: BLE001 - one broken workspace must not block the rest
            log.warning("purge device ids from workspace %s failed: %s",
                        str(getattr(ws, "id", "") or "?"), exc)
    if changed:
        _invalidate_relay_read_cache()


def _workspace_live_sync_state(ws_id: str, policy: str = "") -> str:
    policy_text = str(policy or "local")
    state = "local" if policy_text in ("", "local") else "offline"
    try:
        rt = _runtime()
        user_rt = _user_runtime()
        is_hub_host = any(
            getattr(candidate, "_hub", None) is not None
            for candidate in (rt, user_rt)
            if candidate is not None
        )
        row = {}
        if rt is not None:
            row = (rt.workspace_states() or {}).get(str(ws_id)) or {}
        if row:
            state = str(row.get("state") or state)
            if is_hub_host and state == "waiting" \
                    and not str(row.get("error") or "").strip():
                state = "synced"
        elif is_hub_host and policy_text not in ("", "local"):
            state = "synced"
    except Exception:  # noqa: BLE001 - telemetry is additive
        pass
    return state


def _resolve_origin_host_label(host, origin_host_id: str, owner_uid_val: str = "") -> str:
    origin_host_id = str(origin_host_id or "").strip()
    if not origin_host_id:
        return ""
    try:
        own_host_id = str(host.host_id() or "").strip()
    except Exception:  # noqa: BLE001 - host identity is best-effort here
        own_host_id = ""
    if origin_host_id == own_host_id:
        try:
            host_label = getattr(host, "host_label", None)
            label = str(host_label() if callable(host_label) else host_label or "").strip()
        except Exception:  # noqa: BLE001 - fall back to the stable id
            label = ""
        return label or origin_host_id
    owner_uid_val = str(owner_uid_val or "").strip()
    if not owner_uid_val:
        return ""
    try:
        from . import ownership

        read_machines = getattr(ownership, "read_user_machines", None)
        if callable(read_machines):
            for machine in read_machines(host, owner_uid_val) or []:
                if str(machine.get("host_id") or "").strip() == origin_host_id:
                    label = str(machine.get("display_name") or machine.get("label") or "").strip()
                    if label:
                        return label
        read_devices = getattr(ownership, "read_user_devices_with_machines", None)
        if callable(read_devices):
            for device in read_devices(host, owner_uid_val) or []:
                if origin_host_id in {
                    str(device.get("host_id") or "").strip(),
                    str(device.get("device_id") or "").strip(),
                }:
                    label = str(device.get("label") or device.get("host_label") or "").strip()
                    if label:
                        return label
    except Exception:  # noqa: BLE001 - labels are additive; clients keep their fallback
        pass
    return ""


_RAW_HOST_LABEL_RE = re.compile(r"^(?:dev-|host_)?[0-9a-f]{8,}$", re.IGNORECASE)


def _owner_device_liveness(host) -> dict[str, bool] | None:
    """Every classified owner-fleet credential/host spelling -> active?

    Liveness is machine/credential projection state, not authority. Canonical
    host ids and typed reset aliases follow their machine; credential aliases
    follow only their own credential row, so a live sibling never resurrects a
    revoked or historical credential. ``None`` means there is no owner or the
    projection is unreadable: liveness is unknown, not negative.
    """
    from .fleet import _machine_active
    from .ownership import owner_uid, project_user_fleet

    try:
        uid = owner_uid(host, create=False)
        if not uid:
            return None
        projection = project_user_fleet(host, uid, strict=True)
    except Exception as exc:  # noqa: BLE001 - never hide hosts on missing evidence
        log.warning("host liveness unavailable: %s", exc)
        return None
    out: dict[str, bool] = {}

    def mark(key, active: bool) -> None:
        key = str(key or "").strip()
        if key:
            out[key] = out.get(key, False) or bool(active)

    rows = list(projection.get("channel_credentials") or []) \
        + list(projection.get("historical_credentials") or [])
    for row in rows:
        active = str(row.get("status") or "active") == "active" \
            and bool(row.get("eligible")) and bool(row.get("channel_eligible")) \
            and not row.get("dismissed")
        mark(row.get("device_id"), active)
    for machine in projection.get("machines") or []:
        if machine.get("execution_alias_of"):
            continue
        active = _machine_active(machine)
        mark(machine.get("host_id"), active)
        for alias in machine.get("host_id_aliases") or []:
            mark(alias, active)
    return out


def _mark_stale_hosts(payload: dict, liveness: dict[str, bool] | None) -> dict:
    """Drop revoked/orphaned ghost members and prune dead sync host ids.

    Self rows, hub rows, active owner-fleet rows and plausible guests stay
    visible. Unknown liveness (``None``) means no pruning evidence at all.
    """
    if not isinstance(payload, dict) or not liveness \
            or not isinstance(payload.get("hosts"), list):
        return payload
    hosts = []
    for raw in payload["hosts"]:
        if not isinstance(raw, dict):
            hosts.append(raw)
            continue
        row = dict(raw)
        row.pop("stale", None)
        ids = [str(row.get(key) or "").strip() for key in ("device_id", "host_id")]
        ids.extend(str(item or "").strip() for item in (row.get("aliases") or []))
        ids = [value for value in ids if value]
        known = [liveness[value] for value in ids if value in liveness]
        label = str(row.get("label") or "").strip()
        role = str(row.get("role") or "").lower()
        if row.get("self") or role == "hub" or any(known):
            hosts.append(row)
            continue
        if known:
            continue
        human_label = bool(label) and label not in ids and not _RAW_HOST_LABEL_RE.match(label)
        valid_guest = role == "guest_sync_only" or bool(row.get("online")) \
            or bool(row.get("leases")) or human_label
        if valid_guest:
            hosts.append(row)
    out = {**payload, "hosts": hosts}
    sync_hosts = payload.get("sync_hosts")
    if isinstance(sync_hosts, list):
        out["sync_hosts"] = [
            item for item in sync_hosts
            if liveness.get(str(item).strip()) is not False
        ]
    return out


def _shared_meta(ws) -> dict:
    """Is it shared with other people, and how many take part, the owner included."""
    from .peers import shared_with

    others = len(shared_with(ws))
    return {"shared_externally": others > 0, "shared_member_count": others + 1 if others else 0}


def _annotate_workspace_row(host, row: dict) -> dict:
    out = dict(row or {})
    ws_id = str(out.get("id") or out.get("workspace") or "")
    if not ws_id:
        return out
    try:
        ws = host.workspace(ws_id)
        out.update(_shared_meta(ws))
        out["sync_state"] = _workspace_live_sync_state(
            ws_id, str(out.get("sync_policy") or getattr(ws, "sync_policy", "local") or "local"))
    except Exception:  # noqa: BLE001 - replicated catalog rows may not exist locally
        out["sync_state"] = _workspace_live_sync_state(
            ws_id, str(out.get("sync_policy") or "local"))
    uid = ""
    try:
        from .ownership import owner_uid, read_user_workspaces

        uid = owner_uid(host, create=False)
        catalog_origin = ""
        for catalog_row in read_user_workspaces(host, uid) if uid else []:
            if str(catalog_row.get("workspace_id") or "") == ws_id:
                catalog_origin = str(catalog_row.get("origin_host_id") or "").strip()
                break
        if catalog_origin:
            try:
                self_host_id = str(host.host_id() or "").strip()
            except Exception:  # noqa: BLE001
                self_host_id = ""
            current_origin = str(out.get("origin_host_id") or "").strip()
            sync_policy = str(out.get("sync_policy") or "").strip()
            if not current_origin or (
                    current_origin == self_host_id
                    and catalog_origin != self_host_id
                    and sync_policy != "local"):
                out["origin_host_id"] = catalog_origin
    except Exception:  # noqa: BLE001 - owner catalog overlay is best-effort
        pass
    origin_host_id = str(out.get("origin_host_id") or "").strip()
    if origin_host_id:
        origin_host_label = _resolve_origin_host_label(host, origin_host_id, uid)
        if origin_host_label:
            out["origin_host_label"] = origin_host_label
    return out


def _sync_status_payload() -> dict:
    """Compose the honest live sync state across user + workspace planes."""
    ws_rt = _runtime()
    user_rt = _user_runtime()
    is_hub_host = any(
        getattr(rt, "_hub", None) is not None
        for rt in (ws_rt, user_rt)
        if rt is not None
    )
    try:
        from .wssync import _classify_sync_reason
    except Exception:  # noqa: BLE001 - diagnostics degrade independently
        _classify_sync_reason = None
    workspace_states = {}
    if ws_rt is not None:
        try:
            workspace_states = ws_rt.workspace_states()
        except Exception:  # noqa: BLE001 - telemetry degrades independently
            workspace_states = {}
    catalog_ids = set()
    labels: dict[str, str] = {}
    policies: dict[str, str] = {}
    archived_ids: set[str] = set()
    uid = ""
    host = None
    try:
        from agents_workspace import Host, Workspace

        host = Host.from_env()
        for ws in Workspace.list_all():
            ws_id = str(getattr(ws, "id", "") or "")
            if not ws_id:
                continue
            catalog_ids.add(ws_id)
            labels[ws_id] = str(getattr(ws, "label", "") or ws_id)
            try:
                policies[ws_id] = str(getattr(ws, "sync_policy", "local") or "local")
            except Exception:  # noqa: BLE001
                policies[ws_id] = "local"
        try:
            for archived_row in host.list_archived_workspaces():
                archived_id = str(archived_row.get("id") or "")
                if archived_id:
                    archived_ids.add(archived_id)
        except Exception:  # noqa: BLE001 - no trash still means no archived rows
            pass
        try:
            from .ownership import owner_uid, read_user_workspaces

            uid = owner_uid(host, create=False)
            for row in read_user_workspaces(host, uid) if uid else []:
                ws_id = str(row.get("workspace_id") or "")
                if ws_id and str(row.get("status") or "active") == "active" \
                        and not row.get("deleted_at"):
                    catalog_ids.add(ws_id)
        except Exception:  # noqa: BLE001
            pass
    except Exception:  # noqa: BLE001 - no local registry still exposes active worker states
        pass
    machine_rows: list[dict] = []
    device_labels: dict[str, str] = {}
    if uid:
        try:
            from agents_workspace import Host as _Host

            machine_rows = _canonical_machine_rows(_Host.from_env(), uid, strict=False)
        except Exception:  # noqa: BLE001 - device labels are additive
            machine_rows = []
    inactive_device_ids: set[str] = set()
    for machine in machine_rows:
        inactive = bool(machine.get("revoked_at") or machine.get("dismissed")) \
            or str(machine.get("status") or "active") == "revoked"
        if not inactive:
            continue
        aliases = [machine.get("device_id"), machine.get("host_id")]
        aliases.extend(machine.get("credential_ids") or [])
        for key in aliases:
            key = str(key or "").strip()
            if key:
                inactive_device_ids.add(key)
    device_liveness: dict[str, bool] = {}
    if host is not None and uid:
        try:
            device_liveness = _owner_device_liveness(host) or {}
        except Exception:  # noqa: BLE001 - liveness filtering is additive
            device_liveness = {}
    for machine in machine_rows:
        label = str(machine.get("display_name") or machine.get("label") or "").strip()
        if not label:
            continue
        ids = [machine.get("device_id"), machine.get("host_id")]
        ids.extend(machine.get("credential_ids") or [])
        for key in ids:
            key = str(key or "").strip()
            if key:
                device_labels.setdefault(key, label)
    try:
        hub_rows_for_labels = _hub_rows()
    except Exception:  # noqa: BLE001 - device labels are additive
        hub_rows_for_labels = {}
    for hub_id, hub_row in (hub_rows_for_labels or {}).items():
        if not isinstance(hub_row, dict):
            continue
        label = str(hub_row.get("label") or hub_row.get("name") or hub_id or "").strip()
        if not label:
            continue
        for key in (hub_id, hub_row.get("device_id"), hub_row.get("host_id")):
            key = str(key or "").strip()
            if key:
                device_labels.setdefault(key, label)
    catalog_ids.update(workspace_states)
    workspaces: dict[str, dict] = {}
    for ws_id in sorted(catalog_ids):
        if ws_id in workspace_states:
            row = dict(workspace_states[ws_id])
            if is_hub_host and str(row.get("state") or "") in ("waiting", "offline") \
                    and not str(row.get("error") or "").strip():
                row["state"] = "waiting"
                row["reason_code"] = "peers_offline"
                row["retryable"] = False
        else:
            policy = policies.get(ws_id, "")
            if policy in ("", "local"):
                state = "local"
                reason_code = "local_only"
                retryable = False
                affected = []
            elif is_hub_host:
                hub_obj = getattr(ws_rt, "_hub", None) or getattr(user_rt, "_hub", None)
                connected_fn = getattr(hub_obj, "connected_devices", None)
                connected_devs: set[str] = set()
                if callable(connected_fn):
                    try:
                        connected_devs = {str(d) for d in (connected_fn() or ())}
                    except Exception:  # noqa: BLE001
                        connected_devs = set()
                affected = []
                any_offline_peer = False
                for machine in machine_rows:
                    if machine.get("is_self") or machine.get("revoked_at") \
                            or machine.get("dismissed") \
                            or str(machine.get("status") or "active") == "revoked":
                        continue
                    device_id = str(machine.get("device_id") or machine.get("host_id") or "").strip()
                    if not device_id:
                        continue
                    peer_ids = {device_id, str(machine.get("host_id") or "").strip()}
                    peer_ids.update(str(cid).strip() for cid in (machine.get("credential_ids") or []) if cid)
                    is_online = bool(connected_devs and any(pid in connected_devs for pid in peer_ids if pid))
                    if not is_online:
                        any_offline_peer = True
                    affected.append({
                        "device_id": device_id,
                        "label": str(machine.get("display_name") or machine.get("label")
                                     or device_labels.get(device_id) or ""),
                        "online": is_online,
                        "state": "idle" if is_online else "offline",
                        "pending_ops": 0,
                        "error": "",
                        "last_ok_at": 0.0,
                    })
                if affected and not any_offline_peer:
                    state = "synced"
                    reason_code = "ok"
                else:
                    state = "waiting"
                    reason_code = "peers_offline"
                retryable = False
            else:
                state = "offline"
                reason_code = "hub_unreachable"
                retryable = True
                affected = []
            row = {"state": state, "pending_ops": 0,
                   "last_synced_at": 0.0, "error": "",
                   "reason_code": reason_code, "retryable": retryable,
                   "affected_devices": affected}
        row["label"] = labels.get(ws_id, ws_id)
        row["sync_policy"] = policies.get(ws_id, "")
        row["archived"] = ws_id in archived_ids
        try:
            row["last_ok_at"] = float(row.get("last_ok_at") or row.get("last_synced_at") or 0.0)
        except (TypeError, ValueError):
            row["last_ok_at"] = 0.0
        devices = []
        for item in row.get("affected_devices") or []:
            if not isinstance(item, dict):
                continue
            device = dict(item)
            device_id = str(device.get("device_id") or "")
            if device_id and (device_liveness.get(device_id) is False
                              or device_id in inactive_device_ids):
                continue
            device["label"] = device_labels.get(device_id) or str(device.get("label") or "")
            devices.append(device)
        row["affected_devices"] = devices
        reason_code = str(row.get("reason_code") or "")
        retryable_value = row.get("retryable")
        if not reason_code or retryable_value is None:
            if _classify_sync_reason is not None:
                inferred_reason, inferred_retryable = _classify_sync_reason(
                    str(row.get("state") or ""),
                    str(row.get("error") or ""),
                    "hub" if is_hub_host else "spoke",
                    None,
                )
            else:
                inferred_reason, inferred_retryable = "ok", False
            if not reason_code:
                row["reason_code"] = inferred_reason
            if retryable_value is None:
                row["retryable"] = inferred_retryable
        row["retryable"] = bool(row.get("retryable"))
        workspaces[ws_id] = row
    # Archived workspaces (their workers keep draining lifecycle datoms,
    # klanker#268) and local-only workspaces are not sync-fleet members:
    # they stay visible in the rows but never enter the progress fraction
    # or the fleet phase — a local-only workspace has nothing to sync and
    # an archived one is frozen by definition.
    countable = {
        ws_id: row for ws_id, row in workspaces.items()
        if ws_id not in archived_ids
        and str(policies.get(ws_id) or row.get("sync_policy") or "") != "local"
    }
    if user_rt is not None:
        try:
            if uid:
                try:
                    user_plane = user_rt.user_plane_state(owner_uid=uid)
                except TypeError:
                    user_plane = user_rt.user_plane_state()
            else:
                user_plane = user_rt.user_plane_state()
        except Exception:  # noqa: BLE001
            user_plane = {"state": "error", "pending_ops": 0,
                          "last_synced_at": 0.0, "error": "user telemetry unavailable"}
    else:
        user_plane = {"state": "local", "pending_ops": 0,
                      "last_synced_at": 0.0, "error": ""}
    hub_connected = False
    elsewhere = False  # connected to a hub on another machine
    for rt in (ws_rt, user_rt):
        if rt is None:
            continue
        try:
            connected = bool(rt.hub_connected())
            hub_connected = hub_connected or connected
            elsewhere = elsewhere or (connected and getattr(rt, "_hub", None) is None)
        except Exception:  # noqa: BLE001
            pass
    synced_count = sum(1 for row in countable.values()
                       if row.get("state") == "synced")
    total_count = len(countable)
    user_plane_state = str(user_plane.get("state") or "local")
    try:
        user_pending_ops = int(user_plane.get("pending_ops") or 0)
    except (TypeError, ValueError):
        user_pending_ops = 0
    # Solo-device silence: with no hub links, no live hub connection and at
    # most one non-revoked owner device there is no sync peer at all, so
    # nothing can ever be offline, stalled or in error — stale runtime
    # telemetry is meaningless and sync reads as fully "local".
    try:
        has_hubs = bool(_hub_rows())
    except Exception:  # noqa: BLE001
        has_hubs = False
    has_other_devices = bool(uid) and sum(
        1 for machine in machine_rows
        if not machine.get("revoked_at") and not machine.get("dismissed")
        and str(machine.get("status") or "active") != "revoked"
    ) > 1
    # A workspace set to "synced" is a wish, not a peer: alone it stays quiet.
    # Neither is a hub this device offers itself, as long as nobody uses it.
    has_sync_configured = elsewhere or has_hubs or has_other_devices
    if not has_sync_configured:
        live_states = {"synced", "syncing", "bootstrapping"}
        ws_quiet = all(
            str(row.get("state") or "local") not in live_states
            for row in countable.values()
        )
        if ws_quiet and user_plane_state not in ("synced", "syncing"):
            user_plane = {"state": "local", "pending_ops": 0,
                          "last_synced_at": 0.0, "error": ""}
            user_plane_state = "local"
            user_pending_ops = 0
            for row in workspaces.values():
                if str(row.get("state") or "") in ("offline", "waiting", "stalled", "error"):
                    row["state"] = "local"
                    row["error"] = ""
                    row["reason_code"] = "local_only"
                    row["retryable"] = False
                    row["affected_devices"] = []
    if (total_count == 0 and user_pending_ops == 0
            and user_plane_state in ("offline", "bootstrapping", "waiting")):
        user_plane_state = "local"
    if (total_count > 0 and synced_count == total_count
            and user_plane_state == "bootstrapping"
            and (user_pending_ops == 0 or not hub_connected)):
        user_plane_state = "offline" if not hub_connected else "synced"
    all_states = [str(row.get("state") or "local") for row in countable.values()]
    all_states.append(user_plane_state)
    if "error" in all_states:
        phase = "error"
    elif "stalled" in all_states:
        phase = "stalled"
    elif "bootstrapping" in all_states:
        phase = "bootstrapping"
    elif "syncing" in all_states:
        phase = "syncing"
    elif "offline" in all_states:
        phase = "offline"
    elif "waiting" in all_states:
        phase = "waiting"
    elif all_states and all(state in ("synced", "local") for state in all_states) \
            and any(state == "synced" for state in all_states):
        phase = "synced"
    else:
        phase = "local"

    def _metric(row: dict, key: str) -> int:
        try:
            return int(row.get(key) or 0)
        except (TypeError, ValueError):
            return 0

    ops_done = 0
    ops_total = 0
    ops_pending = 0
    active_rows = [row for row in countable.values()
                   if str(row.get("state") or "") in ("syncing", "bootstrapping")]
    if user_plane_state in ("syncing", "bootstrapping"):
        active_rows.append(user_plane)
    for row in active_rows:
        ops_done += _metric(row, "transfer_done")
        ops_total += _metric(row, "transfer_total")
        ops_pending += _metric(row, "pending_ops")
    return {
        "ok": True,
        "phase": phase,
        "hub_connected": hub_connected,
        "synced_count": synced_count,
        "total_count": total_count,
        "ops_done": ops_done,
        "ops_total": ops_total,
        "ops_pending": ops_pending,
        "transferring": bool(ops_pending > 0 and phase in ("syncing", "bootstrapping")),
        "user_plane": user_plane,
        "workspaces": workspaces,
    }


def _devices_route_impl(h: Any, method: str, path: str, query: dict[str, str]) -> bool:
    """OWN-2 owner-fleet device management endpoints."""
    clean = path.rstrip("/")
    parts = clean.split("/")
    if len(parts) < 3 or parts[1] != "v1" or parts[2] != "devices":
        return False
    if not _operator_edge_allowed(h, query, "device management"):
        return True
    from agents_workspace import Host

    from .ownership import (
        owner_uid,
        dismiss_revoked_device,
        paired_host_devices,
        read_device_sync,
        read_user_devices,
        reconcile_user_device_directory,
        reconcile_user_machine_directory,
        rename_user_machine,
        reconcile_user_sync_hosts,
        revoke_device_transport_and_control,
        write_device_sync_row,
    )

    host = Host.from_env()
    uid = owner_uid(host, create=False)
    if method == "GET" and clean == "/v1/devices":
        if uid:
            reconcile_user_machine_directory(host, strict=True)
            reconcile_user_device_directory(host, strict=True)
            try:
                from .hub_topology import is_reachable_url
                from .ownership import merge_user_machine

                pair_base, _meta = _remote_pair_url_parts(h)
                if is_reachable_url(pair_base):
                    own_hid = str(host.host_id() or "")
                    if own_hid:
                        merge_user_machine(host, uid, own_hid, advertised_url=pair_base, node=own_hid)
            except Exception:  # noqa: BLE001 - additive advertised URL capture
                pass
        out = _canonical_machine_rows(host, uid, strict=True) if uid else []
        h._write_json({
            "ok": True,
            "uid": uid,
            "devices": out,
            "workspaces": _device_workspace_catalog(host, uid),
        }, 200)
        return True
    if method == "DELETE" and len(parts) == 4:
        target_id = urllib.parse.unquote(parts[3])
        purge_ids = _device_identity_ids(target_id, _canonical_device_row(host, uid, target_id))
        try:
            dismissed = dismiss_revoked_device(host, uid, target_id)
            purge_ids.update(_device_identity_ids("", dismissed))
        except KeyError as exc:
            h._write_json({"ok": False, "error": str(exc.args[0] if exc.args else "unknown device")}, 404)
            return True
        except ValueError as exc:
            h._write_json({"ok": False, "error": str(exc)}, 409)
            return True
        _purge_device_from_workspaces(host, purge_ids)
        _wake_sync_runtimes()
        _emit_devices_changed({"source": "api", "action": "delete", "device_id": target_id})
        h._write_json({"ok": True, "deleted": True, "device_id": target_id}, 200)
        return True
    if method == "POST" and clean == "/v1/devices/pair":
        body = h._read_json()
        if body is None:
            return True
        try:
            ttl = int(body.get("ttl_sec") or 60)
        except (TypeError, ValueError):
            ttl = 60
        try:
            from agents_relay import pairing

            pair_base, pair_meta = _remote_pair_url_parts(h)
            data = pairing.create_pair(
                mode="remote", ttl_sec=ttl,
                host_id=str(host.host_id()), base_url=pair_base)
        except Exception as exc:  # noqa: BLE001
            h._write_json({"ok": False, "error": str(exc)}, 503)
            return True
        h._write_json({"ok": True, **data, **pair_meta}, 201)
        return True
    if method == "POST" and len(parts) == 5 and parts[4] == "revoke":
        from .ownership import revoke_owner_machine

        device_id = urllib.parse.unquote(parts[3])
        purge_ids = _device_identity_ids(device_id, _canonical_device_row(host, uid, device_id))
        try:
            revoked = revoke_owner_machine(host, uid, device_id, node=str(host.host_id()))
        except KeyError:
            h.send_error(404, "unknown owner-fleet device")
            return True
        purge_ids.update(_device_identity_ids(
            "", revoked, _canonical_device_row(host, uid, device_id)))
        _purge_device_from_workspaces(host, purge_ids)
        _wake_sync_runtimes()
        _emit_devices_changed({"source": "api", "action": "revoke", "device_id": device_id})
        h._write_json(revoked, 200)
        return True
    if method == "POST" and len(parts) == 5 and parts[4] == "disconnect":
        from .ownership import revoke_owner_machine

        target_id = urllib.parse.unquote(parts[3])
        own_hid = str(host.host_id() or "")
        rows = _hub_rows()
        if target_id in ("self", own_hid):
            from .usersync import owner_link_state

            disconnected = []
            for hid, row in list(rows.items()):
                if owner_link_state(row) == "ws_member":
                    continue  # an old link to the hub of another person
                res = hub_disconnect(hid)
                if res.get("ok"):
                    disconnected.append(hid)
            _wake_sync_runtimes()
            h._write_json({"ok": True, "disconnected": "self", "hub_ids": disconnected}, 200)
            return True

        machine_row = _canonical_device_row(host, uid, target_id) if uid else None
        candidate_ids = {target_id}
        if machine_row:
            if machine_row.get("host_id"):
                candidate_ids.add(str(machine_row["host_id"]))
            if machine_row.get("device_id"):
                candidate_ids.add(str(machine_row["device_id"]))
            for cid in (machine_row.get("credential_ids") or []):
                if cid:
                    candidate_ids.add(str(cid))
        matched_hub = ""
        for hid, hrow in rows.items():
            if hid in candidate_ids or str((hrow or {}).get("device_id") or "") in candidate_ids:
                matched_hub = hid
                break
        if matched_hub:
            res = hub_disconnect(matched_hub)
            if not res.get("ok"):
                h._write_json(res, int(res.get("status") or 404))
                return True
            _wake_sync_runtimes()
            h._write_json({"ok": True, "disconnected": "hub_link", "hub_id": matched_hub}, 200)
            return True

        purge_ids = _device_identity_ids(target_id, machine_row)
        try:
            revoked = revoke_owner_machine(host, uid, target_id, node=own_hid)
        except KeyError:
            h._write_json({"ok": False, "error": f"unknown device: {target_id}"}, 404)
            return True
        purge_ids.update(_device_identity_ids(
            "", revoked, _canonical_device_row(host, uid, target_id)))
        _purge_device_from_workspaces(host, purge_ids)
        _wake_sync_runtimes()
        _emit_devices_changed({"source": "api", "action": "disconnect", "device_id": target_id})
        h._write_json({**revoked, "disconnected": "device"}, 200)
        return True
    if method == "POST" and len(parts) == 5 and parts[4] == "make-hub":
        from .hub_topology import is_reachable_url
        from .ownership import request_hub_transfer, set_user_machine_hub_role

        target_id = urllib.parse.unquote(parts[3])
        body = {}
        try:
            content_len = int((getattr(h, "headers", None) or {}).get("Content-Length") or 0)
        except (TypeError, ValueError):
            content_len = 0
        if content_len > 0:
            body = h._read_json()
            if body is None:
                return True
        body_url = str((body or {}).get("hub_url") or "").strip().rstrip("/")
        own_hid = str(host.host_id() or "")
        if uid:
            reconcile_user_machine_directory(host, strict=False)
        machine_row = _canonical_device_row(host, uid, target_id) if uid else None
        is_self_target = target_id in ("self", own_hid) or bool(machine_row and machine_row.get("is_self"))
        if is_self_target:
            pair_base = ""
            if not body_url:
                try:
                    pair_base, _meta = _remote_pair_url_parts(h)
                except Exception:  # noqa: BLE001
                    pair_base = ""
            res = promote_self_to_hub(host, advertised_url=body_url or pair_base)
            h._write_json(res, int(res.get("status") or (200 if res.get("ok") else 400)))
            return True

        if machine_row is None:
            h._write_json({"ok": False, "error": f"unknown device: {target_id}"}, 404)
            return True
        if str(machine_row.get("status") or "active") != "active":
            h._write_json({"ok": False, "error": "revoked device cannot become hub"}, 409)
            return True
        target_hid = str(machine_row.get("host_id") or "")
        if target_hid in _hub_rows():
            set_user_machine_hub_role(host, uid, target_hid, node=own_hid)
            _wake_sync_runtimes()
            _emit_devices_changed({"source": "hub-switch", "hub_host_id": target_hid})
            h._write_json({"ok": True, "hub_host_id": target_hid, "unchanged": True}, 200)
            return True

        target_url = body_url or str(machine_row.get("advertised_url") or "").strip().rstrip("/")
        if not target_url or not is_reachable_url(target_url):
            h._write_json({
                "ok": False,
                "error": "Target device has no reachable network address. Open Klanker on that device or supply hub_url.",
            }, 400)
            return True

        request_hub_transfer(
            host, uid, target_hid,
            from_host_id=own_hid,
            target_url=target_url,
            node=own_hid,
        )
        _wake_sync_runtimes()
        deadline = time.monotonic() + float(_HUB_TRANSFER_WAIT_SEC)
        flipped = False
        while time.monotonic() < deadline:
            if target_hid in _hub_rows():
                flipped = True
                break
            time.sleep(0.2)
        h._write_json({
            "ok": True,
            "hub_host_id": target_hid,
            "switched": flipped,
            "pending": not flipped,
        }, 200)
        return True
    if method == "PATCH" and len(parts) == 4 and parts[3] != "sync-config":
        target_id = urllib.parse.unquote(parts[3])
        body = h._read_json()
        if body is None:
            return True
        if uid:
            reconcile_user_machine_directory(host, strict=True)
        machine_row = _canonical_device_row(host, uid, target_id)
        if machine_row is None:
            h.send_error(404, "unknown owner-fleet device")
            return True
        renamed = False
        label = str(body.get("display_name") or body.get("label") or "").strip()
        if label:
            result = rename_user_machine(
                host, uid, target_id, label, node=str(host.host_id()))
            if not result.get("machine"):
                h.send_error(404, "unknown owner-fleet device")
                return True
            renamed = True
        config_changed = False
        excluded = body.get("excluded_workspaces")
        if excluded is None:
            excluded = body.get("exclude")
        if isinstance(excluded, str):
            excluded = [part.strip() for part in excluded.split(",") if part.strip()]
        try:
            kwargs = {}
            if "sync_mode" in body:
                kwargs["sync_mode"] = str(body.get("sync_mode") or "")
            if excluded is not None:
                kwargs["excluded_workspaces"] = list(excluded or [])
            if kwargs:
                write_device_sync_row(host, target_id, **kwargs)
                config_changed = True
        except ValueError as exc:
            h.send_error(400, str(exc))
            return True
        if not label and not kwargs:
            h.send_error(400, "label/display_name or sync config is required")
            return True
        if config_changed or renamed:
            rt = _runtime()
            if rt is not None:
                try:
                    rt.notify()
                except Exception:  # noqa: BLE001
                    pass
            user_rt = _user_runtime()
            if user_rt is not None:
                try:
                    user_rt.notify()
                except Exception:  # noqa: BLE001
                    pass
            try:
                from agents_relay import events as _events

                _events.emit_event("devices.changed", {
                    "source": "api", "device_id": machine_row.get("device_id"),
                    "host_id": machine_row.get("host_id")})
                if machine_row.get("is_self"):
                    _events.emit_event("host.changed", {
                        "source": "api", "host_id": machine_row.get("host_id")})
            except Exception:  # noqa: BLE001 - event bus is additive
                pass
        row = _canonical_device_row(host, uid, target_id) or machine_row
        h._write_json({"ok": True, "device": row, **row}, 200)
        return True

    if method == "PATCH" and clean == "/v1/devices/sync-config":
        body = h._read_json()
        if body is None:
            return True
        device_id = str(body.get("device_id") or "").strip()
        if not device_id:
            h.send_error(400, "device_id is required")
            return True
        excluded = body.get("excluded_workspaces")
        if excluded is None:
            excluded = body.get("exclude") or []
        if isinstance(excluded, str):
            excluded = [part.strip() for part in excluded.split(",") if part.strip()]
        try:
            kwargs = {}
            if "sync_mode" in body:
                kwargs["sync_mode"] = str(body.get("sync_mode") or "")
            if "excluded_workspaces" in body or "exclude" in body:
                kwargs["excluded_workspaces"] = list(excluded or [])
            row = write_device_sync_row(host, device_id, **kwargs)
        except ValueError as exc:
            h.send_error(400, str(exc))
            return True
        rt = _runtime()
        if rt is not None:
            try:
                rt.notify()
            except Exception:  # noqa: BLE001
                pass
        h._write_json({"ok": True, "device_id": device_id, **row}, 200)
        return True
    if clean == "/v1/devices" or len(parts) >= 4:
        h.send_error(405)
        return True
    return False


def _devices_route(h: Any, method: str, path: str, query: dict[str, str]) -> bool:
    """Owner-device route boundary: SQLite contention is typed, never relay-500."""
    try:
        return _devices_route_impl(h, method, path, query)
    except Exception as exc:  # noqa: BLE001 - boundary owns every route-internal failure
        from .ownership import sqlite_busy_error

        busy = sqlite_busy_error(exc)
        status = 503 if busy else 500
        payload = {
            "ok": False,
            "error": "owner_device_store_busy" if busy else "owner_device_route_error",
            "detail": str(exc),
        }
        if busy:
            payload["retryable"] = True
        try:
            h._write_json(payload, status)
        except Exception:  # noqa: BLE001 - last-resort HTTP shape, still inside boundary
            h.send_error(status, payload["error"])
        return True


def _dispatch(h: Any, method: str) -> bool:
    """Handle ``/v1/klanker/*``, ``/v1/workspaces/<ws>/repo-paths`` and the
    jailed plugin-static mount; returns True when the request was consumed.

    ``_check_secret`` admits ANY paired device token (revocable channel
    credential) — this surface mints routines, deletes skills/memory and
    flips recall, i.e. operator surface. Device callers of every role
    are denied (klanker#155 C3): device tokens stay channel-only."""
    from agents_relay.http_adapter import _check_secret, _parse_query

    path, query = _parse_query(h.path)
    try:
        from . import peers

        if peers.peer_route(path.rstrip("/")):
            return peers.dispatch_peer(h, method, path.rstrip("/"))
    except Exception as exc:  # noqa: BLE001
        log.exception("peer exchange surface import failed: %s", exc)
        _write_controlled_error(h, 503, "peer exchange unavailable", str(exc))
        return True
    if path.startswith("/v1/abi"):
        from . import abi_http

        return abi_http.dispatch(h, method)
    if method == "GET" and _serve_plugin_statics(h, path, query):
        return True
    notification_parts = path.rstrip("/").split("/")
    if method == "POST" and (
        path.rstrip("/") == "/v1/notifications"
        or (len(notification_parts) == 5 and notification_parts[1] == "v1"
            and notification_parts[2] == "workspaces" and notification_parts[4] == "notifications")
    ):
        _notification_create_route(h, path.rstrip("/"), query)
        return True
    if method == "POST" and path.startswith("/v1/workspaces/") \
            and path.rstrip("/").endswith("/adopt"):
        if not _check_secret(h, h.relay_secret, query):
            h.send_error(401, "unauthorized")
            return True
        ctx = h._auth_ctx() if hasattr(h, "_auth_ctx") else {}
        if ctx.get("kind") == "device":
            h.send_error(403, "workspace adoption is operator-only")
            return True
        parts = path.rstrip("/").split("/")
        ws_id = parts[3] if len(parts) == 5 else ""
        if not ws_id:
            h.send_error(404)
            return True
        body = h._read_json()
        if body is None:
            return True
        out = workspace_adopt(ws_id, body)
        h._write_json(out, int(out.get("status") or 200))
        return True
    clean_path = path.rstrip("/")
    if clean_path == "/v1/voice/config":
        if method not in ("GET", "PATCH"):
            h.send_error(405, "method not allowed")
            return True
        _voice_config_route(h, method, query)
        return True
    retry_parts = clean_path.split("/")
    if method == "POST" and (clean_path == "/v1/sync/retry" or (
            len(retry_parts) == 6 and retry_parts[1] == "v1"
            and retry_parts[2] == "workspaces" and retry_parts[4] == "sync"
            and retry_parts[5] == "retry")):
        if not _operator_edge_allowed(h, query, "sync retry"):
            return True
        ws_id = ""
        if clean_path != "/v1/sync/retry":
            ws_id = urllib.parse.unquote(retry_parts[3])
            try:
                from agents_relay import http_adapter as adapter

                if not adapter.valid_id(ws_id):
                    h.send_error(400, f"invalid workspace id: {ws_id!r}")
                    return True
            except Exception as exc:  # noqa: BLE001 - validator failure fails closed
                h.send_error(500, f"workspace validation unavailable: {exc}")
                return True
        try:
            ws_rt = _runtime()
            retry_fn = getattr(ws_rt, "retry_workspace", None)
            if not callable(retry_fn):
                h._write_json({"ok": False, "error": "sync runtime is not running", "workspace": ws_id}, 503)
                return True
            result = retry_fn(ws_id)
        except Exception as exc:  # noqa: BLE001 - route boundary owns retry failures
            h.send_error(500, f"sync retry failed: {exc}")
            return True
        if not isinstance(result, dict):
            h._write_json({"ok": False, "error": "sync retry returned invalid result", "workspace": ws_id}, 500)
            return True
        out = dict(result)
        out.setdefault("ok", True)
        out.setdefault("workspace", ws_id)
        out["status"] = _sync_status_payload()
        h._write_json(out, 200)
        return True
    ws_del_parts = clean_path.split("/")
    if method == "DELETE" and len(ws_del_parts) == 4 \
            and ws_del_parts[1] == "v1" and ws_del_parts[2] == "workspaces" \
            and ws_del_parts[3] and ws_del_parts[3] != "archived":
        _delete_workspace_route(h, urllib.parse.unquote(ws_del_parts[3]), query)
        return True
    if method == "GET" and clean_path == "/v1/workspaces/archived":
        _archived_workspaces_route(h, query)
        return True
    archive_parts = clean_path.split("/")
    if method == "GET" and len(archive_parts) == 6 \
            and archive_parts[1] == "v1" and archive_parts[2] == "workspaces" \
            and archive_parts[4] == "personas" and archive_parts[5] == "archived":
        _archived_personas_route(h, urllib.parse.unquote(archive_parts[3]), query)
        return True
    if method == "GET" and _workspace_route_parts(clean_path, "omnisearch"):
        _omnisearch_route(h, clean_path, query)
        return True
    ws_parts = clean_path.split("/")
    if len(ws_parts) in (5, 7) and len(ws_parts) > 4 and ws_parts[1] == "v1" \
            and ws_parts[2] == "workspaces" and ws_parts[4] == "jobs":
        _workspace_jobs_route(h, method, clean_path, query)
        return True
    if path.startswith("/v1/workspaces/"):
        from . import a2a_http

        if a2a_http.route_match(path.rstrip("/")):
            return a2a_http.dispatch(h, method, path.rstrip("/"), query)
    if path.startswith("/v1/workspaces/"):
        from . import delegation

        if delegation.delegate_route(h, method, path.rstrip("/"), query):
            return True
    if clean_path == "/v1/klanker/continue" and method in ("GET", "DELETE"):
        _continue_route(h, method, query)
        return True
    needsyou_parts = path.rstrip("/").split("/")
    if len(needsyou_parts) >= 3 and needsyou_parts[1] == "v1" and needsyou_parts[2] == "needs-you":
        if not _operator_edge_allowed(h, query, "needs-you"):
            return True
        from . import needsyou_http

        return needsyou_http.dispatch(h, method, path.rstrip("/"), query)
    if method == "GET" and clean_path in ("/v1/sidebar", "/v1/workspaces"):
        if not _check_secret(h, h.relay_secret, query):
            h.send_error(401, "unauthorized")
            return True
        try:
            from agents_relay import http_adapter as adapter
            from agents_workspace import Host

            host_obj = Host.from_env()
            ctx = h._auth_ctx() if hasattr(h, "_auth_ctx") else {}
            refresh = adapter._refresh_requested(query)
            if clean_path == "/v1/workspaces":
                from agents_relay.workspaces import list_workspaces, workspace_row

                # The first key element must stay the relay's own
                # "workspaces" namespace: relay mutations invalidate by
                # exact-prefix tuple match, and a divergent namespace
                # ("workspaces-v2-annotations") survived every invalidation
                # and served stale is_home/share rows for the full TTL.
                key = adapter.cache_key(
                    "workspaces",
                    "v2-annotations",
                    adapter.host_dir_key(),
                    adapter._cache_caller_scope(ctx),
                )

                def _load_workspaces():
                    rows = [workspace_row(ws) for ws in list_workspaces()]
                    return [_annotate_workspace_row(host_obj, row) for row in rows]

                rows = adapter.relay_read_cache.get_or_load(
                    key, 5.0, _load_workspaces, refresh=refresh)
                h._write_json({"ok": True, "workspaces": rows}, 200)
                return True
            fn = getattr(h.server, "spoke_hosts_fn", None) or adapter.spoke_hosts_fn
            # Same prefix contract as workspaces above: "sidebar" first so
            # the relay's invalidate("sidebar") prefix match covers it.
            key = adapter.cache_key(
                "sidebar",
                "v2-annotations",
                adapter.host_dir_key(),
                adapter._cache_caller_scope(ctx),
                str(query.get("workspace") or ""),
            )

            def _load_sidebar():
                status_code, payload = adapter._sidebar_payload(
                    ctx, query, spoke_hosts_fn=fn)
                if isinstance(payload, dict) and isinstance(payload.get("workspaces"), list):
                    payload = dict(payload)
                    payload["workspaces"] = [
                        _annotate_workspace_row(host_obj, row)
                        for row in payload.get("workspaces") or []
                        if isinstance(row, dict)
                    ]
                if isinstance(payload, dict) and isinstance(payload.get("hosts_by_workspace"), dict):
                    from .ownership import project_workspace_host_payload

                    liveness = _owner_device_liveness(host_obj)
                    hosts_by_workspace = {}
                    for ws_id, ws_hosts in payload["hosts_by_workspace"].items():
                        ws_obj = host_obj.workspace(str(ws_id))
                        projected = project_workspace_host_payload(
                            host_obj,
                            {"workspace": str(ws_id), "hosts": list(ws_hosts or [])},
                            ws=ws_obj,
                        )
                        marked = _mark_stale_hosts(
                            {"hosts": list(projected.get("hosts") or [])}, liveness)
                        hosts_by_workspace[str(ws_id)] = list(marked.get("hosts") or [])
                    payload = {**payload, "hosts_by_workspace": hosts_by_workspace}
                return status_code, payload

            status_code, payload = adapter.relay_read_cache.get_or_load(
                key, 1.5, _load_sidebar, refresh=refresh)
            h._write_json(payload, status_code)
        except Exception as exc:
            h.send_error(500, f"workspace annotation failed: {exc}")
        return True
    if method == "GET" and len(clean_path.split("/")) == 5 \
            and clean_path.startswith("/v1/workspaces/") \
            and clean_path.endswith("/hosts"):
        if not _check_secret(h, h.relay_secret, query):
            h.send_error(401, "unauthorized")
            return True
        ws_ref = urllib.parse.unquote(clean_path.split("/")[3])
        try:
            from agents_relay import http_adapter as adapter
            from agents_relay.workspaces import get_workspace
            from agents_workspace import Host

            if not adapter.valid_id(ws_ref):
                h.send_error(400, f"invalid workspace id: {ws_ref!r}")
                return True
            ctx = h._auth_ctx() if hasattr(h, "_auth_ctx") else {}
            try:
                ws = get_workspace(ws_ref)
            except KeyError:
                h.send_error(404, "unknown workspace")
                return True
            if ctx.get("kind") == "device":
                did = str(ctx.get("device_id") or "")
                try:
                    admitted = bool(ws.allows_device(did))
                except Exception:  # noqa: BLE001 - fail closed
                    admitted = False
                if not admitted:
                    h.send_error(403, "device not admitted to workspace")
                    return True
            fn = getattr(h.server, "spoke_hosts_fn", None) or adapter.spoke_hosts_fn
            payload = adapter._ws_hosts_payload(ws, ctx, spoke_hosts_fn=fn)
            if isinstance(payload, dict):
                from .ownership import project_workspace_host_payload

                payload = dict(payload)
                host_obj = Host.from_env()
                payload = project_workspace_host_payload(host_obj, payload, ws=ws)
                payload["sync_state"] = _workspace_live_sync_state(
                    ws_ref, str(getattr(ws, "sync_policy", "local") or "local"))
                payload = _mark_stale_hosts(payload, _owner_device_liveness(host_obj))
            h._write_json(payload, 200)
        except Exception as exc:
            h.send_error(500, f"workspace hosts unavailable: {exc}")
        return True
    if method == "GET" and len(clean_path.split("/")) == 4 \
            and clean_path.startswith("/v1/workspaces/") \
            and clean_path.rsplit("/", 1)[-1] != "archived":
        if not _check_secret(h, h.relay_secret, query):
            h.send_error(401, "unauthorized")
            return True
        ws_id = urllib.parse.unquote(clean_path.rsplit("/", 1)[-1])
        try:
            from agents_relay import http_adapter as adapter
            from agents_relay.workspaces import get_workspace, workspace_row
            from agents_workspace import Host

            if not adapter.valid_id(ws_id):
                h.send_error(400, f"invalid workspace id: {ws_id!r}")
                return True
            row = workspace_row(get_workspace(ws_id))
            h._write_json({"ok": True, "workspace": _annotate_workspace_row(Host.from_env(), row)}, 200)
        except KeyError:
            h.send_error(404, "unknown workspace")
        except Exception as exc:
            h.send_error(500, f"workspace annotation failed: {exc}")
        return True
    if method == "GET" and clean_path == "/v1/sync/status":
        if not _operator_edge_allowed(h, query, "sync status"):
            return True
        h._write_json(_sync_status_payload(), 200)
        return True
    if method == "PATCH" and clean_path == "/v1/host":
        if not _check_secret(h, h.relay_secret, query, allow_device=False):
            h.send_error(401, "unauthorized")
            return True
        body = h._read_json()
        if body is None:
            return True
        if not isinstance(body.get("label"), str):
            h.send_error(400, "label string is required")
            return True
        try:
            from agents_workspace import Host

            from .ownership import owner_uid, rename_user_machine

            host_obj = Host.from_env()
            set_fn = getattr(host_obj, "set_host_label", None)
            if not callable(set_fn):
                h.send_error(501, "host_label unsupported by agents-workspace")
                return True
            clean = set_fn(body["label"])
            hid = str(host_obj.host_id() or "")
            uid = owner_uid(host_obj, create=False)
            if uid:
                rename_user_machine(host_obj, uid, hid, clean, node=hid)
                user_rt = _user_runtime()
                notify = getattr(user_rt, "notify", None)
                if callable(notify):
                    notify()
        except ValueError as exc:
            h.send_error(400, str(exc))
            return True
        except Exception as exc:
            h.send_error(500, f"host label update failed: {exc}")
            return True
        try:
            from agents_relay import events as _events

            _events.emit_event("host.changed", {"host_id": hid, "host_label": clean})
        except Exception:  # noqa: BLE001 - event bus is additive
            pass
        h._write_json({"ok": True, "host_id": hid, "host_label": clean}, 200)
        return True
    if _devices_route(h, method, path.rstrip("/"), query):
        return True
    try:
        from . import teams

        if teams.route(h, method, path.rstrip("/"), query) or teams.persona_route(h, method, path.rstrip("/"), query):
            return True
    except Exception as exc:  # noqa: BLE001
        log.exception("teams surface failed: %s", exc)
        _write_controlled_error(h, 503, "teams surface unavailable", str(exc))
        return True
    overview_parts = path.rstrip("/").split("/")
    overview_route = (
        (len(overview_parts) == 3 and overview_parts[1] == "v1" and overview_parts[2] == "overview")
        or (len(overview_parts) == 5 and overview_parts[1] == "v1" and overview_parts[2] == "workspaces" and overview_parts[4] == "goal")
        or (len(overview_parts) == 4 and overview_parts[1] == "v1" and overview_parts[2] == "chats" and overview_parts[3] == "move")
    )
    if overview_route:
        if not _operator_edge_allowed(h, query, "overview"):
            return True
        try:
            from . import overview
        except Exception as exc:  # noqa: BLE001
            log.exception("overview surface import failed: %s", exc)
            _write_controlled_error(h, 503, "overview surface unavailable", str(exc))
            return True
        return overview.dispatch(h, method, path.rstrip("/"), query)
    try:
        from . import peers

        if peers.local_route(path.rstrip("/")):
            if not _operator_edge_allowed(h, query, "workspace people"):
                return True
            return peers.dispatch_local(h, method, path.rstrip("/"))
    except Exception as exc:  # noqa: BLE001
        log.exception("people surface import failed: %s", exc)
        _write_controlled_error(h, 503, "people surface unavailable", str(exc))
        return True
    later_parts = path.rstrip("/").split("/")
    if len(later_parts) >= 3 and later_parts[1] == "v1" and later_parts[2] == "later":
        if not _operator_edge_allowed(h, query, "later"):
            return True
        try:
            from . import later
        except Exception as exc:  # noqa: BLE001
            log.exception("later surface import failed: %s", exc)
            _write_controlled_error(h, 503, "later surface unavailable", str(exc))
            return True
        return later.dispatch(h, method, path.rstrip("/"), query)
    mission_parts = path.rstrip("/").split("/")
    if len(mission_parts) >= 3 and mission_parts[1] == "v1" and mission_parts[2] in (
            "missions", "main-client", "specialists"):
        if not _operator_edge_allowed(h, query, "mission/main-client"):
            return True
        if mission_parts[2] == "missions":
            try:
                from . import mission_http
            except Exception as exc:  # noqa: BLE001
                log.exception("mission surface import failed: %s", exc)
                _write_controlled_error(h, 503, "mission surface unavailable", str(exc))
                return True

            return mission_http.dispatch(h, method, path.rstrip("/"), query)
        from . import main_client_http

        return main_client_http.dispatch(h, method, path.rstrip("/"), query)
    if path.startswith("/v1/workspaces/") \
            and path.rstrip("/").endswith("/repo-paths"):
        _repo_paths(h, method, path.rstrip("/"), query)
        return True
    parts = path.rstrip("/").split("/")
    if len(parts) == 7 and parts[1] == "v1" and parts[2] == "workspaces" \
            and parts[4] == "members" and parts[6] == "profile":
        _member_profile_route(h, method, path.rstrip("/"), query)
        return True
    if clean_path == "/v1/klanker/hub/profile" and method == "GET":
        if not _check_secret(h, h.relay_secret, query):
            h.send_error(401, "unauthorized")
            return True
        ctx = h._auth_ctx() if hasattr(h, "_auth_ctx") else {}
        if ctx.get("kind") == "device" and str(ctx.get("role") or "").lower() != "host":
            h.send_error(403, "owner host or operator authorization required")
            return True
        pair_base = ""
        bind_host = ""
        try:
            pair_base, meta = _remote_pair_url_parts(h)
            bind_host = str(meta.get("bind_host") or "")
        except Exception:  # noqa: BLE001
            pass
        h._write_json(hub_profile_payload(advertised_url=pair_base, bind_host=bind_host), 200)
        return True
    if clean_path == "/v1/klanker/hub/adopt" and method == "POST":
        if not _check_secret(h, h.relay_secret, query):
            h.send_error(401, "unauthorized")
            return True
        ctx = h._auth_ctx() if hasattr(h, "_auth_ctx") else {}
        body = h._read_json()
        if body is None:
            return True
        res = hub_adopt(
            body,
            caller_device_id=str(ctx.get("device_id") or ""),
            caller_role=str(ctx.get("role") or ""),
            is_operator=(ctx.get("kind") != "device"),
        )
        h._write_json(res, int(res.get("status") or (200 if res.get("ok") else 400)))
        return True
    if not (path.startswith(_PREFIX) or path == "/v1/onboarding" or path.startswith("/v1/onboarding/")):
        return False
    if not _check_secret(h, h.relay_secret, query):
        h.send_error(401, "unauthorized")
        return True
    ctx = h._auth_ctx() if hasattr(h, "_auth_ctx") else {}
    if ctx.get("kind") == "device":
        h.send_error(403, "device tokens cannot use the admin surface")
        return True
    try:
        if method == "GET":
            _get(h, path, query)
        elif method == "POST":
            _post(h, path, query)
        elif method == "PUT":
            _put(h, path, query)
        elif method == "DELETE":
            _delete(h, path, query)
        else:
            h.send_error(405)
    except (KeyError, ValueError) as exc:
        h.send_error(400, str(exc))
    except Exception as exc:
        h.send_error(500, str(exc))
    return True


def _sync_workspace_catalog_after_write(h: Any, method: str) -> None:
    """Propagate newly created or renamed workspace labels to user_ws immediately."""
    try:
        raw_path = urllib.parse.urlsplit(str(getattr(h, "path", "") or "")).path.rstrip("/")
    except Exception:  # noqa: BLE001
        return
    parts = raw_path.split("/")
    if len(parts) < 3 or parts[1] != "v1" or parts[2] != "workspaces":
        return
    try:
        from agents_workspace import Host

        from .ownership import enroll_local_workspaces, owner_uid, upsert_user_workspace

        host_obj = Host.from_env()
        uid = owner_uid(host_obj, create=False)
        if not uid:
            return
        own_hid = str(host_obj.host_id() or "local")
        if method == "POST" and len(parts) == 3:
            enroll_local_workspaces(host_obj, node=own_hid)
            _wake_sync_runtimes()
        elif method == "PATCH" and len(parts) == 4 and parts[3]:
            ws_id = urllib.parse.unquote(parts[3])
            if not host_obj.workspace_exists(ws_id):
                return
            ws = host_obj.workspace(ws_id)
            label = str(getattr(ws, "label", "") or "").strip()
            if label:
                upsert_user_workspace(
                    host_obj, uid, ws_id,
                    label=label, force_label=True, node=own_hid,
                )
                try:
                    from .ws_lifecycle import write_workspace_lifecycle

                    write_workspace_lifecycle(
                        Path(ws.dir), ws_id,
                        label=label, archived=False, deleted=False,
                        lifecycle_state="active", node=own_hid,
                    )
                except Exception:  # noqa: BLE001
                    pass
                _wake_sync_runtimes()
    except Exception:  # noqa: BLE001 - catalog label sync retries on next reconcile
        log.debug("post-write workspace label catalog sync skipped", exc_info=True)


def handler_class(base: type) -> type:
    """Subclass ``base`` (relay TurnHandler) with klanker mgmt routes."""
    from . import legacy_turns

    class KlankerMgmtHandler(base):  # type: ignore[misc]
        # /health surfaces this as `klanker_version` (agents-relay reads
        # it off the handler — flat, additive, no auth change).
        klanker_version = __version__

        # Additive agents-relay execution seams.  They are inert in a bare
        # relay; in klanker serve they bind the legacy wire to the kernel
        # turn registry while preserving each endpoint's outer auth,
        # forwarding, lease, and response behavior.  KLANKER_ABI_TURNS=0
        # makes the execution hooks fall back to the legacy loop drivers.
        web_turn_driver_factory = staticmethod(legacy_turns.chat_driver_factory)
        web_turn_stop_hook = staticmethod(legacy_turns.web_turn_stop_hook)
        web_turn_steer_hook = staticmethod(legacy_turns.web_turn_steer_hook)
        legacy_stream_hook = staticmethod(legacy_turns.legacy_stream_hook)

        def _read_json(self):
            """Capture the admitted request body for transport-sealed actor threading.

            agents-relay's unary ``/v1/turn`` adapter intentionally copies only
            legacy execution fields into ``turn_kwargs``.  The body remains the
            remote-dispatch carrier for the already-resolved actor tuple over
            channel RPC; keeping the last parsed body on this handler lets the
            klanker edge consume that tuple without changing relay channel code.
            Direct client claims are still discarded unless a dispatch hop is
            present (see actorplane.resolve_request_actor).
            """
            # A route that only looked at the body hands it on, once.
            body = self.__dict__.pop("_klanker_unread_body", None) or super()._read_json()
            if isinstance(body, dict):
                self._klanker_last_body = body
            return body

        def _run_turn(self, turn_kwargs: dict):
            turn_kwargs = legacy_turns.mediate_turn_kwargs_actor(self, turn_kwargs)
            if getattr(self, "turn_hook", None) is not None or not legacy_turns.abi_turns_enabled():
                return super()._run_turn(turn_kwargs)
            return legacy_turns.run_unary_turn(self, turn_kwargs)

        def _calendar(self) -> None:
            if not calendar_http.handle(self):
                fn = getattr(super(), f"do_{self.command}", None)
                if fn is not None:
                    fn()
                else:
                    self.send_error(501)

        do_OPTIONS = do_PROPFIND = do_PROPPATCH = do_REPORT = do_HEAD = _calendar

        def do_GET(self) -> None:
            if not calendar_http.handle(self) and not _dispatch(self, "GET"):
                super().do_GET()

        def do_POST(self) -> None:
            if not _dispatch(self, "POST"):
                super().do_POST()
                _sync_workspace_catalog_after_write(self, "POST")

        def do_PUT(self) -> None:
            if not calendar_http.handle(self) and not _dispatch(self, "PUT"):
                fn = getattr(super(), "do_PUT", None)
                if fn is not None:
                    fn()
                else:
                    self.send_error(501)

        def do_PATCH(self) -> None:
            if not _dispatch(self, "PATCH"):
                fn = getattr(super(), "do_PATCH", None)
                if fn is not None:
                    fn()
                    _sync_workspace_catalog_after_write(self, "PATCH")
                else:
                    self.send_error(501)

        def do_DELETE(self) -> None:
            if not calendar_http.handle(self) and not _dispatch(self, "DELETE"):
                super().do_DELETE()

    return KlankerMgmtHandler


def install() -> bool:
    """Graft mgmt routes onto the relay handler; False without agents-relay."""
    try:
        import agents_relay.http_adapter as adapter
    except ImportError:
        return False
    try:
        from .ownership import install_atomic_workspace_admission

        install_atomic_workspace_admission()
    except Exception:  # noqa: BLE001 - compile-closed legacy behavior remains
        pass
    adapter.TurnHandler = handler_class(adapter.TurnHandler)
    return True

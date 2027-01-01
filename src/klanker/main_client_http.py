"""Operator HTTP surface for the singular main client + specialist roster
(klanker MAIN-1 downstream).

Routes:

- ``GET   /v1/main-client`` — the one user-plane main-client profile
- ``PATCH /v1/main-client`` — mutate name/avatar/default_model/system_prompt/
  voice_profile only; ``id`` and ``created_at`` are immutable, unknown keys
  are rejected at the userplane layer and mirrored here as 400s
- ``GET   /v1/specialists?workspace=`` — role=specialist persona roster with
  reachability/activity status; equal-rank client personas are never listed

Auth identity is fail-closed: the shared operator edge authenticates the
caller, the user plane resolves to the host owner plane only, and no
client-supplied user/identity claim is ever consulted.
"""
from __future__ import annotations

import re
from typing import Any

from agents_workspace import userplane as up

from .specialists import list_all_specialists


def _parts(path: str) -> list[str]:
    return path.rstrip("/").split("/")


def route_match(path: str) -> bool:
    parts = _parts(path)
    return (
        (len(parts) == 3 and parts[1] == "v1" and parts[2] == "main-client")
        or (len(parts) >= 3 and parts[1] == "v1" and parts[2] == "specialists")
    )


def _host():
    from agents_workspace import Host

    return Host.from_env()


def _owner_user(host):
    """Fail-closed owner-plane resolution; never client-identity-driven.

    Resolution never CREATES the owner: on a fresh hub host the owner plane
    is adopted through user convergence, and minting it here (even as a
    read side effect) would sever that adoption. No owner yet is a loud
    503, not a silent mint.
    """
    try:
        uid = str(host.owner_user_id(create=False) or "") \
            if callable(getattr(host, "owner_user_id", None)) else ""
        if not uid:
            return None
        return host.resolve_user(uid, create=False)
    except Exception:  # noqa: BLE001 - unavailable plane is a loud 503 at the edge
        return None


def _project_main_client(host, user, profile) -> None:
    try:
        from .ownership import upsert_main_client_record

        upsert_main_client_record(host, str(user.id), profile, node="http")
    except Exception:  # noqa: BLE001 - profile file remains readable; projection retries on tick
        pass


def _get_main_client(h: Any) -> None:
    host = _host()
    user = _owner_user(host)
    if user is None:
        h.send_error(503, "user plane unavailable")
        return
    try:
        profile = up.ensure_main_client(user)
    except ValueError as exc:
        h.send_error(409, str(exc))
        return
    _project_main_client(host, user, profile)
    h._write_json({"ok": True, "main_client": profile}, 200)


def _patch_main_client(h: Any) -> None:
    body = h._read_json()
    if body is None:
        return
    if not isinstance(body, dict):
        h.send_error(400, "JSON object body is required")
        return
    host = _host()
    user = _owner_user(host)
    if user is None:
        h.send_error(503, "user plane unavailable")
        return
    try:
        profile = up.update_main_client(user, body)
    except ValueError as exc:
        h.send_error(400, str(exc))
        return
    _project_main_client(host, user, profile)
    h._write_json({"ok": True, "main_client": profile}, 200)


def _scope_rows(host, *, workspace: str = "") -> tuple[list[dict], list[dict]]:
    """(workspace, personal) specialist rows, with reserved ids excluded."""
    ws_rows = []
    for row in list_all_specialists(host, workspace=workspace):
        pid = str(row.get("id") or "")
        if pid in ("default", "main_client"):
            continue
        row = dict(row)
        row["scope"] = "workspace"
        ws_rows.append(row)
    personal = []
    uid = str(host.owner_user_id(create=False) or "")
    if uid:
        try:
            for row in up.list_user_specialists(host, uid):
                pid = str(row.get("id") or row.get("slug") or "")
                if pid in ("default", "main_client"):
                    continue
                row = dict(row)
                row["id"] = pid
                row["scope"] = "personal"
                personal.append(row)
        except Exception:  # noqa: BLE001 - personal plane omission never hides workspace rows
            pass
    return ws_rows, sorted(personal, key=lambda r: str(r.get("id") or ""))


def _get_specialists(h: Any, query: dict[str, str]) -> None:
    host = _host()
    workspace_rows, personal = _scope_rows(host, workspace=str(query.get("workspace") or ""))
    h._write_json({
        "ok": True,
        "specialists": [*workspace_rows, *personal],
        "workspace": workspace_rows,
        "personal": personal,
    }, 200)


def _body(h: Any) -> dict | None:
    body = h._read_json()
    if body is None:
        return None
    if not isinstance(body, dict):
        h.send_error(400, "JSON object body is required")
        return None
    return body


def _workspace_for_body(host, body: dict):
    ws_id = str(body.get("workspace") or "").strip()
    if not ws_id:
        raise ValueError("workspace is required for scope='workspace'")
    if not host.workspace_exists(ws_id):
        raise KeyError(f"unknown workspace: {ws_id}")
    return host.workspace(ws_id)


def _reserved_slug(slug: str) -> bool:
    return str(slug or "").strip() in ("", "default", "main_client")


def _personal_uid(host) -> str:
    uid = str(host.owner_user_id(create=False) or "")
    if not uid:
        raise ValueError("user plane unavailable")
    return uid


_ARCHIVE_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*\Z")


def _valid_archive_id(value: str) -> bool:
    return bool(
        isinstance(value, str)
        and value not in ("", ".", "..")
        and "/" not in value
        and "\\" not in value
        and ".." not in value
        and _ARCHIVE_ID_RE.fullmatch(value)
    )


def _list_archived_specialists(h: Any) -> None:
    try:
        host = _host()
        from .ownership import list_archived_user_specialist_records

        rows = list_archived_user_specialist_records(host, _personal_uid(host))
        h._write_json({"ok": True, "specialists": rows}, 200)
    except ValueError as exc:
        h.send_error(400, str(exc))
    except Exception as exc:  # noqa: BLE001
        h.send_error(500, str(exc))


def _restore_archived_specialist(h: Any, archive_id: str) -> None:
    try:
        if not _valid_archive_id(archive_id):
            raise ValueError("invalid archive id")
        host = _host()
        uid = _personal_uid(host)
        if any(str(row.get("id") or "") == archive_id for row in up.list_user_specialists(host, uid)):
            h.send_error(409, "active specialist with this id already exists")
            return
        from .ownership import restore_user_specialist_record

        restored = restore_user_specialist_record(
            host, uid, archive_id, node=str(host.host_id()))
        if restored is None:
            h.send_error(404, "unknown archived specialist")
            return
        h._write_json({"ok": True, "specialist": restored}, 200)
    except ValueError as exc:
        h.send_error(400, str(exc))
    except Exception as exc:  # noqa: BLE001
        h.send_error(500, str(exc))


def _delete_archived_specialist(h: Any, archive_id: str) -> None:
    try:
        if not _valid_archive_id(archive_id):
            raise ValueError("invalid archive id")
        host = _host()
        uid = _personal_uid(host)
        from .ownership import delete_user_specialist_record, list_archived_user_specialist_records

        if not any(str(row.get("archive_id") or "") == archive_id
                   for row in list_archived_user_specialist_records(host, uid)):
            h.send_error(404, "unknown archived specialist")
            return
        delete_user_specialist_record(host, uid, archive_id, node=str(host.host_id()))
        h._write_json({"ok": True, "archive_id": archive_id}, 200)
    except ValueError as exc:
        h.send_error(400, str(exc))
    except Exception as exc:  # noqa: BLE001
        h.send_error(500, str(exc))


def _write_specialist(h: Any, *, slug: str = "", patch: bool = False,
                      query: dict[str, str] | None = None) -> None:
    body = _body(h)
    if body is None:
        return
    body = dict(body)
    if query:
        if not str(body.get("workspace") or "").strip():
            body["workspace"] = str(query.get("workspace") or "")
        if not str(body.get("scope") or "").strip():
            body["scope"] = str(query.get("scope") or "")
    host = _host()
    scope = str(body.get("scope") or "workspace").strip()
    if scope not in ("workspace", "personal"):
        h.send_error(400, "scope must be 'workspace' or 'personal'")
        return
    slug = str(body.get("slug") or body.get("id") or slug or "").strip()
    if _reserved_slug(slug):
        h.send_error(400, "specialist slug is required and cannot be default/main_client")
        return
    data = {k: v for k, v in body.items()
            if k not in ("scope", "workspace", "slug")}
    data["id"] = slug
    raw_role = str(body.get("role") or "").strip()
    data["role"] = raw_role or "specialist"
    import json as _json

    from .surface import USER_SURFACE, validate_write

    issues = validate_write(f"specialists/{slug}.json", _json.dumps(data), USER_SURFACE)
    errors = [i for i in issues if i.severity == "error"]
    if errors:
        h._write_json(
            {"ok": False, "error": errors[0].message,
             "issues": [i.to_dict() for i in issues]},
            422,
        )
        return
    try:
        if scope == "personal":
            uid = _personal_uid(host)
            if patch:
                existing = next((dict(row) for row in up.list_user_specialists(host, uid)
                                 if str(row.get("id") or "") == slug), None)
                if existing is None:
                    h.send_error(404, "unknown personal specialist")
                    return
                merged = dict(existing)
                merged.update(data)
                data = merged
            row = up.write_user_specialist(host, uid, slug, data)
            try:
                from .ownership import upsert_user_specialist_record

                upsert_user_specialist_record(
                    host, uid, slug, row, node=str(host.host_id()))
            except Exception as exc:  # noqa: BLE001 - file write is authoritative locally; datom retries via projection
                log = __import__("logging").getLogger(__name__)
                log.warning("user specialist datom projection failed for %s: %s", slug, exc)
        else:
            ws = _workspace_for_body(host, body)
            from agents_relay.workspaces import create_persona, get_persona

            if patch:
                existing = get_persona(ws, slug)
                if not existing or str(existing.get("role") or "") != "specialist":
                    h.send_error(404, "unknown workspace specialist")
                    return
                merged = dict(existing)
                merged.update(data)
                data = merged
            row = create_persona(ws, slug, data)
        row = dict(row)
        row["scope"] = scope
        h._write_json({"ok": True, "specialist": row}, 200 if patch else 201)
    except KeyError as exc:
        h.send_error(404, str(exc))
    except ValueError as exc:
        h.send_error(400, str(exc))
    except Exception as exc:  # noqa: BLE001
        h.send_error(500, str(exc))


def _delete_specialist(h: Any, slug: str, query: dict[str, str]) -> None:
    host = _host()
    scope = str(query.get("scope") or "workspace").strip()
    hard = str(query.get("hard") or "") == "1"
    if scope not in ("workspace", "personal"):
        h.send_error(400, "scope must be 'workspace' or 'personal'")
        return
    if _reserved_slug(slug):
        h.send_error(400, "invalid specialist slug")
        return
    try:
        if scope == "personal":
            uid = _personal_uid(host)
            existing = next((dict(row) for row in up.list_user_specialists(host, uid)
                             if str(row.get("id") or "") == slug), None)
            removed = False
            if existing is not None:
                if hard:
                    from .ownership import delete_user_specialist_record

                    delete_user_specialist_record(
                        host, uid, slug, node=str(host.host_id()))
                else:
                    from .ownership import archive_user_specialist_record

                    archive_user_specialist_record(
                        host, uid, slug, existing, node=str(host.host_id()))
                up.delete_user_specialist(host, uid, slug)
                removed = True
        else:
            ws_id = str(query.get("workspace") or "").strip()
            if not ws_id or not host.workspace_exists(ws_id):
                h.send_error(404, "unknown workspace")
                return
            from agents_relay.workspaces import delete_persona

            removed = delete_persona(host.workspace(ws_id), slug, hard=hard) is not None
        if not removed:
            h.send_error(404, "unknown specialist")
            return
        h._write_json({"ok": True, "deleted": slug, "scope": scope, "archived": not hard}, 200)
    except ValueError as exc:
        h.send_error(400, str(exc))
    except Exception as exc:  # noqa: BLE001
        h.send_error(500, str(exc))


def dispatch(h: Any, method: str, path: str, query: dict[str, str]) -> bool:
    """Handle ``/v1/main-client`` and ``/v1/specialists``; caller pre-filters."""
    parts = _parts(path)
    if parts[2] == "main-client":
        if method == "GET":
            _get_main_client(h)
        elif method == "PATCH":
            _patch_main_client(h)
        else:
            h.send_error(405, "method not allowed")
        return True
    if parts[2] == "specialists":
        if len(parts) >= 4 and parts[3] == "archived":
            if len(parts) == 4 and method == "GET":
                _list_archived_specialists(h)
            elif len(parts) == 6 and parts[5] == "restore" and method == "POST":
                _restore_archived_specialist(h, parts[4])
            elif len(parts) == 5 and method == "DELETE":
                _delete_archived_specialist(h, parts[4])
            elif len(parts) == 4 or (len(parts) == 6 and parts[5] == "restore") or len(parts) == 5:
                h.send_error(405, "method not allowed")
            else:
                h.send_error(404, "unknown archived specialist route")
            return True
        if len(parts) == 3 and method == "GET":
            _get_specialists(h, query)
        elif len(parts) == 3 and method == "POST":
            _write_specialist(h, query=query)
        elif len(parts) == 4 and method == "PATCH":
            _write_specialist(h, slug=parts[3], patch=True, query=query)
        elif len(parts) == 4 and method == "DELETE":
            _delete_specialist(h, parts[3], query)
        else:
            h.send_error(405, "method not allowed")
        return True
    h.send_error(404, "unknown main-client route")
    return True

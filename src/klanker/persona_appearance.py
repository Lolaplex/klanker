"""Persona look and picture, scoped to one workspace.

The relay keeps the persona manifest. It does not learn ``appearance``
or ``avatar``. Those live in the workspace store as one ``persona:face``
value on ``persona:<id>``, so the sync domain carries the face without
mixing same-named personas from unrelated workspaces. The host store may
hold a workspace-scoped fallback under
``ws_persona:<workspace>:<persona>``; it never overrides a newer
workspace row. A rename writes the manifest name and leaves the face in
place.

``install_persona_face`` wraps the persona reads and updates the shell
already calls. The relay field set is not changed.
"""

from __future__ import annotations

import base64
import json
from typing import Any

FACE_ATTR = "persona:face"
AVATAR_BYTE_LIMIT = 512 * 1024
AVATAR_MIMES = ("image/png", "image/jpeg", "image/webp", "image/gif")

_installed = False
_orig_list = None
_orig_create = None
_orig_get = None
_orig_post = None


class FaceError(ValueError):
    """The picture or the look cannot be stored."""


def install_persona_face() -> bool:
    """Wrap persona read and update. Safe to call more than once."""
    global _installed, _orig_list, _orig_create, _orig_get, _orig_post
    if _installed:
        return True
    import agents_relay.http_adapter as http
    import agents_relay.workspaces as ws

    _orig_list = ws.list_personas
    _orig_create = ws.create_persona
    _orig_get = ws.get_persona
    _orig_post = http.TurnHandler._handle_persona_post

    def list_personas(workspace):
        rows = _orig_list(workspace)
        return [attach_face(workspace, row) for row in rows]

    def get_persona(workspace, persona_id):
        row = _orig_get(workspace, persona_id)
        if isinstance(row, dict):
            return attach_face(workspace, row)
        return row

    def create_persona(workspace, persona_id, body=None):
        raw = dict(body) if isinstance(body, dict) else {}
        has_look = "appearance" in raw
        has_picture = "avatar" in raw
        look = raw.pop("appearance", None)
        picture = raw.pop("avatar", None)
        patch = None
        if has_look or has_picture:
            patch = checked_patch(
                workspace, persona_id, look, picture, has_look, has_picture)
        row = _orig_create(workspace, persona_id, raw)
        if patch is not None:
            write_face(workspace, persona_id, patch)
        if isinstance(row, dict):
            return attach_face(workspace, row)
        return row

    def handle_post(self, parts, query_params):
        try:
            return _orig_post(self, parts, query_params)
        except FaceError as exc:
            self.send_error(400, str(exc))
            return None

    ws.list_personas = list_personas
    ws.create_persona = create_persona
    ws.get_persona = get_persona
    http.TurnHandler._handle_persona_post = handle_post
    _installed = True
    return True


def uninstall_persona_face() -> None:
    """Restore the relay functions. Tests use this."""
    global _installed, _orig_list, _orig_create, _orig_get, _orig_post
    if not _installed:
        return
    import agents_relay.http_adapter as http
    import agents_relay.workspaces as ws

    ws.list_personas = _orig_list
    ws.create_persona = _orig_create
    ws.get_persona = _orig_get
    http.TurnHandler._handle_persona_post = _orig_post
    _installed = False


def attach_face(workspace, row: dict) -> dict:
    """Copy ``row`` and add the stored look and picture, when present."""
    out = dict(row)
    face = read_face(workspace, str(out.get("id") or ""))
    look = face.get("appearance")
    picture = face.get("avatar")
    if isinstance(look, dict):
        out["appearance"] = look
    if isinstance(picture, dict):
        out["avatar"] = picture
    return out


def local_node_id(host) -> str:
    """HLC node identity of the host owning this workspace store."""
    if host is not None:
        sync_node_id = getattr(host, "sync_node_id", None)
        if callable(sync_node_id):
            return str(sync_node_id())
        host_id = getattr(host, "host_id", None)
        if callable(host_id):
            return str(host_id())
    from .msgsync import local_node_id as env_node_id

    return env_node_id()


def _workspace_id(workspace) -> str:
    ws_id = str(getattr(workspace, "id", "") or "").strip()
    if ws_id:
        return ws_id
    root = getattr(workspace, "dir", None)
    if root is not None:
        return str(root).replace("\\", "/").rstrip("/").rsplit("/", 1)[-1] or "default"
    return "default"


def _ws_entity(persona_id: str) -> str:
    return f"persona:{persona_id}"


def _host_entity(workspace, persona_id: str) -> str:
    return f"ws_persona:{_workspace_id(workspace)}:{persona_id}"


def read_face(workspace, persona_id: str) -> dict:
    """Read this workspace's face; the host row is only a scoped fallback."""
    if not persona_id:
        return {}
    ws_face, ws_ord = _read_one(_ws_file(workspace), _ws_entity(persona_id))
    host_face, host_ord = _read_one(_host_file(workspace), _host_entity(workspace, persona_id))
    if ws_ord and (not host_ord or ws_ord >= host_ord):
        return ws_face
    if host_face:
        return host_face
    return ws_face


def write_face(workspace, persona_id: str, face: dict | None) -> None:
    """Store the face in the workspace sync store and a ws-scoped host cache."""
    if not persona_id:
        raise FaceError("The persona store is not available.")
    host = _host_file(workspace)
    mirror = _ws_file(workspace)
    if host is None and mirror is None:
        raise FaceError("The persona store is not available.")
    node = local_node_id(getattr(workspace, "host", None))
    if mirror is not None:
        _write_raw(mirror, _ws_entity(persona_id), face, node)
    if host is not None:
        _write_raw(host, _host_entity(workspace, persona_id), face, node)


def checked_patch(workspace, persona_id, look, picture, has_look: bool, has_picture: bool) -> dict | None:
    """Merge a write onto the stored face. ``None`` clears the record."""
    current = read_face(workspace, persona_id)
    if has_look:
        appearance = _check_look(look)
    else:
        appearance = current.get("appearance") if isinstance(current.get("appearance"), dict) else None
    if has_picture:
        avatar = None if picture is None else _check_picture(picture)
    else:
        avatar = current.get("avatar") if isinstance(current.get("avatar"), dict) else None
    if not appearance and not avatar:
        return None
    return {"appearance": appearance, "avatar": avatar}


def _check_look(value: Any) -> dict:
    if not isinstance(value, dict):
        raise FaceError("The look is not valid.")
    try:
        seed = int(value.get("seed"))
        hue = int(value.get("hue"))
        eye = float(value.get("eye"))
    except (TypeError, ValueError) as exc:
        raise FaceError("The look is not valid.") from exc
    if seed == 0 or hue < 0 or hue > 359 or eye < 0.7 or eye > 1.6:
        raise FaceError("The look is not valid.")
    out = {"seed": seed, "hue": hue, "eye": eye}
    # A body record is the wire form. An old shape name becomes its preset.
    # A look with neither stays without a body, and the client draws the square.
    if "body" in value and value.get("body") is not None:
        out["body"] = _clamp_body(value.get("body"))
    elif "shape" in value and value.get("shape") is not None:
        preset = _LEGACY_SHAPE.get(value.get("shape"))
        if preset is None:
            raise FaceError("The look is not valid.")
        out["body"] = dict(_BODY_PRESETS[preset])
    return out


_BODY_PRESETS = {
    "square": {"v": 1, "n": 4, "depth": 255, "round": 158, "turn": 32, "aspect": 128, "wobble": 0},
    "circle": {"v": 1, "n": 4, "depth": 255, "round": 255, "turn": 32, "aspect": 128, "wobble": 0},
    "tilt": {"v": 1, "n": 4, "depth": 255, "round": 158, "turn": 44, "aspect": 128, "wobble": 0},
    "triangle": {"v": 1, "n": 3, "depth": 255, "round": 150, "turn": 6, "aspect": 128, "wobble": 0},
    "pentagon": {"v": 1, "n": 5, "depth": 255, "round": 150, "turn": 0, "aspect": 128, "wobble": 0},
    "hexagon": {"v": 1, "n": 6, "depth": 255, "round": 140, "turn": 0, "aspect": 128, "wobble": 0},
    "star4": {"v": 1, "n": 4, "depth": 95, "round": 185, "turn": 8, "aspect": 128, "wobble": 0},
    "star5": {"v": 1, "n": 5, "depth": 80, "round": 170, "turn": 0, "aspect": 128, "wobble": 0},
    "star6": {"v": 1, "n": 6, "depth": 80, "round": 165, "turn": 0, "aspect": 128, "wobble": 0},
    "star8": {"v": 1, "n": 8, "depth": 100, "round": 175, "turn": 0, "aspect": 128, "wobble": 0},
    "clover": {"v": 1, "n": 4, "depth": 18, "round": 240, "turn": 0, "aspect": 128, "wobble": 0},
    "pill": {"v": 1, "n": 4, "depth": 255, "round": 255, "turn": 32, "aspect": 76, "wobble": 0},
    "blob": {"v": 1, "n": 6, "depth": 255, "round": 155, "turn": 6, "aspect": 148, "wobble": 220},
    "bean": {"v": 1, "n": 3, "depth": 255, "round": 200, "turn": 18, "aspect": 96, "wobble": 140},
}

_LEGACY_SHAPE = {
    "circle": "circle",
    "triangle": "triangle",
    "star": "star5",
    "square": "square",
    "pill": "pill",
    "blob": "blob",
}


def _clamp_body(value: Any) -> dict:
    if not isinstance(value, dict) or value.get("v") != 1:
        raise FaceError("The look is not valid.")

    def field(name: str, lo: int, hi: int) -> int:
        raw = value.get(name)
        if isinstance(raw, bool) or not isinstance(raw, int):
            raise FaceError("The look is not valid.")
        return max(lo, min(hi, raw))

    return {
        "v": 1,
        "n": field("n", 3, 8),
        "depth": field("depth", 0, 255),
        "round": field("round", 0, 255),
        "turn": field("turn", 0, 255),
        "aspect": field("aspect", 64, 192),
        "wobble": field("wobble", 0, 255),
    }


def _check_picture(value: Any) -> dict:
    if not isinstance(value, dict):
        raise FaceError("The picture is not valid.")
    renderer = value.get("renderer")
    mime = str(value.get("mime") or "")
    data = value.get("data")
    if renderer not in ("image", "sprite"):
        raise FaceError("The picture is not valid.")
    if mime not in AVATAR_MIMES:
        raise FaceError("Use a PNG, JPEG, WebP, or GIF file.")
    if not isinstance(data, str) or not data:
        raise FaceError("The picture is not valid.")
    try:
        raw = base64.b64decode(data, validate=True)
    except (ValueError, TypeError) as exc:
        raise FaceError("The picture is not valid.") from exc
    if len(raw) > AVATAR_BYTE_LIMIT:
        raise FaceError("The file is too large. The limit is 512 KB.")
    if not _magic_matches(mime, raw):
        raise FaceError("Use a PNG, JPEG, WebP, or GIF file.")
    out = {"renderer": renderer, "mime": mime, "data": data}
    if value.get("motion") is False:
        out["motion"] = False
    if renderer == "sprite":
        try:
            cols = int(value.get("cols"))
            rows = int(value.get("rows"))
        except (TypeError, ValueError) as exc:
            raise FaceError("Set the columns and the rows.") from exc
        if cols < 1 or cols > 12 or rows < 1 or rows > 12:
            raise FaceError("Set the columns and the rows.")
        out["cols"] = cols
        out["rows"] = rows
        fps = value.get("fps")
        if fps is not None:
            if isinstance(fps, bool) or not isinstance(fps, int) or fps < 1 or fps > 24:
                raise FaceError("The picture is not valid.")
            out["fps"] = fps
        frames = value.get("frames")
        if frames is not None:
            if isinstance(frames, bool) or not isinstance(frames, int) or frames < 1 or frames > cols * rows:
                raise FaceError("The picture is not valid.")
            out["frames"] = frames
        tracks = value.get("tracks")
        if tracks is not None:
            out["tracks"] = _check_tracks(tracks, cols, rows)
    return out


_SPRITE_CUES = (
    "idle",
    "asleep",
    "connecting",
    "thinking",
    "tool-running",
    "streaming",
    "waiting-for-user",
    "done",
    "error",
    "offline",
    "incompatible",
)


def _check_tracks(value: Any, cols: int, row_count: int) -> dict:
    if not isinstance(value, dict):
        raise FaceError("The picture is not valid.")
    out = {}
    for key, item in value.items():
        if key not in _SPRITE_CUES or not isinstance(item, dict):
            raise FaceError("The picture is not valid.")
        row = item.get("row")
        frames = item.get("frames")
        fps = item.get("fps")
        if isinstance(row, bool) or not isinstance(row, int) or row < 0 or row >= row_count:
            raise FaceError("The picture is not valid.")
        if isinstance(frames, bool) or not isinstance(frames, int) or frames < 1 or frames > cols:
            raise FaceError("The picture is not valid.")
        if isinstance(fps, bool) or not isinstance(fps, int) or fps < 1 or fps > 24:
            raise FaceError("The picture is not valid.")
        out[key] = {"row": row, "frames": frames, "fps": fps}
    return out


def _magic_matches(mime: str, raw: bytes) -> bool:
    if len(raw) < 12:
        return False
    if mime == "image/png":
        return raw.startswith(b"\x89PNG\r\n\x1a\n")
    if mime == "image/jpeg":
        return raw.startswith(b"\xff\xd8\xff")
    if mime == "image/gif":
        return raw.startswith((b"GIF87a", b"GIF89a"))
    if mime == "image/webp":
        return raw.startswith(b"RIFF") and raw[8:12] == b"WEBP"
    return False


def _host_file(workspace):
    """``<host>/store.db``. One file for every workspace of this instance."""
    host = getattr(workspace, "host", None)
    root = getattr(host, "dir", None)
    if root is None:
        return None
    from pathlib import Path

    return Path(root) / "store.db"


def _ws_file(workspace):
    path = getattr(workspace, "store_db", None)
    if path is None:
        return None
    from pathlib import Path

    return Path(path)


def _connect(path, create: bool):
    if path is None:
        return None
    if not create and not path.is_file():
        return None
    from agents_store.db import connect

    from .store_domains import ensure_domains

    conn = connect(path)
    ensure_domains(conn)
    return conn


def _read_one(path, eid: str) -> tuple[dict, str]:
    conn = _connect(path, create=False)
    if conn is None or not eid:
        return {}, ""
    try:
        row = conn.execute(
            "SELECT v, added, ord FROM datom WHERE e = ? AND a = ? ORDER BY ord DESC LIMIT 1",
            (eid, FACE_ATTR),
        ).fetchone()
    finally:
        conn.close()
    if row is None:
        return {}, ""
    raw, added, ord_key = row
    if not added or not isinstance(raw, str) or not raw:
        return {}, str(ord_key)
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return {}, str(ord_key)
    if not isinstance(data, dict):
        return {}, str(ord_key)
    return data, str(ord_key)


def _write_raw(path, eid: str, face: dict | None, node: str) -> None:
    conn = _connect(path, create=True)
    if conn is None:
        raise FaceError("The persona store is not available.")
    try:
        from agents_store.contracts import Change
        from agents_store.store import Store

        store = Store(conn, node)
        persona_id = eid.rsplit(":", 1)[-1]
        if not _entity_exists(conn, eid):
            minted = store.transact(
                [Change(e=None, a="persona:id", v=persona_id)],
                wrapper="store",
                entity=eid,
                note="persona face",
            )
            if minted.refusals:
                raise FaceError("The persona store did not accept the record.")
        current = store.view(eid).get(FACE_ATTR)
        if not face:
            if isinstance(current, str) and current:
                cleared = store.transact(
                    [Change(e=eid, a=FACE_ATTR, v=current, added=False)],
                    wrapper="store",
                    note="clear persona face",
                )
                if cleared.refusals:
                    raise FaceError("The persona store did not clear the record.")
            return
        payload = json.dumps(face, sort_keys=True, separators=(",", ":"))
        if payload == current:
            return
        saved = store.transact(
            [Change(e=eid, a=FACE_ATTR, v=payload)],
            wrapper="store",
            note="persona face",
        )
        if saved.refusals:
            raise FaceError("The persona store did not accept the record.")
    finally:
        conn.close()


def _entity_exists(conn, eid: str) -> bool:
    row = conn.execute("SELECT 1 FROM entity WHERE id = ? LIMIT 1", (eid,)).fetchone()
    return row is not None

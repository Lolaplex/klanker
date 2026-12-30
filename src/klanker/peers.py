"""One workspace shared directly with one other person's hub."""
from __future__ import annotations

import base64
import difflib
import hashlib
import hmac
import ipaddress
import json
import logging
import os
import re
import secrets
import threading
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from agents_keys.frames import sign_frame, verify_frame
from agents_store import mission_store
from agents_store.db import connect
from agents_store.ingest import ingest
from agents_wire.hlc import fresh_ord, next_seq

from .hub_topology import default_advertised_url
from .onboarding import key_slug, mint_user_did
from .store_domains import ensure_domains

log = logging.getLogger(__name__)

AUTH_ERROR = "peer authentication failed"
JOIN_ERROR = "this invitation is for somebody else"
MAX_BODY = 4 * 1024 * 1024
MAX_MEMORY_BYTES = 256 * 1024
INVITE_SECONDS = 7 * 24 * 3600
TASK_FIELDS = ("title", "goal", "status", "who")
TASK_KEYS = {"id", "title", "goal", "status", "updated_at", "who"}
STATE_KEYS = {"memory", "tasks", "repos", "names"}
BLOCKED_DIRS = {"projection", "staging", "user", "personas", "private", "rules"}
# Rules are orders to the agents: nobody else may write them.
BLOCKED_NAMES = {"user.md", "soul.md", "persona.md", "rules.md", "hard.md"}
_PATH_PART = re.compile(r"[^\x00-\x1f<>:\"|?*\\/]+")
_JOIN_KEYS = {"ws", "from", "to", "did", "kind", "sig", "ts", "token", "state", "base_hash", "full"}
_SYNC_KEYS = {"ws", "from", "to", "did", "kind", "sig", "ts", "state", "base_hash", "full", "leave"}


class PeerError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = int(status)


class ShareRefused(ValueError):
    pass


class _ShareGone(Exception):
    pass


def _now() -> float:
    return time.time()


def _iso(ts: float | None = None) -> str:
    return datetime.fromtimestamp(time.time() if ts is None else ts, timezone.utc).isoformat()


def _canon(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def base_hash(base: dict) -> str:
    return hashlib.sha256(_canon(base).encode("utf-8")).hexdigest()


# --- identity -------------------------------------------------------------

def owner_person(host) -> dict[str, str]:
    user = host.ensure_owner_user()
    uid = str(user.id)
    did = str(user.did or "").strip()
    if not did:
        did = mint_user_did(host, uid)
        try:
            host.update_user(uid, did=did)
        except Exception:  # noqa: BLE001 - the key file still proves the did
            pass
    name = str(user.display_name or "").strip() or uid
    return {"uid": uid, "name": name, "did": did}


_key_env_lock = threading.Lock()


def sign_user_frame(host, user_id: str, kind: str, payload: dict) -> dict:
    """Sign with the user's host key; tests hold several hosts in one process."""
    owner_person(host)
    with _key_env_lock:
        old = os.environ.get("AGENTS_KEYS_DIR")
        os.environ["AGENTS_KEYS_DIR"] = str(host.keys)
        try:
            return sign_frame(key_slug(user_id), kind, payload)
        finally:
            if old is None:
                os.environ.pop("AGENTS_KEYS_DIR", None)
            else:
                os.environ["AGENTS_KEYS_DIR"] = old


# --- peers.json -----------------------------------------------------------

def _peers_path(ws) -> Path:
    return Path(ws.dir) / "peers.json"


def _empty_file() -> dict:
    return {"v": 1, "people": {}, "repos_from_people": []}


def _read_peers(ws) -> dict:
    path = _peers_path(ws)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return _empty_file()
    if not isinstance(data, dict):
        return _empty_file()
    people = data.get("people") if isinstance(data.get("people"), dict) else {}
    repos = data.get("repos_from_people") if isinstance(data.get("repos_from_people"), list) else []
    return {"v": 1, **data, "people": people, "repos_from_people": repos}


def _write_peers(ws, data: dict) -> None:
    path = _peers_path(ws)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(data, ensure_ascii=False, sort_keys=True))
    os.replace(tmp, path)
    os.chmod(path, 0o600)


def _empty_base() -> dict:
    return {"memory": {}, "tasks": {}}


def _person_row(uid: str, *, name: str = "", did: str = "", state: str = "invited",
                role: str = "", url: str = "") -> dict:
    return {
        "uid": uid, "name": name, "did": did, "state": state,
        "last_at": "", "last_ts": 0.0, "error": "", "base": _empty_base(),
        "role": role, "url": url,
    }


def _save_person(ws, row: dict) -> None:
    data = _read_peers(ws)
    data.setdefault("people", {})[str(row.get("uid") or "")] = row
    _write_peers(ws, data)


def shared_with(ws) -> list[str]:
    """Names of the people who get the memory and the tasks of this workspace."""
    rows = _read_peers(ws)["people"].values()
    return [" ".join(str(row.get("name") or row.get("uid")).split())[:80]
            for row in rows if isinstance(row, dict) and row.get("state") == "active"]


def _update_person(ws, uid: str, **updates) -> dict | None:
    data = _read_peers(ws)
    row = data.get("people", {}).get(uid)
    if not isinstance(row, dict):
        return None
    row.update(updates)
    _write_peers(ws, data)
    return row


# --- allow list -----------------------------------------------------------

def _frontmatter_type_user(text: str) -> bool:
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return False
    for line in lines[1:]:
        if line.strip() == "---":
            return False
        key, sep, value = line.partition(":")
        if sep and key.strip().lower() == "type" and value.strip().strip('"\'').lower() == "user":
            return True
    return False


def memory_path_allowed(path: str) -> bool:
    if not isinstance(path, str) or not path or len(path) > 1024:
        return False
    if "\\" in path or path.startswith("/") or path.endswith("/"):
        return False
    parts = path.split("/")
    if any(not _PATH_PART.fullmatch(part) or part[0] in ". " or part[-1] in ". " for part in parts):
        return False  # hidden, or a name another system reads differently
    if not path.endswith(".md"):
        return False
    if any(part.lower() in BLOCKED_DIRS for part in parts[:-1]):
        return False
    if parts[-1].lower() in BLOCKED_NAMES:
        return False
    return True


def _redact(text: str) -> str:
    from agents_memory import redact as memory_redact

    return str(memory_redact.redact_secrets(text).text)


def _as_shared(text: str) -> str:
    """A file the way it leaves: the store takes secrets out, and so do we."""
    from .migrate import redact_text

    return _redact(redact_text(text)[0])


def _clean_memory_path(path: str) -> str:
    if not memory_path_allowed(path):
        raise ShareRefused("memory path is not shareable")
    return path


def _clean_repo(repo: Any) -> dict:
    if not isinstance(repo, dict) or set(repo) != {"name", "url"}:
        raise ShareRefused("repo entry is not shareable")
    name = str(repo.get("name") or "").strip()
    url = str(repo.get("url") or "").strip()
    if not name or len(name) > 200 or not url or len(url) > 1000 or any(c.isspace() for c in url):
        raise ShareRefused("repo entry is not shareable")
    if "://" not in url:
        if not re.fullmatch(r"git@[A-Za-z0-9._-]+:[A-Za-z0-9._~/-]+", url):
            raise ShareRefused("repo url is not shareable")
        return {"name": name, "url": url}
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError as exc:
        raise ShareRefused("repo url is not shareable") from exc
    if parts.scheme.lower() not in ("http", "https", "ssh") or not parts.hostname:
        raise ShareRefused("repo url is not shareable")
    if parts.password is not None or (parts.username is not None and parts.scheme.lower() != "ssh"):
        raise ShareRefused("repo url carries credentials")
    return {"name": name, "url": url}


def _clean_task(key: str, row: Any) -> dict:
    if not isinstance(row, dict) or set(row) != TASK_KEYS:
        raise ShareRefused("task entry is not shareable")
    if str(row.get("id") or "") != key or not key or len(key) > 160 or any(ord(c) < 32 for c in key):
        raise ShareRefused("task id is not shareable")
    out = {field: str(row.get(field) or "") for field in TASK_KEYS}
    out["id"] = key
    if not out["title"] or len(out["title"]) > 5000 or len(out["goal"]) > 20000:
        raise ShareRefused("task entry is not shareable")
    if out["status"] not in mission_store.MISSION_STATUSES:
        raise ShareRefused("task status is not shareable")
    if len(out["who"]) > 200 or len(out["updated_at"]) > 80:
        raise ShareRefused("task entry is not shareable")
    return out


def sanitize_state(raw: Any) -> dict:
    """Validate and redact the exact allow list, on send and on receive."""
    if not isinstance(raw, dict):
        raise ShareRefused("share state is not an object")
    unknown = set(raw) - STATE_KEYS
    if unknown:
        raise ShareRefused("share state carries unknown keys")
    memory_in = raw.get("memory") or {}
    tasks_in = raw.get("tasks") or {}
    repos_in = raw.get("repos") or []
    names_in = raw.get("names") or {}
    if not isinstance(memory_in, dict) or not isinstance(tasks_in, dict) \
            or not isinstance(repos_in, list) or not isinstance(names_in, dict):
        raise ShareRefused("share state has the wrong shape")
    memory = {}
    for path, value in memory_in.items():
        clean_path = _clean_memory_path(str(path))
        if value is None:
            memory[clean_path] = None
            continue
        if not isinstance(value, str):
            raise ShareRefused("memory text is not shareable")
        if len(value.encode("utf-8")) > MAX_MEMORY_BYTES:
            raise ShareRefused("memory file is too large")
        if _frontmatter_type_user(value):
            raise ShareRefused("user memory is not shareable")
        memory[clean_path] = _as_shared(value)
    tasks = {}
    for key, row in tasks_in.items():
        clean = _clean_task(str(key), row)
        tasks[clean["id"]] = clean
    repos = [_clean_repo(repo) for repo in repos_in]
    if set(names_in) - {"person", "workspace"}:
        raise ShareRefused("share names carry unknown keys")
    names = {
        "person": str(names_in.get("person") or "")[:200],
        "workspace": str(names_in.get("workspace") or "")[:200],
    }
    return {"memory": memory, "tasks": tasks, "repos": repos, "names": names}


# --- local projection -----------------------------------------------------

def _open_store(ws):
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(conn)
    return conn


def _memory_rows(conn) -> dict[str, dict[str, str]]:
    """``path -> {entity, text, host}`` of the notes the store knows."""
    grouped: dict[str, dict[str, str]] = {}
    for entity, attr, value in conn.execute(
            "SELECT e, a, v FROM v_current WHERE e GLOB 'mem:*'"):
        grouped.setdefault(str(entity), {"entity": str(entity)})[str(attr)] = str(value or "")
    from .migrate import note_path

    return {note_path(row["mem:file"]): row for row in grouped.values()
            if row.get("mem:file") and "mem:text" in row}


def _inside(root: Path, path: Path) -> bool:
    """False when a link leads out of the memory folder."""
    try:
        return path.resolve().is_relative_to(root.resolve())
    except OSError:
        return False


def _memory_from_disk(ws) -> dict[str, str]:
    root = Path(ws.memory)
    out = {}
    if not root.is_dir():
        return out
    for path in sorted(root.rglob("*.md")):
        try:
            rel = path.relative_to(root).as_posix()
        except ValueError:
            continue
        if not memory_path_allowed(rel) or not path.is_file() or not _inside(root, path):
            continue
        try:
            if path.stat().st_size > MAX_MEMORY_BYTES:
                continue
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        if not _frontmatter_type_user(text):
            out[rel] = text
    return out


def _memory_map(conn, ws, node: str) -> dict[str, str]:
    """The files, and the notes of the person's other devices.

    Files come first: the store skips notes that may be personal, and a
    changed file reaches it only later. A note of another device
    is in the store alone.
    """
    root = Path(ws.memory)
    out = {}
    for path, row in _memory_rows(conn).items():
        if row.get("mem:host") != node and not (root / path).exists() \
                and memory_path_allowed(path) and _inside(root, root / path) \
                and len(row["mem:text"].encode("utf-8")) <= MAX_MEMORY_BYTES \
                and not _frontmatter_type_user(row["mem:text"]):
            out[path] = row["mem:text"]
    out.update(_memory_from_disk(ws))
    return out


def _who_rows(conn) -> dict[str, str]:
    try:
        rows = conn.execute("SELECT e, v FROM v_current WHERE a = 'mission:who'").fetchall()
    except Exception:  # noqa: BLE001
        return {}
    return {str(entity): str(value or "") for entity, value in rows}


def _task_rows(conn, ws_id: str) -> dict[str, dict]:
    who = _who_rows(conn)
    out = {}
    for mission in mission_store.list_missions(conn, include_archived=True):
        meta = mission.get("meta") or {}
        if bool(meta.get("auto_managed")):
            continue
        mission_id = str(mission.get("mission_id") or "")
        if not mission_id:
            continue
        status = "archived" if meta.get("dismissed") else str(meta.get("status") or "active")
        if status not in mission_store.MISSION_STATUSES:
            continue
        out[mission_id] = {
            "id": mission_id,
            "title": str(meta.get("title") or ""),
            "goal": str(meta.get("goal") or ""),
            "status": status,
            "updated_at": str(meta.get("updated_at") or ""),
            "who": who.get(str(mission.get("entity") or f"mission:{mission_id}"), ""),
        }
    return out


def _repo_rows(ws) -> list[dict]:
    out = []
    for row in getattr(ws, "repos", ()) or ():
        try:
            out.append(_clean_repo({"name": str(row.get("slug") or ""), "url": str(row.get("url") or "")}))
        except ShareRefused:
            continue
    return out


def collect_state(host, ws) -> dict:
    """Current local allow-listed state."""
    from .usermigrate import project_workspace_memory

    conn = None
    try:
        conn = _open_store(ws)
        try:
            project_workspace_memory(conn, host, ws, node=str(host.host_id()))
        except Exception:  # noqa: BLE001 - a memory edit must not stop the exchange
            log.exception("memory projection before peer exchange failed")
        state = {
            "memory": _memory_map(conn, ws, str(host.host_id())),
            "tasks": _task_rows(conn, str(ws.id)),
            "repos": _repo_rows(ws),
            "names": {"person": owner_person(host)["name"], "workspace": str(ws.label or ws.id)},
        }
        return sanitize_state(state)
    finally:
        if conn is not None:
            conn.close()


def mission_who(conn, mission_id: str) -> str:
    entity = mission_id if str(mission_id).startswith("mission:") else f"mission:{mission_id}"
    row = conn.execute(
        "SELECT v FROM v_current WHERE e = ? AND a = 'mission:who'",
        (entity,)).fetchone()
    return str(row[0] or "") if row else ""


def _ingest_datoms(conn, node: str, datoms: list[tuple[str, str, str, bool]]) -> None:
    if not datoms:
        return
    ensure_domains(conn)
    origin = f"proj@{node}:mission:peer"
    own_tx = not conn.in_transaction
    if own_tx:
        conn.execute("BEGIN IMMEDIATE")
    try:
        res = ingest(conn, origin, next_seq(conn, origin), fresh_ord(conn, node), datoms)
        if res.refused:
            raise ValueError("peer mission datoms refused")
        if own_tx:
            conn.execute("COMMIT")
    except BaseException:
        if own_tx and conn.in_transaction:
            conn.execute("ROLLBACK")
        raise


def note_mission_person(host, conn, mission_id: str) -> None:
    """Record the host owner's display name as the person working on a mission."""
    try:
        name = owner_person(host)["name"]
    except Exception:  # noqa: BLE001
        return
    set_mission_who(conn, mission_id, name)


def set_mission_who(conn, mission_id: str, name: str, *, node: str = "") -> None:
    if not node:
        try:
            from .msgsync import local_node_id

            node = local_node_id()
        except Exception:  # noqa: BLE001
            node = "peer"
    entity = mission_id if str(mission_id).startswith("mission:") else f"mission:{mission_id}"
    if mission_who(conn, mission_id) == str(name or ""):
        return
    _ingest_datoms(conn, node, [(entity, "mission:who", str(name or ""), True)])


def _write_task(conn, ws_id: str, row: dict, *, node: str) -> None:
    entity = row["id"] if str(row["id"]).startswith("mission:") else f"mission:{row['id']}"
    existing = mission_store.get_mission(conn, row["id"])
    if existing is None:
        meta = {
            "title": row["title"], "goal": row["goal"], "status": row["status"],
            "workspace_id": str(ws_id), "auto_managed": False,
            "title_locked": False, "status_locked": False,
            "created_at": row["updated_at"] or _iso(), "updated_at": row["updated_at"] or _iso(),
            "closed_at": None,
        }
        summary = {"decisions": [], "outcomes": [], "open_questions": [], "next_action": ""}
    else:
        meta = dict(existing.get("meta") or {})
        summary = None
        meta["title"] = row["title"]
        meta["goal"] = row["goal"]
        meta["status"] = row["status"]
        meta["workspace_id"] = str(ws_id)
        meta["auto_managed"] = False
        meta["updated_at"] = row["updated_at"] or meta.get("updated_at") or _iso()
    if row["status"] in ("done", "archived") and not meta.get("closed_at"):
        meta["closed_at"] = meta["updated_at"]
    if row["status"] not in ("done", "archived"):
        meta["closed_at"] = None
    datoms = []
    current_meta = existing and (existing.get("meta") or {})
    if existing is None or mission_store._canon(meta) != mission_store._canon(current_meta):
        datoms.append((entity, "mission:meta", mission_store._canon(meta), True))
    if summary is not None:
        datoms.append((entity, "mission:summary", mission_store._canon(summary), True))
    if mission_who(conn, row["id"]) != row["who"]:
        datoms.append((entity, "mission:who", row["who"], True))
    _ingest_datoms(conn, node, datoms)


# --- diffs and merge ------------------------------------------------------

def state_base(state: dict) -> dict:
    return {
        "memory": {p: t for p, t in (state.get("memory") or {}).items() if t is not None},
        "tasks": dict(state.get("tasks") or {}),
    }


def diff_state(state: dict, base: dict, *, full: bool = False) -> dict:
    base = base if isinstance(base, dict) else _empty_base()
    memory = {}
    base_memory = base.get("memory") or {}
    current_memory = state.get("memory") or {}
    for path in sorted(set(base_memory) | set(current_memory)):
        if full or current_memory.get(path) != base_memory.get(path):
            memory[path] = current_memory.get(path)
    tasks = {}
    base_tasks = base.get("tasks") or {}
    current_tasks = state.get("tasks") or {}
    for task_id in sorted(set(base_tasks) | set(current_tasks)):
        if task_id in current_tasks and (full or current_tasks[task_id] != base_tasks.get(task_id)):
            tasks[task_id] = current_tasks[task_id]
    return {
        "memory": memory, "tasks": tasks,
        "repos": list(state.get("repos") or []),
        "names": dict(state.get("names") or {}),
    }


def _effective_memory(diff: dict, base: dict, *, full: bool) -> dict[str, str]:
    if full:
        return {p: t for p, t in diff.items() if t is not None}
    out = dict(base)
    for path, text in diff.items():
        if text is None:
            out.pop(path, None)
        else:
            out[path] = text
    return out


def _effective_tasks(diff: dict, base: dict, *, full: bool) -> dict[str, dict]:
    if full:
        return dict(diff)
    out = dict(base)
    out.update(diff)
    return out


def _edits(base_lines: list[str], new_lines: list[str], side: str) -> list[tuple]:
    out = []
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, base_lines, new_lines).get_opcodes():
        if tag != "equal":
            out.append((i1, i2, list(new_lines[j1:j2]), side))
    return out


def _overlap(a: tuple, b: tuple) -> bool:
    a_pos = a[1] > a[0]
    b_pos = b[1] > b[0]
    if a_pos and b_pos:
        return a[0] < b[1] and b[0] < a[1]
    if not a_pos and not b_pos:
        return a[0] == b[0]
    ins, pos = (a, b) if not a_pos else (b, a)
    return pos[0] < ins[0] < pos[1]


def _apply_side(base_lines: list[str], start: int, end: int, edits: list[tuple], side: str) -> list[str]:
    out: list[str] = []
    pos = start
    for edit in sorted((e for e in edits if e[3] == side), key=lambda e: (e[0], e[1])):
        if edit[0] > pos:
            out.extend(base_lines[pos:edit[0]])
        out.extend(edit[2])
        pos = max(pos, edit[1])
    out.extend(base_lines[pos:end])
    return out


def merge_lines(base: str, own: str, other: str) -> tuple[str, bool]:
    """Line three-way merge; overlapping edits keep own lines, then other lines."""
    if own == other:
        return own, False
    base_lines = base.splitlines(keepends=True)
    own_lines = own.splitlines(keepends=True)
    other_lines = other.splitlines(keepends=True)
    own_edits = _edits(base_lines, own_lines, "own")
    other_edits = _edits(base_lines, other_lines, "other")
    edits = []
    for edit in own_edits + other_edits:
        duplicate = any(e[:3] == edit[:3] and e[3] != edit[3] for e in edits)
        if not duplicate and edit[:3] not in [e[:3] for e in edits]:
            edits.append(edit)
    edits.sort(key=lambda e: (e[0], e[1], e[3]))
    groups: list[list[tuple]] = []
    for edit in edits:
        for group in groups:
            if any(_overlap(edit, old) for old in group):
                group.append(edit)
                break
        else:
            groups.append([edit])
    for group in groups:
        group.sort(key=lambda e: (e[0], e[1], e[3]))
    groups.sort(key=lambda group: (min(e[0] for e in group), min(e[1] for e in group)))
    out: list[str] = []
    pos = 0
    conflicted = False
    for group in groups:
        start = min(e[0] for e in group)
        end = max(e[1] for e in group)
        if start > pos:
            out.extend(base_lines[pos:start])
        if len(group) == 1:
            out.extend(group[0][2])
        else:
            conflicted = True
            out.extend(_apply_side(base_lines, start, end, group, "own"))
            out.extend(_apply_side(base_lines, start, end, group, "other"))
        pos = max(pos, end)
    out.extend(base_lines[pos:])
    return "".join(out), conflicted


def _newer(a: dict, b: dict) -> dict:
    return a if str(a.get("updated_at") or "") >= str(b.get("updated_at") or "") else b


def merge_states(base: dict, mine: dict, theirs_diff: dict, *, full: bool = False,
                 own_uid: str = "", peer_uid: str = "") -> tuple[dict, list[dict]]:
    base_memory = dict((base or {}).get("memory") or {})
    base_tasks = dict((base or {}).get("tasks") or {})
    mine_memory = dict(mine.get("memory") or {})
    theirs_memory = _effective_memory(dict(theirs_diff.get("memory") or {}), base_memory, full=full)
    merged_memory = {}
    versions = []
    stamp = str(int(time.time() * 1000))
    missing = object()
    for path in sorted(set(base_memory) | set(mine_memory) | set(theirs_memory)):
        old = base_memory.get(path, missing)
        local = mine_memory.get(path, missing)
        remote = theirs_memory.get(path, missing)
        if local == remote:
            if local is not missing:
                merged_memory[path] = local
            continue
        if old == local:
            if remote is not missing:
                merged_memory[path] = remote
            continue
        if old == remote:
            if local is not missing:
                merged_memory[path] = local
            continue
        if local is missing:
            merged_memory[path] = remote
            continue
        if remote is missing:
            merged_memory[path] = local
            continue
        # Both wrote in it: the text is combined, and both versions are kept.
        text, conflicted = merge_lines("" if old is missing else str(old), str(local), str(remote))
        merged_memory[path] = text
        if old is not missing or conflicted:
            versions.extend([
                {"path": path, "uid": own_uid, "text": str(local), "stamp": stamp},
                {"path": path, "uid": peer_uid, "text": str(remote), "stamp": stamp},
            ])

    mine_tasks = dict(mine.get("tasks") or {})
    theirs_tasks = _effective_tasks(dict(theirs_diff.get("tasks") or {}), base_tasks, full=full)
    merged_tasks = {}
    for task_id in sorted(set(base_tasks) | set(mine_tasks) | set(theirs_tasks)):
        old = base_tasks.get(task_id)
        local = mine_tasks.get(task_id)
        remote = theirs_tasks.get(task_id)
        if local is None and remote is None:
            continue
        if local is None:
            merged_tasks[task_id] = dict(remote)
            continue
        if remote is None:
            merged_tasks[task_id] = dict(local)
            continue
        old = old or {}
        row = dict(local)
        for field in TASK_FIELDS:
            lv = str(local.get(field) or "")
            rv = str(remote.get(field) or "")
            bv = str(old.get(field) or "")
            if lv == rv:
                value = lv
            elif lv == bv:
                value = rv
            elif rv == bv:
                value = lv
            else:
                value = str(_newer(local, remote).get(field) or "")
            row[field] = value
        row["updated_at"] = max(str(old.get("updated_at") or ""), str(local.get("updated_at") or ""),
                                str(remote.get("updated_at") or ""))
        merged_tasks[task_id] = row

    repos: dict[str, dict] = {}
    for repo in list(theirs_diff.get("repos") or []) + list(mine.get("repos") or []):
        repos[str(repo.get("name") or "")] = dict(repo)  # mine is applied last and wins a name tie
    merged = sanitize_state({
        "memory": merged_memory,
        "tasks": merged_tasks,
        "repos": [repos[name] for name in sorted(repos)],
        "names": dict(mine.get("names") or {}),
    })
    return merged, versions


# --- writing merged results ------------------------------------------------

def _version_path(ws, row: dict) -> Path | None:
    path = str(row.get("path") or "")
    uid = re.sub(r"[^A-Za-z0-9._-]", "_", str(row.get("uid") or ""))
    stamp = re.sub(r"[^0-9]", "", str(row.get("stamp") or "")) or str(int(time.time()))
    if not memory_path_allowed(path) or not uid:
        return None
    return Path(ws.memory) / ".versions" / f"{path}.{stamp}.{uid}.md"


def _write_versions(ws, versions: list[dict]) -> None:
    for row in versions or []:
        target = _version_path(ws, row)
        if target is None or not isinstance(row.get("text"), str):
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        if not target.exists() or target.read_text(encoding="utf-8") != row["text"]:
            tmp = target.with_name(target.name + ".tmp")
            tmp.write_text(row["text"], encoding="utf-8")
            os.replace(tmp, target)


def apply_answer(host, ws, sent: dict, merged: dict, versions: list[dict]) -> None:
    """Take over the merged state, with what was written here since it was asked for."""
    now, more = merge_states(state_base(sent), collect_state(host, ws), merged, full=True,
                             own_uid=owner_person(host)["uid"], peer_uid="merged")
    apply_result(host, ws, now, versions=[*versions, *more])


def apply_result(host, ws, state: dict, *, versions: list[dict] | None = None) -> None:
    """Write one merged allow-listed state as files plus mission datoms."""
    state = sanitize_state(state)
    current = collect_state(host, ws)
    target_memory = {p: t for p, t in state["memory"].items() if t is not None}
    root = Path(ws.memory)
    changed = False
    for path, text in target_memory.items():
        target = root / path
        if not _inside(root, target):
            continue
        old = None
        try:
            old = target.read_text(encoding="utf-8") if target.is_file() else None
        except OSError:
            old = None
        if current["memory"].get(path) == text:
            continue  # the same, or a secret that never left is the difference
        if old != text:
            if old is not None and _as_shared(old) != old:
                versions = [*(versions or []), {"path": path, "uid": owner_person(host)["uid"], "text": old}]
            target.parent.mkdir(parents=True, exist_ok=True)
            tmp = target.with_name(target.name + ".tmp")
            tmp.write_text(text, encoding="utf-8")
            os.replace(tmp, target)
            changed = True
    for path in sorted(set(current["memory"]) - set(target_memory)):
        try:
            (root / path).unlink()
            changed = True
        except FileNotFoundError:
            pass
    _write_versions(ws, list(versions or []))

    from .usermigrate import project_workspace_memory

    conn = _open_store(ws)
    try:
        rows = _memory_rows(conn)
        gone = [rows[path] for path in set(current["memory"]) - set(target_memory) if path in rows]
        _ingest_datoms(conn, str(host.host_id()), [
            (row["entity"], attr, value, False)
            for row in gone for attr, value in row.items() if attr != "entity"])
        if changed or versions:
            project_workspace_memory(conn, host, ws, node=str(host.host_id()))
        node = str(host.host_id())
        current_tasks = _task_rows(conn, str(ws.id))
        for task_id, row in state["tasks"].items():
            if current_tasks.get(task_id) != row:
                _write_task(conn, str(ws.id), row, node=node)
    finally:
        conn.close()


def _remember_repos(host, ws, repos: list[dict]) -> None:
    own = {str(row.get("slug") or "") for row in getattr(ws, "repos", ()) or ()}
    remote = [dict(repo) for repo in repos if str(repo.get("name") or "") not in own]
    data = _read_peers(ws)
    data["repos_from_people"] = remote
    _write_peers(ws, data)


# --- invite and local surfaces ---------------------------------------------

def _home_workspace_id(host) -> str:
    try:
        from .orchestrator_home import home_workspace

        home = home_workspace(host)
        return str(getattr(home, "id", "") or "")
    except Exception:  # noqa: BLE001
        return ""


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def create_invite(host, ws_id: str, user_id: str, *, advertised_url: str = "") -> dict:
    ws_id = str(ws_id or "").strip()
    user_id = str(user_id or "").strip()
    if not ws_id or not host.workspace_exists(ws_id):
        raise PeerError(404, "workspace not found")
    if ws_id == _home_workspace_id(host):
        raise PeerError(400, "the home workspace cannot be shared")
    if not user_id or not user_id.startswith("u_"):
        raise PeerError(400, "user_id is required")
    me = owner_person(host)
    if user_id == me["uid"]:
        raise PeerError(400, "a workspace cannot be shared with yourself")
    ws = host.workspace(ws_id)
    data = _read_peers(ws)
    existing = data.get("people", {}).get(user_id)
    if isinstance(existing, dict) and str(existing.get("state") or "") != "left":
        raise PeerError(409, "this person already has a share")
    url = str(advertised_url or default_advertised_url()).strip().rstrip("/")
    if not url:
        raise PeerError(409, "this hub has no advertised url")
    token = secrets.token_urlsafe(32)
    row = _person_row(user_id, role="inviter")
    row.update({
        "token_hash": hashlib.sha256(token.encode()).hexdigest(),
        "expires_at": _now() + INVITE_SECONDS,
        "used": False,
    })
    data.setdefault("people", {})[user_id] = row
    _write_peers(ws, data)
    invite = {
        "v": 1, "url": url, "ws": ws_id, "label": str(ws.label or ws_id),
        "from": {"uid": me["uid"], "name": me["name"], "did": me["did"]},
        "to": user_id, "token": token,
    }
    return {"ok": True, "code": "klanker-share:" + _b64url(_canon(invite).encode("utf-8"))}


def people_overview(host, ws_id: str) -> dict:
    ws_id = str(ws_id or "").strip()
    if not ws_id or not host.workspace_exists(ws_id):
        raise PeerError(404, "workspace not found")
    ws = host.workspace(ws_id)
    state = collect_state(host, ws)
    data = _read_peers(ws)
    me = owner_person(host)
    people = []
    for uid in sorted(data.get("people", {})):
        row = data["people"][uid]
        if not isinstance(row, dict):
            continue
        people.append({
            "uid": uid,
            "name": str(row.get("name") or ""),
            "state": str(row.get("state") or "invited"),
            "last_at": str(row.get("last_at") or ""),
            "error": str(row.get("error") or ""),
        })
    return {
        "ok": True,
        "me": {"uid": me["uid"], "name": me["name"]},
        "people": people,
        "shares": {
            "memory": sorted(p for p, text in state["memory"].items() if text is not None),
            "tasks": len(state["tasks"]),
            "repos": [repo["name"] for repo in state["repos"]],
        },
        "repos_from_people": list(data.get("repos_from_people") or []),
    }


def _decode_invite(code: str) -> dict:
    try:
        if not str(code).startswith("klanker-share:"):
            raise ValueError
        raw = str(code)[len("klanker-share:"):]
        raw += "=" * (-len(raw) % 4)
        data = json.loads(base64.urlsafe_b64decode(raw.encode()).decode("utf-8"))
    except (ValueError, json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise PeerError(400, "the invitation code is not valid") from exc
    if not isinstance(data, dict) or data.get("v") != 1:
        raise PeerError(400, "the invitation code is not valid")
    required = {"v", "url", "ws", "label", "from", "to", "token"}
    if set(data) != required or not isinstance(data.get("from"), dict):
        raise PeerError(400, "the invitation code is not valid")
    sender = data["from"]
    if set(sender) != {"uid", "name", "did"}:
        raise PeerError(400, "the invitation code is not valid")
    return data


def _tailnet_host(hostname: str) -> bool:
    host = hostname.strip().strip("[]").lower().rstrip(".")
    if host.endswith(".ts.net"):
        return True
    try:
        return ipaddress.ip_address(host) in ipaddress.ip_network("100.64.0.0/10")
    except ValueError:
        return False


def join_url_allowed(url: str) -> bool:
    try:
        parts = urllib.parse.urlsplit(str(url or "").strip())
    except ValueError:
        return False
    if parts.username is not None or parts.password is not None or not parts.hostname:
        return False
    scheme = parts.scheme.lower()
    if scheme == "https":
        return True
    if scheme != "http":
        return False
    host = parts.hostname.strip().lower().rstrip(".")
    try:
        from agents_relay.http_adapter import _is_private_host

        private = bool(_is_private_host(host))
    except Exception:  # noqa: BLE001
        private = host in ("localhost", "::1") or host.startswith(("10.", "192.168.", "127."))
    return private or _tailnet_host(host)


# --- transport -------------------------------------------------------------

def http_transport(url: str, path: str, frame: dict):
    body = json.dumps(frame, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url.rstrip("/") + path, data=body, method="POST",
        headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=15) as res:
            raw = res.read(MAX_BODY + 1)
            status = int(res.status)
    except urllib.error.HTTPError as exc:
        raw = exc.read(MAX_BODY + 1)
        status = int(exc.code)
    if len(raw) > MAX_BODY:
        raise PeerError(0, "the exchange failed")
    try:
        payload = json.loads(raw.decode("utf-8")) if raw else {}
    except (UnicodeDecodeError, json.JSONDecodeError):
        payload = {}
    return status, payload if isinstance(payload, dict) else {}


def _call_transport(transport, url: str, path: str, frame: dict):
    try:
        status, payload = (transport or http_transport)(url, path, frame)
    except PeerError:
        raise
    except Exception as exc:
        raise PeerError(0, "the exchange failed") from exc
    if not isinstance(payload, dict):
        payload = {}
    return int(status or 0), payload


def _exchange_error(ws, uid: str, exc: Exception) -> None:
    row = _update_person(ws, uid, error="the last exchange failed")
    if row is not None:
        log.warning("peer exchange failed for workspace %s: %s", getattr(ws, "id", ""), type(exc).__name__)


def _verify_answer(expected_did: str, kind: str, frame: dict, *, ws_id: str, me: str, other: str,
                   asked: float) -> None:
    try:
        verify_frame(expected_did, kind, frame)
    except ValueError as exc:
        raise PeerError(403, AUTH_ERROR) from exc
    if str(frame.get("ws") or "") != ws_id or str(frame.get("from") or "") != other \
            or str(frame.get("to") or "") != me or frame.get("re") != asked:
        raise PeerError(403, AUTH_ERROR)


def join_share(host, code: str, *, transport=None) -> dict:
    invite = _decode_invite(code)
    me = owner_person(host)
    if str(invite["to"]) != me["uid"]:
        raise PeerError(403, JOIN_ERROR)
    url = str(invite["url"]).strip().rstrip("/")
    if not join_url_allowed(url):
        raise PeerError(403, "the invitation url is not allowed")
    ws_id = str(invite["ws"])
    sender = invite["from"]
    remote_uid = str(sender["uid"])
    if host.workspace_exists(ws_id):
        existing = _read_peers(host.workspace(ws_id)).get("people", {}).get(remote_uid)
        if not isinstance(existing, dict) or str(existing.get("role") or "") != "joiner":
            raise PeerError(409, "a different workspace with this id already exists")
        ws = host.workspace(ws_id)
    else:
        try:
            ws = host.create(ws_id, label=str(invite["label"] or ws_id))
        except Exception as exc:
            raise PeerError(409, "the workspace cannot be created") from exc
    row = _person_row(remote_uid, name=str(sender["name"] or ""), did=str(sender["did"] or ""),
                      state="invited", role="joiner", url=url)
    old = _read_peers(ws).get("people", {}).get(remote_uid)
    if isinstance(old, dict) and isinstance(old.get("base"), dict):
        row["base"] = old["base"]
        row["last_ts"] = float(old.get("last_ts") or 0)
    _save_person(ws, row)
    try:
        state = collect_state(host, ws)
        diff = diff_state(state, row.get("base") or _empty_base(), full=True)
        frame = sign_user_frame(host, me["uid"], "peer-join", {
            "ws": ws_id, "from": me["uid"], "to": remote_uid, "ts": _now(),
            "token": str(invite["token"]), "state": diff,
            "base_hash": base_hash(row.get("base") or _empty_base()), "full": True,
        })
        status, answer = _call_transport(transport, url, "/v1/peer/join", frame)
        if status != 200:
            raise PeerError(status, str(answer.get("error") or "the exchange failed"))
        _verify_answer(str(sender["did"]), "peer-join-result", answer,
                       ws_id=ws_id, me=me["uid"], other=remote_uid, asked=frame["ts"])
        merged = sanitize_state(answer.get("state") or {})
        versions = answer.get("versions") if isinstance(answer.get("versions"), list) else []
        apply_answer(host, ws, state, merged, versions)
        row.update({
            "state": "active", "error": "", "base": state_base(merged),
            "last_ts": float(frame.get("ts") or 0), "last_at": _iso(),
        })
        _save_person(ws, row)
        _remember_repos(host, ws, merged["repos"])
        return {"ok": True, "workspace": ws_id}
    except Exception as exc:
        _exchange_error(ws, remote_uid, exc)
        if isinstance(exc, PeerError):
            raise
        raise PeerError(0, "the exchange failed") from exc


# --- exchange caller --------------------------------------------------------

def _peer_row_for_call(ws, uid: str) -> dict:
    row = _read_peers(ws).get("people", {}).get(uid)
    if not isinstance(row, dict):
        raise PeerError(404, "share not found")
    if str(row.get("state") or "") != "active":
        raise PeerError(410, "the share ended")
    if str(row.get("role") or "") != "joiner" or not str(row.get("url") or ""):
        raise PeerError(409, "this hub does not call the other side")
    return row


def _handle_remote_status(ws, uid: str, status: int, answer: dict) -> None:
    if status == 410:
        _update_person(ws, uid, state="left", error="the other side ended the share")
        raise PeerError(410, "the share ended")
    if status != 200:
        raise PeerError(status, str(answer.get("error") or "the exchange failed"))


def sync_once(host, ws_id: str, uid: str, *, transport=None, full: bool = False) -> bool:
    if not host.workspace_exists(ws_id):
        raise PeerError(404, "workspace not found")
    ws = host.workspace(ws_id)
    row = dict(_peer_row_for_call(ws, uid))
    me = owner_person(host)
    url = str(row["url"]).rstrip("/")
    try:
        want_full = bool(full)
        for _attempt in range(2):
            state = collect_state(host, ws)
            base = row.get("base") if isinstance(row.get("base"), dict) else _empty_base()
            diff = diff_state(state, base, full=want_full)
            frame = sign_user_frame(host, me["uid"], "peer-sync", {
                "ws": ws_id, "from": me["uid"], "to": uid, "ts": _now(),
                "state": diff, "base_hash": base_hash(base), "full": want_full,
            })
            status, answer = _call_transport(transport, url, "/v1/peer/sync", frame)
            _handle_remote_status(ws, uid, status, answer)
            _verify_answer(str(row.get("did") or ""), "peer-sync-result", answer,
                           ws_id=ws_id, me=me["uid"], other=uid, asked=frame["ts"])
            if answer.get("need_full") is True and not want_full:
                want_full = True
                continue
            merged = sanitize_state(answer.get("state") or {})
            versions = answer.get("versions") if isinstance(answer.get("versions"), list) else []
            apply_answer(host, ws, state, merged, versions)
            row.update({
                "base": state_base(merged), "last_ts": float(frame.get("ts") or 0),
                "last_at": _iso(), "error": "", "backoff_until": 0, "fails": 0,
            })
            _save_person(ws, row)
            _remember_repos(host, ws, merged["repos"])
            return True
        raise PeerError(0, "the exchange failed")
    except Exception as exc:
        _exchange_error(ws, uid, exc)
        if isinstance(exc, PeerError):
            raise
        raise PeerError(0, "the exchange failed") from exc


def end_share(host, ws_id: str, uid: str, *, transport=None) -> dict:
    if not host.workspace_exists(ws_id):
        raise PeerError(404, "workspace not found")
    ws = host.workspace(ws_id)
    row = _read_peers(ws).get("people", {}).get(uid)
    if not isinstance(row, dict):
        raise PeerError(404, "share not found")
    row = dict(row)
    if str(row.get("role") or "") == "joiner" and str(row.get("state") or "") == "active" \
            and str(row.get("url") or ""):
        try:
            me = owner_person(host)
            frame = sign_user_frame(host, me["uid"], "peer-sync", {
                "ws": ws_id, "from": me["uid"], "to": uid, "ts": _now(), "leave": True,
                "state": {"memory": {}, "tasks": {}, "repos": []},
                "base_hash": base_hash(row.get("base") if isinstance(row.get("base"), dict) else _empty_base()),
            })
            _call_transport(transport, str(row["url"]).rstrip("/"), "/v1/peer/sync", frame)
        except Exception:  # noqa: BLE001 - leaving locally must not depend on reachability
            pass
    row["state"] = "left"
    row["error"] = ""
    _save_person(ws, row)
    return {"ok": True}


# --- exchange receiver ------------------------------------------------------

_failures: dict[str, list[float]] = {}
_fail_lock = threading.Lock()
_merge_locks: dict[str, threading.Lock] = {}
_merge_locks_guard = threading.Lock()


def _rate_over(addr: str) -> bool:
    now = _now()
    with _fail_lock:
        rows = [ts for ts in _failures.get(addr, []) if now - ts < 60]
        _failures[addr] = rows
        return len(rows) >= 10


def _record_failure(addr: str) -> None:
    with _fail_lock:
        rows = [ts for ts in _failures.get(addr, []) if _now() - ts < 60]
        rows.append(_now())
        _failures[addr] = rows


def _workspace_lock(ws_id: str) -> threading.Lock:
    with _merge_locks_guard:
        return _merge_locks.setdefault(ws_id, threading.Lock())


def _float_ts(value: Any) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("bad ts")
    return float(value)


def _validate_frame(host, kind: str, frame: dict) -> tuple[Any, dict, dict, float]:
    if not isinstance(frame, dict):
        raise ValueError("bad frame")
    allowed = _JOIN_KEYS if kind == "peer-join" else _SYNC_KEYS
    if set(frame) - allowed:
        raise ValueError("unknown frame keys")
    ws_id = str(frame.get("ws") or "")
    peer_uid = str(frame.get("from") or "")
    me = owner_person(host)
    if not ws_id or not peer_uid or str(frame.get("to") or "") != me["uid"]:
        raise ValueError("bad frame parties")
    if not host.workspace_exists(ws_id):
        raise _ShareGone
    ws = host.workspace(ws_id)
    data = _read_peers(ws)
    row = data.get("people", {}).get(peer_uid)
    if not isinstance(row, dict) or str(row.get("state") or "") == "left":
        raise _ShareGone
    ts = _float_ts(frame.get("ts"))
    now = _now()
    if abs(now - ts) > 300 or ts <= float(row.get("last_ts") or 0):
        raise ValueError("bad ts")
    if kind == "peer-join":
        # A lost answer may be asked for again, but only by the key that joined.
        if bool(row.get("used")) and str(frame.get("did") or "") != str(row.get("did") or ""):
            raise ValueError("invite used")
        if float(row.get("expires_at") or 0) < now:
            raise ValueError("invite expired")
        token = frame.get("token")
        if not isinstance(token, str):
            raise ValueError("missing token")
        digest = hashlib.sha256(token.encode()).hexdigest()
        if not hmac.compare_digest(digest, str(row.get("token_hash") or "")):
            raise ValueError("bad token")
        verify_frame(str(frame.get("did") or ""), kind, frame)
    else:
        if str(row.get("state") or "") != "active":
            raise ValueError("share inactive")
        if str(frame.get("did") or "") != str(row.get("did") or ""):
            raise ValueError("did mismatch")
        verify_frame(str(row.get("did") or ""), kind, frame)
    return ws, row, me, ts


def _signed_answer(host, me_uid: str, kind: str, payload: dict) -> dict:
    return sign_user_frame(host, me_uid, kind, payload)


def _need_full_answer(host, me: dict, ws_id: str, peer_uid: str, kind: str, ts: float) -> dict:
    return _signed_answer(host, me["uid"], kind, {
        "ws": ws_id, "from": me["uid"], "to": peer_uid, "ts": _now(), "re": ts, "need_full": True,
    })


def _process_exchange(host, kind: str, frame: dict) -> dict:
    ws_id = str(_validate_frame(host, kind, frame)[0].id)
    with _workspace_lock(ws_id):
        return _exchange_locked(host, kind, frame, ws_id)


def _exchange_locked(host, kind: str, frame: dict, ws_id: str) -> dict:
    ws, row, me, ts = _validate_frame(host, kind, frame)
    peer_uid = str(frame.get("from"))
    result_kind = "peer-join-result" if kind == "peer-join" else "peer-sync-result"

    if kind == "peer-sync" and frame.get("leave") is True:
        _update_person(ws, peer_uid, state="left", error="the other side ended the share")
        return _signed_answer(host, me["uid"], result_kind, {
            "ws": ws_id, "from": me["uid"], "to": peer_uid, "ts": _now(), "re": ts, "left": True,
        })

    if not isinstance(frame.get("state"), dict) or not isinstance(frame.get("base_hash"), str):
        raise ValueError("missing exchange state")
    theirs = sanitize_state(frame.get("state"))
    base = row.get("base") if isinstance(row.get("base"), dict) else _empty_base()
    full = bool(frame.get("full"))
    if not hmac.compare_digest(str(frame.get("base_hash") or ""), base_hash(base)) and not full:
        return _need_full_answer(host, me, ws_id, peer_uid, result_kind, ts)

    mine = collect_state(host, ws)
    merged, versions = merge_states(
        base, mine, theirs, full=full,
        own_uid=me["uid"], peer_uid=peer_uid)
    apply_result(host, ws, merged, versions=versions)
    row = dict(row)
    row.update({
        "did": str(frame.get("did") or row.get("did") or ""),
        "name": str((theirs.get("names") or {}).get("person") or row.get("name") or ""),
        "state": "active", "used": bool(row.get("used")) or kind == "peer-join",
        "base": state_base(merged), "last_ts": ts, "last_at": _iso(), "error": "",
    })
    _save_person(ws, row)
    _remember_repos(host, ws, merged["repos"])
    return _signed_answer(host, me["uid"], result_kind, {
        "ws": ws_id, "from": me["uid"], "to": peer_uid, "ts": _now(), "re": ts,
        "state": merged, "versions": versions, "base_hash": base_hash(row["base"]),
    })


def handle_peer_request(host, method: str, path: str, body: Any, *, remote_addr: str = ""):
    """Transport-independent peer endpoint implementation used by HTTP and tests."""
    clean = path.rstrip("/")
    kind = {"/v1/peer/join": "peer-join", "/v1/peer/sync": "peer-sync"}.get(clean)
    if method != "POST" or kind is None:
        return 404, {"ok": False, "error": "not found"}
    addr = str(remote_addr or "unknown")
    try:
        answer = _process_exchange(host, kind, body)
        return 200, answer
    except _ShareGone:
        return 410, {"ok": False, "error": "the share ended"}
    except Exception as exc:  # noqa: BLE001 - every validation failure has one public text
        # Only failures are counted: behind a proxy everybody has the same address.
        if _rate_over(addr):
            return 429, {"ok": False, "error": "too many failed peer requests"}
        _record_failure(addr)
        log.warning("peer request refused from %s: %s", addr, type(exc).__name__)
        return 403, {"ok": False, "error": AUTH_ERROR}


# --- HTTP adapters ----------------------------------------------------------

def peer_route(path: str) -> bool:
    return path.rstrip("/") in ("/v1/peer/join", "/v1/peer/sync")


def dispatch_peer(h: Any, method: str, path: str) -> bool:
    clean = path.rstrip("/")
    if not peer_route(clean):
        return False
    try:
        length = int((h.headers.get("Content-Length") or "0").strip()) if hasattr(h, "headers") else 0
    except (TypeError, ValueError):
        h.send_error(400, "invalid Content-Length")
        return True
    if length > MAX_BODY:
        h.send_error(413, "request body too large")
        return True
    body = h._read_json()
    if body is None:
        return True
    try:
        raw_size = len(getattr(h, "received_body", b"") or json.dumps(body).encode("utf-8"))
    except (TypeError, UnicodeEncodeError):
        raw_size = 0
    if raw_size > MAX_BODY:
        h.send_error(413, "request body too large")
        return True
    from agents_workspace import Host

    addr = ""
    try:
        addr = str(h.client_address[0])
    except Exception:  # noqa: BLE001
        pass
    status, payload = handle_peer_request(Host.from_env(), method, clean, body, remote_addr=addr)
    h._write_json(payload, status)
    return True


def local_route(path: str) -> bool:
    clean = path.rstrip("/")
    if clean == "/v1/share/join":
        return True
    parts = clean.split("/")
    return len(parts) in (5, 6) and parts[1] == "v1" and parts[2] == "workspaces" \
        and bool(parts[3]) and parts[4] == "people"


def dispatch_local(h: Any, method: str, path: str) -> bool:
    from agents_workspace import Host

    clean = path.rstrip("/")
    host = Host.from_env()
    try:
        if clean == "/v1/share/join" and method == "POST":
            body = h._read_json()
            if not isinstance(body, dict):
                raise PeerError(400, "JSON object body is required")
            h._write_json(join_share(host, str(body.get("code") or "")), 200)
            return True
        parts = clean.split("/")
        if len(parts) == 5 and parts[4] == "people":
            ws_id = urllib.parse.unquote(parts[3])
            if method == "GET":
                h._write_json(people_overview(host, ws_id), 200)
                return True
            if method == "POST":
                body = h._read_json()
                if not isinstance(body, dict):
                    raise PeerError(400, "JSON object body is required")
                h._write_json(create_invite(host, ws_id, str(body.get("user_id") or "")), 200)
                return True
        if len(parts) == 6 and parts[4] == "people" and method == "DELETE":
            end_share(host, urllib.parse.unquote(parts[3]), urllib.parse.unquote(parts[5]))
            h._write_json({"ok": True}, 200)
            return True
        raise PeerError(404, "unknown people route")
    except PeerError as exc:
        h._write_json({"ok": False, "error": str(exc)}, exc.status or 502)
    return True


# --- polling loop -----------------------------------------------------------

def sync_loop(host, *, interval: float = 30.0, stop_event=None) -> None:
    """Joined hubs poll the inviting hub; repeated errors back off to 10 minutes."""
    stop = stop_event or threading.Event()
    while not stop.is_set():
        now = _now()
        try:
            workspaces = list(host.list_workspaces())
        except Exception:  # noqa: BLE001
            workspaces = []
        for ws in workspaces:
            data = _read_peers(ws)
            for uid, row in list(data.get("people", {}).items()):
                if not isinstance(row, dict) or str(row.get("role") or "") != "joiner" \
                        or str(row.get("state") or "") != "active":
                    continue
                if float(row.get("backoff_until") or 0) > now:
                    continue
                try:
                    sync_once(host, str(ws.id), uid)
                except Exception as exc:  # noqa: BLE001 - content-free observability only
                    log.warning("peer sync failed in workspace %s: %s", getattr(ws, "id", ""), type(exc).__name__)
                    fails = int(row.get("fails") or 0) + 1
                    _update_person(ws, uid, fails=fails, error="the last exchange failed",
                                   backoff_until=_now() + min(600, interval * 2 ** min(fails, 5)))
        stop.wait(interval)


def start_sync_loop(host, *, interval: float = 30.0):
    thread = threading.Thread(target=sync_loop, args=(host,), kwargs={"interval": interval},
                              name="klanker-peer-sync", daemon=True)
    thread.start()
    return thread

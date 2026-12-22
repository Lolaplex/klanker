"""Session message domain: project trace message events into msg:* datoms.

The trace log stays the live write source; the store gets one msg entity
per message so the op log can carry chat history between hosts
(klanker#136). A session may run on several hosts over its life (host
switch between prompts), so every identity here is host-safe:

- entity  ``msg:<session>:<key>`` -- ``key`` is a content hash of the
  event (ts, role, text). Never a local ordinal: two hosts projecting
  different parts of one session can no longer collide on
  ``msg:<sid>:000001``; the same event projected twice (e.g. trace files
  copied between hosts) maps to the same entity and is skipped.
- origin  ``proj@<node>:<session>`` with a per-actor ``origin_seq`` that
  continues from the store's high-water mark, so ``ux_tx_origin`` never
  dedupes one host's message against another host's.
- ``msg:host`` records which host projected the message; ``msg:ts`` is
  the ordering key across hosts (hlc derives from the event ts).

Projection is incremental: ``project_traces`` keeps a byte offset per
daily trace file in ``<ws>/msg_cursors.json`` and only parses lines
appended since the last tick -- no full trace rescan.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
from datetime import datetime
from pathlib import Path

from agents_store.ingest import ingest

# klanker#324: the actor/origin grammar and HLC primitives are canonical in
# agents-wire — these names are thin re-exports so every existing
# caller keeps working against the one suite-wide implementation.
from agents_wire.hlc import fresh_ord as _spec_fresh_ord
from agents_wire.hlc import next_seq as _spec_next_seq
from agents_wire.origin import LOCAL_ACTOR_KINDS as _SPEC_LOCAL_ACTOR_KINDS
from agents_wire.origin import local_origin_prefixes as _spec_local_origin_prefixes

MSG_ATTRS = {
    "msg:session": ("text", "one"),
    "msg:role": ("text", "one"),
    "msg:text": ("text", "one"),
    "msg:ts": ("instant", "one"),
    "msg:host": ("text", "one"),
    "msg:event_id": ("text", "one"),
    "msg:memory_context": ("json", "one"),
    "msg:persona": ("text", "one"),
    "msg:user": ("text", "one"),
    # display name of the human actor (room sessions): msg:user stays the
    # portable alias; user_name is what UI and prompts render.
    "msg:user_name": ("text", "one"),
    "msg:frame_id": ("text", "one"),
    "msg:deleted": ("bool", "one"),
    # room binding: a session carrying conversation is a durable room —
    # one record per channel, shared by every participant.
    "session:conversation": ("text", "one"),
    # session binding state (klanker#136) -- slow fields only; the run
    # lock itself lives in hub leases, never in the log.
    "session:host": ("text", "one"),
    "session:memory_context": ("json", "one"),
    "session:branch": ("text", "one"),
    "session:repo": ("text", "one"),
    "session:wip_unpushed": ("bool", "one"),
    # projection-maintained summary: title = earliest live user message,
    # last_active = newest live message ts (maintained by _refresh_session).
    "session:title": ("text", "one"),
    "session:last_active": ("instant", "one"),
    # origin channel (telegram/discord/web/local) — projected sessions
    # keep their platform so peers can badge and group them; local
    # records carry channel on the session file, synced-only rows do not.
    "session:channel": ("text", "one"),
    # session tombstone (agents-relay#45): written via the same ingest
    # path by relay storeproj; without this registration replicated
    # deletion datoms die as unknown_attr refusals on every peer, so a
    # deleted session resurrected on hub/spoke copies (klanker w20b).
    "session:deleted": ("bool", "one"),
    # coverage frames (/undo /retry /compress): a frame entity marks every
    # msg in its summarized_from span deleted and retires covered frames,
    # so undone/superseded turns never resurrect on a synced peer.
    "frame:session": ("text", "one"),
    "frame:kind": ("text", "one"),
    "frame:first_ts": ("instant", "one"),
    "frame:last_ts": ("instant", "one"),
    "frame:ts": ("instant", "one"),
    "frame:host": ("text", "one"),
    "frame:retired": ("bool", "one"),
}

PROJ_ROLES = ("user", "assistant", "system")

# Actor kinds whose ingest-based txs are minted locally (projection,
# file import, session binding). ``local_origin_prefixes(node)`` turns
# them into exact per-host prefixes for ops_since(local_origins=...), so
# a peer's projections relayed through the hub are never echoed back.
# ``state`` is the abi/v1 synced-store chrome lane (kernel/state.py).
# ``relay`` is agents-relay's storeproj lane (session/persona lifecycle):
# those txs are minted locally on the host even though they arrive
# through ingest() — without the kind here a session tombstone written
# on a spoke was filtered out of the origin_only upstream drain and
# never reached the hub or other spokes (klanker#327).
LOCAL_ACTOR_KINDS = _SPEC_LOCAL_ACTOR_KINDS


def actor(kind: str, node: str, rest: str) -> str:
    return f"{kind}@{node}:{rest}"


def local_origin_prefixes(node: str) -> tuple[str, ...]:
    return _spec_local_origin_prefixes(node)


def local_node_id() -> str:
    """Stable host identity for locally minted actors."""
    try:
        from agents_workspace import Host

        return str(Host.from_env().host_id())
    except Exception:  # noqa: BLE001 - no host dir (tests, bare CLI)
        import socket

        return f"host_{socket.gethostname()}"


def next_seq(conn, origin_actor: str) -> int:
    """Next origin_seq for ``origin_actor`` -- continues past anything the
    store already holds, so a lost cursor file can never reuse a seq.
    Canonical implementation: ``agents_wire.hlc.next_seq``."""
    return _spec_next_seq(conn, origin_actor)


def ensure_domain(conn) -> None:
    """Register the full syncable schema (msg + session + migrate domains).

    Delegates to ``store_domains.ensure_domains`` so every host that can
    ingest also knows ``persona:*``/``cfg:*``/``mem:*`` — remote migrate
    datoms would otherwise die as ``unknown_attr`` refusals.
    """
    from .store_domains import ensure_domains

    ensure_domains(conn)


def _cursor_path(ws_dir: str | Path) -> Path:
    return Path(ws_dir) / "msg_cursors.json"


def _load_cursors(ws_dir) -> dict:
    p = _cursor_path(ws_dir)
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _save_cursors(ws_dir, data: dict) -> None:
    p = _cursor_path(ws_dir)
    fd, tmp = tempfile.mkstemp(dir=str(p.parent), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(json.dumps(data, indent=1, sort_keys=True) + "\n")
        os.replace(tmp, p)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _ms(ts: str) -> int:
    try:
        return int(
            datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp() * 1000)
    except (ValueError, OverflowError):
        return 0


def _proj_hlc(ts: str) -> str:
    """Deterministic ord for a projected datom: the event's own clock."""
    ms = _ms(ts)
    return f"{ms:013d}.00000.proj" if ms else "0000000000000.00000.proj"


def _node_part(node: str) -> str:
    try:
        from agents_store.hlc import normalize_node_id

        return normalize_node_id(node)
    except Exception:  # noqa: BLE001 - older agents-store without hlc module
        import re

        return re.sub(r"[^A-Za-z0-9_-]", "_", node or "proj")[:32] or "proj"


def _fresh_ord(conn, node: str) -> str:
    """Ord strictly above every HLC datom already in the store.

    Deletion marks and session:* maintenance are rewrites relative to the
    projected event stream, so they need a live clock (not a ts-derived
    ord) to win v_current's max-ord rule on every host, replay included.
    Canonical implementation: ``agents_wire.hlc.fresh_ord`` — seeded
    over strict-HLC candidates only, so a non-HLC or malformed ord shape
    never inflates the seed (klanker#155).
    """
    return _spec_fresh_ord(conn, node)


def _redact_local_paths(text: str, ws_dir) -> str:
    """Host-local absolute paths mean nothing on a peer -- strip them from
    the synced body before it lands in store.db. Windows compares paths
    case-insensitively, so the redaction must too (klanker#155)."""
    roots = {str(Path.home())}
    for raw in (os.environ.get("AGENTS_HOST_DIR") or "",
                str(ws_dir) if ws_dir else ""):
        if raw:
            roots.add(raw)
    flags = re.IGNORECASE if os.name == "nt" else 0
    for root in sorted((r for r in roots if len(r) > 3), key=len,
                       reverse=True):
        text = re.sub(re.escape(root), "~", text, flags=flags)
        if os.sep != "/":
            text = re.sub(re.escape(root.replace(os.sep, "/")), "~",
                          text, flags=flags)
    return text


def message_key(ts: str, role: str, body: str) -> str:
    h = hashlib.sha256(f"{ts}\x1f{role}\x1f{body}".encode("utf-8"))
    return h.hexdigest()[:20]


def message_entity(session_id: str, ts: str, role: str, body: str) -> str:
    return f"msg:{session_id}:{message_key(ts, role, body)}"


def _frame_key(ev, first_ts: str, last_ts: str, kind: str,
               content: str) -> str:
    raw = "\x1f".join(
        [str(getattr(ev, "ts", "") or ""), kind, first_ts, last_ts, content])
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:20]


def _frame_bounds(meta: dict) -> tuple[str, str]:
    span = meta.get("summarized_from") or {}
    if isinstance(span, dict):
        return (str(span.get("first_ts") or ""),
                str(span.get("last_ts") or ""))
    return "", ""


def _body(ev, traces_dir) -> str:
    """Projection text for one message event, bounded at the spill boundary.

    A spilled trace event stores only its inline prefix in the replicated
    event plus digest metadata.  The msg:* datom must never re-inflate the
    full body — that would make the op log an eager blob replication lane
    (exactly what klanker#278 forbids).  Instead the projection carries the
    same prefix plus one canonical ``<ref .../>`` address; read_content is
    the fetch-on-demand resolution path for the tail.
    """
    del traces_dir  # local spill bodies are deliberately not dereferenced
    meta = getattr(ev, "metadata", None) or {}
    body = meta.get("content")
    if body is None:
        body = meta.get("prompt")
    body = str(body or "")
    sha = str(meta.get("sha256") or "").strip().lower()
    if meta.get("truncated") and len(sha) == 64:
        digest = str(meta.get("digest") or sha[:12]).strip().lower() or sha[:12]
        if f'digest="{digest}"' not in body:
            try:
                chars = int(meta.get("chars") or 0)
            except (TypeError, ValueError):
                chars = 0
            try:
                from agents_traces.prompt import truncation_ref

                ref = truncation_ref(
                    digest,
                    chars,
                    sha256=sha,
                    session=str(getattr(ev, "session", "") or ""),
                    ts=str(getattr(ev, "ts", "") or ""),
                )
            except Exception:  # noqa: BLE001 - minimal wire-compatible fallback
                ref = (
                    f'<ref digest="{digest}" sha256="{sha}" chars="{chars}" '
                    'truncated="1"/>'
                )
            body = f"{body}\n{ref}" if body else ref
    return body


def _session_entities(conn, session_id: str, attr: str) -> list[str]:
    return [r[0] for r in conn.execute(
        "SELECT e FROM v_current WHERE a = ? AND v = ?",
        (attr, session_id))]


def _retired_frames(conn, session_id: str) -> set[str]:
    return {r[0] for r in conn.execute(
        "SELECT r.e FROM v_current r JOIN v_current s ON s.e = r.e"
        " WHERE r.a = 'frame:retired' AND r.v = 'true'"
        " AND s.a = 'frame:session' AND s.v = ?", (session_id,))}


def _covering_frame(conn, session_id: str, ts: str) -> str:
    """Unretired ``frame:*`` entity whose ``first_ts..last_ts`` span
    covers ``ts`` — a msg projected after its covering frame must arrive
    already deleted, or replay order resurrects covered turns
    (klanker#155)."""
    retired = _retired_frames(conn, session_id)
    for fe in _session_entities(conn, session_id, "frame:session"):
        if fe in retired:
            continue
        bounds = {a: v for a, v in conn.execute(
            "SELECT a, v FROM v_current WHERE e = ?"
            " AND a IN ('frame:first_ts','frame:last_ts')", (fe,))}
        first, last = (str(bounds.get("frame:first_ts") or ""),
                       str(bounds.get("frame:last_ts") or ""))
        if first and last and first <= ts <= last:
            return fe
    return ""


def _entity_ord(conn, entities: list[str]) -> dict[str, str]:
    if not entities:
        return {}
    marks = ",".join("?" for _ in entities)
    return {e: o for e, o in conn.execute(
        f"SELECT e, MAX(ord) FROM datom WHERE e IN ({marks}) GROUP BY e",
        entities)}


def _live_msgs(conn, session_id: str) -> list[dict]:
    """msg:* entities of a session minus deleted/superseded ones."""
    rows: dict[str, dict] = {}
    for e, a, v in conn.execute(
            "SELECT e, a, v FROM v_current WHERE e IN ("
            " SELECT e FROM v_current WHERE a = 'msg:session' AND v = ?)",
            (session_id,)):
        rows.setdefault(e, {"e": e})[a.split(":", 1)[1]] = v
    retired = _retired_frames(conn, session_id)
    live = [r for r in rows.values()
            if r.get("deleted") != "true"
            and str(r.get("frame_id") or "") not in retired]
    ords = _entity_ord(conn, [r["e"] for r in live])
    for r in live:
        r["ord"] = ords.get(r["e"], "")
    return sorted(live, key=lambda r: (r.get("ts") or "",
                                       r.get("ord") or "", r["e"]))


def _refresh_session(conn, session_id: str, node: str) -> None:
    """Maintain session:title / session:last_active from live msg:* rows.

    Card-one LWW keeps the newest ord, so a change rewrites both attrs in
    one tx at a fresh ord -- retracts stale values, asserts the wanted
    ones. No-op when the stored view already matches; converges under
    cross-host op replay because every host recomputes the same wanted.
    """
    live = _live_msgs(conn, session_id)
    e = f"session:{session_id}"
    title = next(
        (str(r.get("text") or "")[:160] for r in live
         if r.get("role") == "user" and str(r.get("text") or "").strip()),
        "")
    last_active = live[-1].get("ts") if live else ""
    want = {"session:title": title or None,
            "session:last_active": str(last_active or "") or None}
    cur = {a: v for a, v in conn.execute(
        "SELECT a, v FROM v_current WHERE e = ?"
        " AND a IN ('session:title', 'session:last_active')", (e,))}
    datoms: list[tuple] = []
    for a, wanted in want.items():
        have = cur.get(a)
        if have == wanted or (have is None and wanted is None):
            continue
        if have is not None:
            datoms.append((e, a, have, False))
        if wanted is not None:
            datoms.append((e, a, wanted, True))
    if not datoms:
        return
    origin = actor("proj", node, session_id)
    ingest(conn, origin, next_seq(conn, origin), _fresh_ord(conn, node),
           datoms)


def project_frame(conn, node: str, ev, *, traces_dir=None) -> str:
    """Project one trace ``frame`` event (coverage tombstone + summary).

    The frame entity itself is content-addressed like msg:*; every msg in
    its ``summarized_from`` span is marked ``msg:deleted`` + ``msg:frame_id``
    at the frame's ord, and covered frames are retired. A non-empty
    ``content`` (compaction summary) lands as a live system msg whose
    ``msg:frame_id`` retires it with the frame.
    """
    session_id = str(getattr(ev, "session", "") or "")
    meta = getattr(ev, "metadata", None) or {}
    first_ts, last_ts = _frame_bounds(meta)
    if not session_id or not first_ts or not last_ts:
        return "skipped"
    kind = str(meta.get("kind") or "")
    content = _redact_local_paths(
        _body(ev, traces_dir),
        Path(traces_dir).parent if traces_dir else None)
    ts = str(getattr(ev, "ts", "") or "")
    fe = f"frame:{session_id}:{_frame_key(ev, first_ts, last_ts, kind, content)}"
    if conn.execute(
            "SELECT 1 FROM datom WHERE e = ? AND a = 'frame:session' LIMIT 1",
            (fe,)).fetchone():
        return "skipped"  # same frame already projected
    hlc = _proj_hlc(ts)
    origin = actor("proj", node, session_id)
    seq = next_seq(conn, origin)
    datoms = [
        (fe, "frame:session", session_id, True),
        (fe, "frame:kind", kind, True),
        (fe, "frame:first_ts", first_ts, True),
        (fe, "frame:last_ts", last_ts, True),
        (fe, "frame:ts", ts, True),
        (fe, "frame:host", node, True),
    ]
    covered = _session_entities(conn, session_id, "msg:session")
    for me in covered:
        mts = conn.execute(
            "SELECT v FROM v_current WHERE e = ? AND a = 'msg:ts'",
            (me,)).fetchone()
        if mts and str(first_ts) <= str(mts[0]) <= str(last_ts):
            datoms.append((me, "msg:deleted", "true", True))
            datoms.append((me, "msg:frame_id", fe, True))
    for other in _session_entities(conn, session_id, "frame:session"):
        if other == fe:
            continue
        ots = conn.execute(
            "SELECT v FROM v_current WHERE e = ? AND a = 'frame:ts'",
            (other,)).fetchone()
        if ots and str(first_ts) <= str(ots[0]) <= str(last_ts):
            datoms.append((other, "frame:retired", "true", True))
    if content.strip():
        se = message_entity(session_id, ts, "system", content)
        datoms.extend([
            (se, "msg:session", session_id, True),
            (se, "msg:role", "system", True),
            (se, "msg:text", content, True),
            (se, "msg:ts", ts, True),
            (se, "msg:host", node, True),
            (se, "msg:frame_id", fe, True),
        ])
    res = ingest(conn, origin, seq, hlc, datoms)
    if res.applied:
        _refresh_session(conn, session_id, node)
    return "projected" if res.applied else "skipped"


def _memory_context_value(meta: dict) -> str:
    if not isinstance(meta, dict):
        return ""
    raw = meta.get("memory_context")
    if not isinstance(raw, dict):
        return ""
    try:
        from .actorplane import portable_memory_context

        return json.dumps(
            portable_memory_context(raw), sort_keys=True, separators=(",", ":"))
    except Exception:  # noqa: BLE001 - malformed provenance never enters the log
        return ""


def project_memory_context(conn, node: str, ev) -> str:
    """Project one compact turn memory_context trace event onto its session."""
    session_id = str(getattr(ev, "session", "") or "")
    value = _memory_context_value(getattr(ev, "metadata", None) or {})
    if not session_id or not value:
        return "skipped"
    origin = actor("proj", node, session_id)
    datoms = [(f"session:{session_id}", "session:memory_context", value, True)]
    res = ingest(conn, origin, next_seq(conn, origin), _proj_hlc(str(getattr(ev, "ts", "") or "")), datoms)
    return "projected" if res.applied else "skipped"


def _canonical_actor_uid(meta: dict) -> str:
    """Canonical uid for chat projections; legacy rows use the host owner."""
    actor_meta = meta.get("actor") if isinstance(meta.get("actor"), dict) else {}
    uid = str(actor_meta.get("uid") or meta.get("uid") or "").strip()
    if uid:
        return uid
    try:
        from agents_workspace import Host

        return str(Host.from_env().owner_user_id(create=False) or "").strip()
    except Exception:  # noqa: BLE001 - no owner proof means no uid stamp
        return ""


def _json_wire(value) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def _chat_projection_datoms(
        session_id: str, key: str, uid: str, ws_id: str, role: str,
        body: str, ts: str, meta: dict) -> list[tuple]:
    """Canonical uid-scoped chat rows for the private user-plane store."""
    if not uid or not session_id:
        return []
    workspace_id = str(ws_id or meta.get("workspace") or meta.get("workspace_id") or "")
    cse = f"chat_session:{uid}/{workspace_id}/{session_id}"
    cme = f"chat_msg:{uid}/{workspace_id}/{session_id}/{key}"
    telemetry = meta.get("telemetry") if isinstance(meta.get("telemetry"), dict) else {}
    if not telemetry:
        telemetry = {
            key: meta[key] for key in ("channel", "conversation", "persona")
            if meta.get(key) not in (None, "")
        }
    model = str(meta.get("model") or "")
    return [
        (cse, "chat_session:uid", uid, True),
        (cse, "chat_session:workspace_id", workspace_id, True),
        (cse, "chat_session:session_id", session_id, True),
        (cse, "chat_session:ts", ts, True),
        (cse, "chat_session:model", model, True),
        (cse, "chat_session:telemetry", _json_wire(telemetry), True),
        (cme, "chat_msg:uid", uid, True),
        (cme, "chat_msg:workspace_id", workspace_id, True),
        (cme, "chat_msg:session_id", session_id, True),
        (cme, "chat_msg:role", role, True),
        (cme, "chat_msg:content", body, True),
        (cme, "chat_msg:ts", ts, True),
        (cme, "chat_msg:model", model, True),
        (cme, "chat_msg:telemetry", _json_wire(telemetry), True),
    ]


def project_chat_message(conn, node: str, uid: str, ws_id: str,
                         session_id: str, key: str, role: str,
                         body: str, ts: str, meta: dict | None = None) -> str:
    """Write one canonical private continuum message into a user store.

    Entities are content-addressed exactly like the legacy ``msg:*`` lane, so
    projection is idempotent across replicas and crash retries. Unlike the
    legacy workspace projection these rows never enter the shared workspace
    op log.
    """
    uid = str(uid or "").strip()
    session_id = str(session_id or "").strip()
    body = str(body or "")
    if not uid or not session_id or not body.strip():
        return "skipped"
    meta = dict(meta or {})
    entity = f"chat_msg:{uid}/{ws_id}/{session_id}/{key}"
    if conn.execute(
            "SELECT 1 FROM datom WHERE e = ? AND a = 'chat_msg:content' LIMIT 1",
            (entity,)).fetchone():
        return "skipped"
    datoms = _chat_projection_datoms(
        session_id, key, uid, ws_id, role, body, ts, meta)
    if not datoms:
        return "skipped"
    origin = actor("proj", node, f"chat/{uid}/{ws_id}/{session_id}")
    res = ingest(conn, origin, next_seq(conn, origin), _proj_hlc(ts), datoms)
    if res.refused:
        raise RuntimeError(
            f"chat projection refused for {session_id}: {res.refused} datoms")
    return "projected" if res.applied else "skipped"


def project_chat_event(conn, node: str, ev, *, traces_dir=None,
                       ws_id: str = "", owner_uid: str = "") -> str:
    """Project one trace message into canonical user-plane chat datoms."""
    if getattr(ev, "type", "") != "message":
        return "skipped"
    session_id = str(getattr(ev, "session", "") or "")
    meta = getattr(ev, "metadata", None) or {}
    role = str(meta.get("role") or "").lower()
    if not session_id or role not in PROJ_ROLES:
        return "skipped"
    body = _body(ev, traces_dir)
    if not body.strip():
        return "skipped"
    body = _redact_local_paths(
        body, Path(traces_dir).parent if traces_dir else None)
    ts = str(getattr(ev, "ts", "") or "")
    owner = str(owner_uid or "").strip()
    actor_meta = meta.get("actor") if isinstance(meta.get("actor"), dict) else {}
    actor_uid = str(actor_meta.get("uid") or meta.get("uid") or "").strip()
    if actor_uid and owner and actor_uid != owner:
        return "skipped"
    uid = actor_uid or owner or _canonical_actor_uid(meta)
    return project_chat_message(
        conn, node, uid, ws_id, session_id, message_key(ts, role, body),
        role, body, ts, meta)


def migrate_legacy_chat_rows(user_conn, ws_conn, node: str, uid: str,
                             ws_id: str) -> dict:
    """Copy unstamped legacy ``msg:*`` rows into owner-plane ``chat_msg:*``.

    Legacy workspace history predates uid-aware actors. Its deterministic
    owner is the workspace owner's uid; content-addressed keys make the copy
    idempotent and preserve one row per original message without deleting or
    rewriting the legacy projection.
    """
    uid = str(uid or "").strip()
    ws_id = str(ws_id or "").strip()
    stats = {"projected": 0, "skipped": 0, "messages": 0}
    if not uid or not ws_id:
        return stats
    rows: dict[str, dict[str, str]] = {}
    for entity, attr, value in ws_conn.execute(
            "SELECT e, a, v FROM v_current WHERE e LIKE 'msg:%'"):
        rows.setdefault(str(entity), {})[str(attr)] = str(value)
    for entity in sorted(rows):
        row = rows[entity]
        body = str(row.get("msg:text") or "")
        role = str(row.get("msg:role") or "").lower()
        ts = str(row.get("msg:ts") or "")
        if not body.strip() or role not in PROJ_ROLES:
            continue
        rest = entity[len("msg:"):]
        if ":" not in rest:
            continue
        session_id, key = rest.rsplit(":", 1)
        stats["messages"] += 1
        stats[project_chat_message(
            user_conn, node, uid, ws_id, session_id, key,
            role, body, ts, {})] += 1
    return stats


def migrate_workspace_legacy_chat(host, ws, *, node: str, uid: str = "") -> dict:
    """Open both stores and migrate one workspace's legacy chat rows."""
    from agents_store.db import connect

    from .store_domains import ensure_domains

    uid = str(uid or host.owner_user_id(create=False) or "").strip()
    store_path = Path(getattr(ws, "store_db", Path(ws.dir) / "store.db"))
    if not uid or not store_path.is_file():
        return {"projected": 0, "skipped": 0, "messages": 0}
    user_dir = Path(host.users_dir) / uid
    user_dir.mkdir(parents=True, exist_ok=True)
    ws_conn = connect(store_path)
    user_conn = connect(user_dir / "store.db")
    try:
        ensure_domains(user_conn)
        return migrate_legacy_chat_rows(
            user_conn, ws_conn, node, uid, str(ws.id))
    finally:
        user_conn.close()
        ws_conn.close()


def _user_chat_cursor_path(user_dir: Path, ws_id: str) -> Path:
    digest = hashlib.sha256(str(ws_id).encode("utf-8")).hexdigest()[:24]
    return Path(user_dir) / "chat_cursors" / f"{digest}.json"


def _load_json_dict(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def _save_json_dict(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(json.dumps(data, indent=1, sort_keys=True) + "\n")
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def project_user_chat_traces(host, ws_dir, *, node: str, ws_id: str,
                             traces_dir=None) -> dict:
    """Incrementally mirror local trace turns into the owner's user plane.

    This lane has its own byte cursor, independent of the workspace legacy
    projection. A write failure therefore retries on the next sync tick even
    though the workspace cursor already advanced.
    """
    from agents_store.db import connect
    from agents_traces.models import TraceEvent

    from .store_domains import ensure_domains

    uid = str(host.owner_user_id(create=False) or "").strip()
    if not uid:
        return {"projected": 0, "skipped": 0, "files": 0, "reason": "no-owner-user"}
    user_dir = Path(host.users_dir) / uid
    user_dir.mkdir(parents=True, exist_ok=True)
    ws_dir = Path(ws_dir)
    tdir = Path(traces_dir) if traces_dir else ws_dir / "traces"
    stats = {"projected": 0, "skipped": 0, "files": 0}
    if not tdir.is_dir():
        return stats
    cursor_path = _user_chat_cursor_path(user_dir, str(ws_id))
    cursors = _load_json_dict(cursor_path)
    if str(cursors.get("workspace_id") or "") not in ("", str(ws_id)):
        cursors = {}
    offsets = cursors.get("files")
    if not isinstance(offsets, dict):
        offsets = {}
    conn = connect(user_dir / "store.db")
    try:
        ensure_domains(conn)
        changed = False
        for path in sorted(tdir.glob("*.jsonl")):
            try:
                size = path.stat().st_size
            except OSError:
                continue
            off = int(offsets.get(path.name) or 0)
            if size < off:
                off = 0
            if size == off:
                continue
            with open(path, "rb") as f:
                f.seek(off)
                chunk = f.read(size - off)
            end = chunk.rfind(b"\n")
            if end < 0:
                continue
            stats["files"] += 1
            for raw in chunk[: end + 1].splitlines():
                if b'"message"' not in raw:
                    continue
                ev = TraceEvent.from_json(raw.decode("utf-8", errors="replace"))
                if ev is None or getattr(ev, "transport", None) == "replicated":
                    continue
                stats[project_chat_event(
                    conn, node, ev, traces_dir=tdir,
                    ws_id=str(ws_id or ws_dir.name), owner_uid=uid)] += 1
            offsets[path.name] = off + end + 1
            changed = True
    finally:
        conn.close()
    if changed:
        cursors["workspace_id"] = str(ws_id)
        cursors["files"] = offsets
        _save_json_dict(cursor_path, cursors)
    return stats


def project_event(conn, node: str, ev, *, traces_dir=None, ws_id: str = "") -> str:
    """Project one trace event. Returns "projected" | "skipped"."""
    etype = getattr(ev, "type", "")
    if etype == "frame":
        return project_frame(conn, node, ev, traces_dir=traces_dir)
    if etype == "memory_context":
        return project_memory_context(conn, node, ev)
    if etype != "message":
        return "skipped"
    session_id = str(getattr(ev, "session", "") or "")
    meta = getattr(ev, "metadata", None) or {}
    role = str(meta.get("role") or "").lower()
    if not session_id or role not in PROJ_ROLES:
        return "skipped"  # never guess a role
    body = _body(ev, traces_dir)
    if not body.strip():
        return "skipped"
    body = _redact_local_paths(
        body, Path(traces_dir).parent if traces_dir else None)
    ts = str(getattr(ev, "ts", "") or "")
    event_id = str(getattr(ev, "event_id", "") or meta.get("event_id") or "")
    e = message_entity(session_id, ts, role, body)
    # Session-level attrs ride along on every projected message — and are
    # still written when the msg entity already exists, so a rescan
    # back-fills them on data projected before the attrs existed.
    se = f"session:{session_id}"
    sess_datoms: list[tuple] = []
    conv = str(meta.get("conversation") or "")
    if conv:
        cur = conn.execute(
            "SELECT v FROM v_current WHERE e = ? AND a = 'session:conversation'",
            (se,)).fetchone()
        if not cur or str(cur[0]) != conv:
            sess_datoms.append((se, "session:conversation", conv, True))
    channel = str(meta.get("channel") or meta.get("source") or "")
    if channel:
        cur = conn.execute(
            "SELECT v FROM v_current WHERE e = ? AND a = 'session:channel'",
            (se,)).fetchone()
        if not cur or str(cur[0]) != channel:
            sess_datoms.append((se, "session:channel", channel, True))
    # Same event already present (own earlier projection, or a peer's
    # synced projection of the same trace line): only missing maintenance
    # attrs land. In particular, pre-event-id projections are back-filled so
    # downstream consumers can dedupe by durable trace identity.
    if conn.execute(
            "SELECT 1 FROM datom WHERE e = ? AND a = 'msg:text' LIMIT 1",
            (e,)).fetchone():
        maintenance = list(sess_datoms)
        if event_id:
            cur = conn.execute(
                "SELECT v FROM v_current WHERE e = ? AND a = 'msg:event_id'",
                (e,)).fetchone()
            if not cur or not str(cur[0] or ""):
                maintenance.append((e, "msg:event_id", event_id, True))
        if not maintenance:
            return "skipped"
        origin = actor("proj", node, session_id)
        res = ingest(conn, origin, next_seq(conn, origin), _proj_hlc(ts), maintenance)
        return "projected" if res.applied else "skipped"
    origin = actor("proj", node, session_id)
    datoms = [(e, "msg:session", session_id, True),
              (e, "msg:role", role, True),
              (e, "msg:text", body, True),
              (e, "msg:ts", ts, True),
              (e, "msg:host", node, True)]
    datoms.extend(sess_datoms)
    if event_id:
        datoms.append((e, "msg:event_id", event_id, True))
    persona = str(meta.get("persona") or "")
    if persona:
        datoms.append((e, "msg:persona", persona, True))
    # display alias ("telegram:5712") is the portable handle; raw user id
    # is the fallback when no alias was recorded
    user = str(meta.get("alias") or meta.get("user") or "")
    if user:
        datoms.append((e, "msg:user", user, True))
    actor_meta = meta.get("actor") if isinstance(meta.get("actor"), dict) else {}
    user_name = str(
        actor_meta.get("display_name")
        or actor_meta.get("server_nick")
        or actor_meta.get("username")
        or meta.get("user_name")
        or "")
    if user_name:
        datoms.append((e, "msg:user_name", user_name, True))
    memory_context = _memory_context_value(meta)
    if memory_context:
        datoms.append((e, "msg:memory_context", memory_context, True))
    cover = _covering_frame(conn, session_id, ts)
    if cover:
        # dead on arrival: the frame covering this span already landed
        datoms.append((e, "msg:deleted", "true", True))
        datoms.append((e, "msg:frame_id", cover, True))
    res = ingest(conn, origin, next_seq(conn, origin), _proj_hlc(ts), datoms)
    return "projected" if res.applied else "skipped"


def project_session(conn, ws_dir, session_id: str, events, *,
                    node: str | None = None, traces_dir=None) -> dict:
    """Project the message/frame events of one session (explicit list).

    Safe to re-run: entities are content-addressed, replays skip.
    """
    ensure_domain(conn)
    node = node or local_node_id()
    stats = {"projected": 0, "skipped": 0}
    evs = sorted(
        (e for e in events
         if getattr(e, "type", "") in ("message", "frame", "memory_context")
         and str(getattr(e, "session", session_id) or session_id) == session_id),
        key=lambda e: getattr(e, "ts", "") or "")
    for ev in evs:
        if not getattr(ev, "session", None):
            try:
                ev.session = session_id
            except AttributeError:
                pass
        stats[project_event(conn, node, ev, traces_dir=traces_dir, ws_id=Path(ws_dir).name)] += 1
    _refresh_session(conn, session_id, node)
    return stats


def project_traces(conn, ws_dir, traces_dir=None, *,
                   node: str | None = None, ws_id: str = "") -> dict:
    """Incrementally project every new message line of ``<ws>/traces``.

    Keeps ``{"files": {"<day>.jsonl": byte_offset}}`` in
    ``<ws>/msg_cursors.json``; only complete lines appended since the
    last call are parsed. A file that shrank (rewrite/prune) restarts at
    0 -- content-addressed entities make the replay a no-op.

    With an explicit ``ws_id`` (production wiring), newly projected user
    turns are best-effort routed into the mission layer; failures there
    never affect message projection.
    """
    from agents_traces.models import TraceEvent

    ensure_domain(conn)
    node = node or local_node_id()
    ws_dir = Path(ws_dir)
    tdir = Path(traces_dir) if traces_dir else ws_dir / "traces"
    stats = {"projected": 0, "skipped": 0, "files": 0}
    if not tdir.is_dir():
        return stats
    cursors = _load_cursors(ws_dir)
    offsets = cursors.get("files")
    if not isinstance(offsets, dict):
        offsets = {}
    changed = False
    touched: set[str] = set()
    user_turns: list[tuple[str, str]] = []
    compactions: list[tuple[str, str]] = []
    for path in sorted(tdir.glob("*.jsonl")):
        try:
            size = path.stat().st_size
        except OSError:
            continue
        off = int(offsets.get(path.name) or 0)
        if size < off:
            off = 0
        if size == off:
            continue
        with open(path, "rb") as f:
            f.seek(off)
            chunk = f.read(size - off)
        end = chunk.rfind(b"\n")
        if end < 0:
            continue  # partial line still being written
        stats["files"] += 1
        for raw in chunk[: end + 1].splitlines():
            if (b'"message"' not in raw and b'"frame"' not in raw
                    and b'"memory_context"' not in raw):
                continue  # cheap pre-filter: only projected event kinds
            ev = TraceEvent.from_json(raw.decode("utf-8", errors="replace"))
            if ev is None or getattr(ev, "transport", None) == "replicated":
                continue
            projected = project_event(conn, node, ev, traces_dir=tdir, ws_id=ws_id)
            stats[projected] += 1
            sid = str(getattr(ev, "session", "") or "")
            if sid:
                touched.add(sid)
            if ws_id and projected == "projected" and getattr(ev, "type", "") == "message":
                meta = getattr(ev, "metadata", None) or {}
                if str(meta.get("role") or "").lower() == "user":
                    user_turns.append((sid, str(meta.get("content") or "")))
            if ws_id and projected == "projected" and getattr(ev, "type", "") == "frame":
                meta = getattr(ev, "metadata", None) or {}
                if str(meta.get("kind") or "") == "compaction":
                    compactions.append((sid, str(_body(ev, tdir) or "")))
        offsets[path.name] = off + end + 1
        changed = True
    for sid in touched:
        _refresh_session(conn, sid, node)
    if changed:
        cursors["files"] = offsets
        _save_cursors(ws_dir, cursors)
    if ws_id and user_turns:
        _mission_wire_user_turns(conn, ws_id, user_turns)
    if ws_id and compactions:
        _mission_wire_compactions(conn, ws_id, compactions)
    try:
        from agents_workspace import Host

        project_user_chat_traces(
            Host.from_env(), ws_dir, node=node, ws_id=str(ws_id or ws_dir.name),
            traces_dir=tdir)
    except Exception:  # noqa: BLE001 - private projection retries from its own cursor next tick
        pass
    return stats


def _mission_wire_user_turns(conn, ws_id: str, user_turns: list[tuple[str, str]]) -> None:
    """Best-effort mission grouping for user turns; never raises."""
    try:
        from types import SimpleNamespace

        from . import mission_router

        ws = SimpleNamespace(id=str(ws_id))
        for session_id, text in user_turns:
            if not text.strip():
                continue
            try:
                mission_router.route_event(conn, ws, text=text, session_id=session_id)
            except Exception:  # noqa: BLE001 - one turn never blocks the rest
                pass
    except Exception:  # noqa: BLE001 - mission layer absent means unwired
        pass


def _mission_wire_compactions(conn, ws_id: str, compactions: list[tuple[str, str]]) -> None:
    """Best-effort mission grouping + distillation for compactions."""
    try:
        from types import SimpleNamespace

        from . import mission_distiller, mission_router

        ws = SimpleNamespace(id=str(ws_id))
        for session_id, text in compactions:
            if not text.strip():
                continue
            try:
                routed = mission_router.route_event(
                    conn, ws, text=text, session_id=session_id, compaction=True)
                mission_id = str(routed.get("mission_id") or "")
                if mission_id:
                    mission_distiller.distill_compaction(
                        conn, ws, mission_id=mission_id,
                        session_id=session_id, summary=text)
            except Exception:  # noqa: BLE001 - one compaction never blocks the rest
                pass
    except Exception:  # noqa: BLE001 - mission layer absent means unwired
        pass


def list_sessions(conn) -> list[str]:
    """Session ids that still hold at least one live projected message."""
    ensure_domain(conn)
    sids = [r[0] for r in conn.execute(
        "SELECT DISTINCT v FROM v_current WHERE a = 'msg:session'")]
    return sorted(s for s in sids if _live_msgs(conn, s))


def _json_value(raw) -> dict | None:
    try:
        row = json.loads(str(raw or ""))
    except (TypeError, json.JSONDecodeError):
        return None
    return row if isinstance(row, dict) else None


def query_memory_context(conn, session_id: str) -> dict:
    """Session-level plus per-message memory contexts for one session."""
    ensure_domain(conn)
    se = f"session:{session_id}"
    row = conn.execute(
        "SELECT v FROM v_current WHERE e = ? AND a = 'session:memory_context'",
        (se,)).fetchone()
    messages: dict[str, dict] = {}
    for e, v in conn.execute(
            "SELECT e, v FROM v_current WHERE a = 'msg:memory_context'"
            " AND e IN (SELECT e FROM v_current WHERE a = 'msg:session' AND v = ?)",
            (session_id,)):
        val = _json_value(v)
        if val is not None:
            messages[str(e)] = val
    return {
        "session": _json_value(row[0]) if row else None,
        "messages": messages,
    }


def session_messages(conn, session_id: str) -> list[dict]:
    """Merged cross-host history of one session.

    Live messages only -- ``msg:deleted`` and retired-frame supersession
    (``msg:frame_id`` -> retired frame) drop covered turns -- ordered by
    ``(ts, ord, entity)`` so concurrent-host interleaves are stable.
    """
    ensure_domain(conn)
    return _live_msgs(conn, session_id)


def session_summary(conn, session_id: str) -> dict:
    """session:* + first-live-persona/user view used by session listings."""
    ensure_domain(conn)
    e = f"session:{session_id}"
    out = {"id": session_id}
    for a, v in conn.execute(
            "SELECT a, v FROM v_current WHERE e = ? AND a LIKE 'session:%'",
            (e,)):
        out[a.split(":", 1)[1]] = v
    for r in _live_msgs(conn, session_id):
        if r.get("persona") or r.get("user") or r.get("user_name"):
            out.setdefault("persona", str(r.get("persona") or ""))
            out.setdefault("user", str(r.get("user") or ""))
            out.setdefault("user_name", str(r.get("user_name") or ""))
            break
    if not out.get("title") or not out.get("last_active"):
        live = _live_msgs(conn, session_id)
        if live:
            out.setdefault("last_active", str(live[-1].get("ts") or ""))
            if not out.get("title"):
                out["title"] = next(
                    (str(r.get("text") or "")[:160] for r in live
                     if r.get("role") == "user"
                     and str(r.get("text") or "").strip()), "")
    return out

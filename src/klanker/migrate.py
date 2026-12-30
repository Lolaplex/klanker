"""klanker migrate --to-store: fold file domains into store.db datoms.

One-way, idempotent import (klanker#143 / frontier #19):
- personas/<id>/persona.json  -> persona:<id> entities
- memory/**/*.md, *.yaml, *.yml -> mem:<slug> entities (text redacted)

config.json is deliberately NOT projected: the runtime reads the file,
nothing consumes cfg:* datoms, and projecting them broadcast topology/
preference data to every peer for zero function (agents-board #272). The
attrs stay registered in store_domains.py so historical/in-flight ops
never hit unknown_attr refusals — they are simply never written anymore.

Identity: origin_actor="import@<host>:store", origin_seq=1..N per run,
monotonic across runs and assigned in deterministic (domain, relpath,
line) order — never mtime_ms, which collides under fast edits. A file
whose datoms are already current dedupes on content; a changed file
re-imports under the next seq and card-one LWW picks the newer tx.

Secrets never become datoms: config and persona documents are scrubbed
recursively (secret-named keys at any depth, matched on word tokens;
credential-shaped values; credentials inside other strings redacted);
memory text (markdown and YAML) is redacted line by line and by value
pattern. Only env-indirection names (``"OPENAI_API_KEY"``) may be
recorded. Persona copies also drop host-local filesystem location keys
(``workdir``/``cwd``/path roots); personas are portable roles, not machine
layout.

Only the store copy is scrubbed: the source files on disk keep any raw
tokens -- ``--archive`` moves the originals unchanged into the archive,
it does not redact them. Rotate or delete credentials found there.

Memory notes larger than ``memory_max_bytes`` (default 1 MiB, env
``KLANKER_MIGRATE_MEMORY_MAX_BYTES``) are skipped with a warning.

Sources stay in place by default -- the runtime still reads
personas/config/memory from files. ``archive=True`` (CLI ``--archive``)
moves them to <ws>/archive/pre-store/ after their tx commits.
"""
from __future__ import annotations

import json
import logging
import math
import os
import re
import shutil
import tempfile
import time
from pathlib import Path
from typing import TYPE_CHECKING

from .linkguard import (
    is_link_or_reparse,
    scan_blocked,
    unlink_link_or_reparse,
)
from agents_store.db import connect
from agents_store.hlc import MAX_DRIFT_MS
from agents_store.ingest import ingest

from .msgsync import (
    _load_cursors, _node_part, _save_cursors, actor, local_node_id, next_seq,
)
from .store_domains import MIGRATE_ATTRS, ensure_domains

if TYPE_CHECKING:
    from agents_workspace import Host

log = logging.getLogger(__name__)

# Key names whose values must never enter the log -- only an env
# indirection may be recorded. Keys are split into word tokens
# (snake/kebab/dot/camelCase), so ``author``/``tokenizer``/``max_tokens``
# stay while ``api_key``/``accessToken``/``GITHUB_TOKEN`` are secret.
SECRET_TOKENS = frozenset({
    "token", "secret", "password", "passwd", "passphrase", "pwd",
    "credential", "credentials", "apikey", "privatekey", "bearer",
    "cookie", "cookies", "authorization", "sessionid", "dsn",
    "secrets", "passwords", "vault",
})
# A trailing ``key``/``pass`` is secret (``openai_key``, ``db_pass``)
# unless the key names a non-secret kind of key.
_NON_SECRET_KEY_PREFIX = frozenset({
    "sort", "primary", "foreign", "partition", "cache", "lookup", "group",
    "hot", "short", "shortcut", "idempotency", "dedupe", "public", "pub",
    "hash", "index", "map", "row", "column", "registry", "storage", "model",
})
SECRET_KEY_EXACT = frozenset({"key", "pass", "auth"})
# An env-variable *name* (e.g. OPENAI_API_KEY) may stand in for a secret.
# Require an underscore so an all-caps literal password is not mistaken
# for an indirection and recorded.
_ENV_NAME = re.compile(r"^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$")
# A whole value that starts like a credential is dropped (any key).
_SECRET_VALUE = re.compile(
    r"^(?:sk-|sk_|rk_|pk_live_|ghp_|gho_|ghs_|ghu_|ghr_|github_pat_|glpat-|"
    r"xox[abposr]-|AKIA[0-9A-Z]{12}|ASIA[0-9A-Z]{12}|AIza|"
    r"eyJ[\w-]{8,}\.eyJ|Bearer\s|-----BEGIN [A-Z ]*PRIVATE KEY-----)")
# Credentials embedded anywhere in free text (memory notes, descriptions,
# YAML) are redacted in place.
REDACTED = "[REDACTED]"
_INLINE_SECRETS = [
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?"
               r"(?:-----END [A-Z ]*PRIVATE KEY-----|\Z)", re.S),
    re.compile(r"(?<![\w-])sk-(?:[A-Za-z0-9]+-)*[A-Za-z0-9_-]{16,}"),
    re.compile(r"(?<!\w)(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}"),
    re.compile(r"(?<!\w)gh[pousr]_[A-Za-z0-9]{20,}"),
    re.compile(r"(?<!\w)github_pat_[A-Za-z0-9_]{20,}"),
    re.compile(r"(?<![\w-])glpat-[A-Za-z0-9_-]{20,}"),
    re.compile(r"(?<![\w-])xox[abposr]-[A-Za-z0-9-]{10,}"),
    re.compile(r"(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Z0-9])"),
    re.compile(r"(?<![\w-])AIza[0-9A-Za-z_-]{35}"),
    re.compile(r"(?<![\w-])eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]+"),
    re.compile(r"(?i)(?<=\bbearer\s)[A-Za-z0-9._~+/=-]{12,}"),
    # Telegram bot token: <digits>:AA<35 chars>
    re.compile(r"(?<!\w)\d{6,}:AA[A-Za-z0-9_-]{20,}\b"),
    # Slack + Discord incoming-webhook URLs (the tail is the credential)
    re.compile(r"https://hooks\.slack\.com/services"
               r"(?:/[A-Za-z0-9_-]+){1,4}"),
    re.compile(r"https://discord(?:app)?\.com/api/webhooks"
               r"(?:/[A-Za-z0-9_-]+){1,3}"),
]
# 32-char lowercase hex under a secret-named assignment
# (``secret_key = 'd3ad…'``, ``client_secret: 0123…``).
_HEX32_SECRET = re.compile(
    r"(?i)(?<![\w.])([A-Za-z0-9_.-]{0,40}secret[A-Za-z0-9_.-]{0,40}"
    r"[ \t]*[:=][ \t]*[\"']?)[0-9a-fA-F]{32}(?![0-9a-fA-F]*[\w-])")
# scheme://user:password@host -> keep user, redact the password
# bounded quantifiers + left boundary keep this linear on huge tokens
_URL_PASSWORD = re.compile(
    r"(?<![a-z0-9+.-])(?P<pre>[a-z][a-z0-9+.-]{0,31}://[^\s/:@]{1,256}:)"
    r"(?P<pw>[^\s/@]{1,256})@", re.I)
# ``key: value`` / ``key = value`` / ``export KEY=value`` assignments in
# text (markdown, YAML, env snippets) whose key is secret-named.
_ASSIGN = re.compile(
    r"^(?P<lead>[ \t]*(?:[-*][ \t]+)?(?:export[ \t]+)?[\"']?)"
    r"(?P<key>[A-Za-z_][\w.-]*)"
    r"(?P<sep>[\"']?[ \t]*[:=][ \t]*)"
    r"(?P<val>\S.*?)[ \t]*$", re.M)
# Candidate high-entropy tokens (API keys without a known prefix).
_TOKEN_CAND = re.compile(r"(?<![\w+=-])[A-Za-z0-9+_=-]{32,}(?![\w+=-])")


def _key_tokens(key: str) -> list[str]:
    k = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", str(key))
    return [t for t in re.split(r"[^A-Za-z0-9]+", k.lower()) if t]


def _is_secret_key(key: str) -> bool:
    toks = _key_tokens(key)
    if not toks:
        return False
    if len(toks) == 1 and toks[0] in SECRET_KEY_EXACT:
        return True
    if any(t in SECRET_TOKENS for t in toks):
        return True
    for a, b in zip(toks, toks[1:]):
        if (a, b) in (("api", "key"), ("private", "key"), ("access", "key"),
                      ("secret", "key"), ("client", "secret"),
                      ("session", "id"), ("auth", "header")):
            return True
    if len(toks) >= 2 and toks[-1] in ("key", "pass") \
            and toks[-2] not in _NON_SECRET_KEY_PREFIX:
        return True
    return False


def _entropy(s: str) -> float:
    n = len(s)
    return -sum((c / n) * math.log2(c / n)
                for c in (s.count(ch) for ch in set(s)))


def _high_entropy(tok: str) -> bool:
    """Random-looking credential: mixed case + digits, high entropy.
    Hex digests and plain words/paths do not qualify."""
    core = tok.strip("=")
    if len(core) < 32:
        return False
    if not (re.search(r"[a-z]", core) and re.search(r"[A-Z]", core)
            and re.search(r"[0-9]", core)):
        return False
    return _entropy(core) >= 4.2


def _is_secret_value(v) -> bool:
    return isinstance(v, str) and bool(_SECRET_VALUE.match(v.strip()))


def _placeholder(val: str) -> bool:
    v = val.strip().strip("\"'")
    return (v in ("", "~", "null", "None", "|", ">", "|-", ">-", REDACTED)
            or v.startswith(("${", "$", "<", "{{"))
            or (len(v) <= 64 and bool(_ENV_NAME.match(v))))


def redact_text(text: str) -> tuple[str, int]:
    """Redact credentials inside free text. Returns (text, count).

    - secret-named assignments (``password: x``, ``API_KEY=x``,
      ``- token: "x"``); prose values with spaces are kept unless quoted,
      env-name/placeholder values are kept
    - YAML block scalars under a secret key (``private_key: |``)
    - known credential shapes anywhere (sk-, ghp_, xox*, AKIA, JWT,
      Bearer, private key blocks, url passwords) and high-entropy tokens
    """
    count = 0
    lines = text.split("\n")
    out_lines = []
    block_indent = None
    for line in lines:
        if block_indent is not None:
            ind = len(line) - len(line.lstrip(" \t"))
            if line.strip() == "" or ind > block_indent:
                if line.strip():
                    out_lines.append(line[:ind] + REDACTED)
                    count += 1
                else:
                    out_lines.append(line)
                continue
            block_indent = None
        m = _ASSIGN.match(line)
        if m and _is_secret_key(m.group("key")):
            val = m.group("val")
            raw = val.strip()
            # strip an inline ` # comment` tail before the whitespace
            # check so `api_key: abc123 # prod` still redacts; quoted
            # values keep their inner # verbatim. A QUOTED value may
            # also carry a trailing comment — `api_key: "sec" # note`
            # must reduce to the quoted core or the whitespace test
            # waves it through (klanker#155).
            if raw[:1] in "\"'":
                q = raw[0]
                end = raw.find(q, 1)
                if end >= 1:
                    tail = raw[end + 1:].lstrip(" \t")
                    if not tail or tail.startswith("#"):
                        raw = raw[:end + 1]
            else:
                raw = re.sub(r"[ \t]+#.*$", "", raw).rstrip()
            if raw in ("|", ">", "|-", ">-", "|+", ">+"):
                block_indent = len(line) - len(line.lstrip(" \t"))
            elif not _placeholder(raw):
                quoted = raw[:1] in "\"'" and raw[-1:] == raw[:1] \
                    and len(raw) >= 2
                if quoted or not re.search(r"\s", raw):
                    q = raw[0] if quoted else ""
                    line = (m.group("lead") + m.group("key") + m.group("sep")
                            + q + REDACTED + q)
                    count += 1
        out_lines.append(line)
    text = "\n".join(out_lines)
    for rx in _INLINE_SECRETS:
        text, n = rx.subn(REDACTED, text)
        count += n
    text, n = _HEX32_SECRET.subn(lambda m: m.group(1) + REDACTED, text)
    count += n

    def _url(m):
        nonlocal count
        if m.group("pw") == REDACTED or _placeholder(m.group("pw")):
            return m.group(0)
        count += 1
        return m.group("pre") + REDACTED + "@"

    text = _URL_PASSWORD.sub(_url, text)

    def _ent(m):
        nonlocal count
        if _high_entropy(m.group(0)):
            count += 1
            return REDACTED
        return m.group(0)

    text = _TOKEN_CAND.sub(_ent, text)
    return text, count


def scrub_secrets(obj, path: str = ""):
    """Return (clean, env_refs, dropped) for a JSON value.

    clean     -- copy with every secret removed (secret-named keys dropped
                 from dicts, credential-shaped items dropped from lists,
                 credentials inside other strings redacted in place)
    env_refs  -- [(dotted.path, ENV_NAME)] for secret-named keys whose
                 value is an env-variable name (safe to record)
    dropped   -- number of secret values removed or redacted
    """
    refs: list[tuple[str, str]] = []
    dropped = 0
    if isinstance(obj, dict):
        clean = {}
        for k, v in obj.items():
            sub = f"{path}.{k}" if path else str(k)
            if _is_secret_key(k):
                if isinstance(v, (dict, list)):
                    # a secret-named container gives up every string leaf —
                    # `{"secrets": {"db": "plain"}}` must not leak "plain"
                    # through a harmless-looking nested key
                    c, d = _redact_leaves(v)
                    dropped += d
                    if c is not _DROP:
                        clean[k] = c
                    continue
                if isinstance(v, str) and len(v) <= 64 and _ENV_NAME.match(v):
                    refs.append((sub, v))
                elif v not in (None, "", False):
                    dropped += 1
                continue
            c, r, d = scrub_secrets(v, sub)
            refs.extend(r)
            dropped += d
            if c is not _DROP:
                clean[k] = c
        return clean, refs, dropped
    if isinstance(obj, list):
        clean_list = []
        for i, v in enumerate(obj):
            c, r, d = scrub_secrets(v, f"{path}[{i}]")
            refs.extend(r)
            dropped += d
            if c is not _DROP:
                clean_list.append(c)
        return clean_list, refs, dropped
    if _is_secret_value(obj):
        return _DROP, refs, 1
    if isinstance(obj, str):
        red, n = redact_text(obj)
        if n:
            if red.strip() == REDACTED:
                return _DROP, refs, 1
            return red, refs, n
    return obj, refs, 0


def _redact_leaves(v):
    """(clean, dropped): every string leaf of a container -> REDACTED.

    Structure is kept so the store copy still documents shape; non-string
    leaves (numbers, bools, null) are kept — they carry no credential.
    """
    if isinstance(v, dict):
        out, n = {}, 0
        for k, x in v.items():
            c, d = _redact_leaves(x)
            n += d
            if c is not _DROP:
                out[k] = c
        return out, n
    if isinstance(v, list):
        out, n = [], 0
        for x in v:
            c, d = _redact_leaves(x)
            n += d
            if c is not _DROP:
                out.append(c)
        return out, n
    if isinstance(v, str):
        return REDACTED, 1
    return v, 0


_DROP = object()


def ensure_migrate_domain(conn) -> None:
    ensure_domains(conn)


# Not ws:user-split: ws:<id> is already the board-pin entity namespace.
# The epoch is migration metadata, not a workspace pin for a literal
# "user-split" workspace, so it gets its own non-colliding entity id.
MIGRATION_EPOCH_ENTITY = "migration:user-split"
MIGRATION_EPOCH_ATTR = "meta:epoch"
MIGRATION_EPOCH_VALUE = "1"


def user_split_epoch_present(conn) -> bool:
    """True when the durable user-split epoch marker exists in this store."""
    try:
        row = conn.execute(
            "SELECT 1 FROM v_current WHERE e = ? AND a = ? LIMIT 1",
            (MIGRATION_EPOCH_ENTITY, MIGRATION_EPOCH_ATTR)).fetchone()
    except Exception:  # noqa: BLE001 - unreadable projection means no readable epoch
        return False
    return row is not None


def write_user_split_epoch(conn, node: str = "") -> tuple[str, bool]:
    """Write the durable user-split epoch marker once.

    The marker value is deliberately plain ``"1"``: presence alone is the
    resurrection guard. The datom still carries a normal HLC ord so it
    replicates and orders like every other op-log write. Re-runs never
    move or rewrite the first epoch.
    """
    ensure_domains(conn)
    if user_split_epoch_present(conn):
        return MIGRATION_EPOCH_VALUE, False
    from agents_store.hlc import Hlc, HLC_GLOB

    node = node or local_node_id()
    clock = Hlc(_node_part(node))
    for sql in (
        "SELECT MAX(ord) FROM datom WHERE ord GLOB ?",
        "SELECT MAX(hlc) FROM tx WHERE hlc GLOB ?",
    ):
        row = conn.execute(sql, (HLC_GLOB,)).fetchone()
        if row and row[0]:
            clock.observe(row[0])
    ord_key = clock.tick()
    origin = actor("import", node, "user-split")
    seq = next_seq(conn, origin)
    res = ingest(
        conn, origin, seq, ord_key,
        [(MIGRATION_EPOCH_ENTITY, MIGRATION_EPOCH_ATTR,
          MIGRATION_EPOCH_VALUE, True)],
        note="user-split-epoch")
    if not user_split_epoch_present(conn):
        raise RuntimeError("user-split epoch ingest refused or not visible")
    return MIGRATION_EPOCH_VALUE, bool(res.applied)


class _ImportTx:
    """One file/config-key's datoms — one deterministic tx unit."""
    __slots__ = ("domain", "relpath", "line", "datoms", "applied", "note")

    def __init__(self, domain: str, relpath: str, line: str, datoms):
        self.domain = domain
        self.relpath = relpath
        self.line = line
        self.datoms = datoms
        self.applied = False
        self.note = None


def current_rows(conn, prefix: str):
    """Live ``(e, a, v)`` rows of every entity whose id starts with ``prefix``.

    Same rows as ``v_current WHERE e LIKE 'prefix%'``, but the view can only
    answer that by reading the whole op log: every revision ever written. This
    walks the entity table and looks up the newest revision through the index,
    so the cost follows the live data and not the history.
    """
    span = (prefix, prefix + chr(0x10FFFF))
    newest = ("SELECT d.e, d.a, d.v FROM entity x CROSS JOIN attr t CROSS JOIN datom d"
              " WHERE x.id >= ? AND x.id < ? AND d.e = x.id AND d.a = t.name"
              " AND d.added = 1 AND t.cardinality = '%s' AND d.ord = ("
              "SELECT MAX(y.ord) FROM datom y WHERE y.e = x.id AND y.a = t.name%s)")
    return conn.execute(
        newest % ("one", "") + " UNION ALL " + newest % ("many", " AND y.v = d.v"),
        span + span).fetchall()


def _all_current(conn, datoms) -> bool:
    """Every asserted (e, a, v) already current -> a re-run is a no-op."""
    for e, a, v, added in datoms:
        if not added:
            return False
        row = conn.execute(
            "SELECT 1 FROM datom WHERE e = :e AND a = :a AND v = :v AND added = 1"
            " AND ord = CASE (SELECT cardinality FROM attr WHERE name = :a)"
            " WHEN 'many' THEN (SELECT MAX(ord) FROM datom WHERE e = :e AND a = :a AND v = :v)"
            " ELSE (SELECT MAX(ord) FROM datom WHERE e = :e AND a = :a) END LIMIT 1",
            {"e": e, "a": a, "v": v}).fetchone()
        if row is None:
            return False
    return True


def _file_unchanged_since_import(conn, origin: str, datoms) -> bool:
    """True when this host already imported exactly this memory text.

    Two hosts can hold different files of the same name. If each one put its
    unchanged file back whenever the other's was current, both would write
    forever. Only an edit of the file is a new write; until then the newest
    write wins. A note that is gone from the store is imported again.
    """
    text = next(((e, v) for e, a, v, added in datoms
                 if a == "mem:text" and added), None)
    if text is None:
        return False
    entity, value = text
    if not any(e == entity and a == "mem:text"
               for e, a, _v in current_rows(conn, entity)):
        return False
    row = conn.execute(
        "SELECT d.tx FROM datom d JOIN tx t ON t.id = d.tx"
        " WHERE d.e = ? AND d.a = 'mem:text' AND t.origin_actor = ?"
        " ORDER BY d.tx DESC LIMIT 1", (entity, origin)).fetchone()
    return row is not None and conn.execute(
        "SELECT 1 FROM datom WHERE tx = ? AND e = ? AND a = 'mem:text'"
        " AND added = 1 AND v = ?", (row[0], entity, value)).fetchone() is not None


class _Importer:
    """Deterministic import sequencer.

    One actor ``import@<node>:store``; ``origin_seq`` continues past the
    store's high-water mark and is assigned in sorted (domain, relpath,
    line) order on ``flush`` — never mtime_ms, so two files edited in the
    same millisecond can never collide on ``ux_tx_origin``. Dedupe is
    content equality on ``v_current``: unchanged files produce no tx,
    changed files re-import under the next seq (LWW keeps the newer tx).

    ``ord`` comes from a node-qualified :class:`Hlc` seeded on the
    store's highest HLC ord (``HLC_GLOB``) — the old synthetic
    ``"…00000.import"`` ords collided across hosts and never carried a
    node suffix a peer could attribute (klanker#155).
    """

    def __init__(self, conn, node: str = ""):
        self.conn = conn
        self.node = node or local_node_id()
        self.origin = actor("import", self.node, "store")
        self.seq = next_seq(conn, self.origin)
        self.units: list[_ImportTx] = []
        self._clock = None

    def _ord(self) -> str:
        if self._clock is None:
            from agents_store.hlc import Hlc, HLC_GLOB
            from .msgsync import _node_part
            self._clock = Hlc(_node_part(self.node))
            row = self.conn.execute(
                "SELECT MAX(ord) FROM datom WHERE ord GLOB ?",
                (HLC_GLOB,)).fetchone()
            if row and row[0]:
                self._clock.observe(row[0])
        return self._clock.tick()

    def submit(self, domain: str, relpath: str, line, datoms) -> _ImportTx:
        u = _ImportTx(domain, relpath, str(line), datoms)
        self.units.append(u)
        return u

    def flush(self) -> None:
        for u in sorted(
                self.units, key=lambda u: (u.domain, u.relpath, u.line)):
            if _all_current(self.conn, u.datoms) or (
                    u.domain == "memory" and u.note is None
                    and _file_unchanged_since_import(
                        self.conn, self.origin, u.datoms)):
                u.applied = False
                continue
            res = ingest(
                self.conn, self.origin, self.seq,
                self._ord(), u.datoms, note=u.note)
            self.seq += 1
            u.applied = bool(res.applied)


def _archive(ws_dir: Path, src: Path) -> Path:
    """Move ``src`` under ``archive/pre-store/`` — never overwrites:
    collisions get ``.bak.<n>`` suffixes."""
    rel = src.relative_to(ws_dir)
    dst = ws_dir / "archive" / "pre-store" / rel
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists():
        n = 1
        while dst.with_name(dst.name + f".bak.{n}").exists():
            n += 1
        dst = dst.with_name(dst.name + f".bak.{n}")
    shutil.move(str(src), str(dst))
    return dst


def _settle(stats: dict, pending: list, archive: bool, ws_dir: Path) -> dict:
    """After ``_Importer.flush``: count applied/dupes and archive sources."""
    for u, src in pending:
        if u.applied:
            stats["imported"] += 1
        else:
            stats["dupes"] += 1
        if archive and src.is_file():
            _archive(ws_dir, src)
            stats["archived"] += 1
    return stats


def _migrate_personas(conn, ws_dir: Path, imp: _Importer):
    """Collect persona units. Returns (stats, pending)."""
    root = ws_dir / "personas"
    stats = {"imported": 0, "dupes": 0, "skipped_secret": 0, "archived": 0}
    pending = []
    if not root.is_dir():
        return stats, pending
    for manifest in sorted(root.glob("*/persona.json")):
        if scan_blocked(manifest, root):
            continue
        pid = manifest.parent.name
        try:
            doc = json.loads(manifest.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(doc, dict):
            continue
        attrs, redacted = _persona_sync_values(pid, doc)
        stats["skipped_secret"] += redacted
        e = f"persona:{pid}"
        ordered = ("persona:id", "persona:json", *PERSONA_SYNC_FIELDS)
        datoms = [(e, a, attrs[a], True) for a in ordered if a in attrs]
        u = imp.submit("personas",
                       manifest.relative_to(ws_dir).as_posix(), pid, datoms)
        pending.append((u, manifest))
    return stats, pending


def migrate_personas(conn, ws_dir: Path, archive: bool,
                     node: str = "") -> dict:
    imp = _Importer(conn, node)
    stats, pending = _migrate_personas(conn, ws_dir, imp)
    imp.flush()
    return _settle(stats, pending, archive, ws_dir)


# Live persona projection (W15-03). Unlike the one-shot migration
# importer, each persona gets its own origin actor and uses the manifest
# mtime in milliseconds as its origin_seq: replaying the same file state is
# idempotent, while a newer edit naturally wins card-one LWW.
PERSONA_SYNC_FIELDS = {
    "persona:name": ("name", "label"),
    "persona:role": ("role",),
    # Current manifests call this system_append; prompt is accepted for
    # hand-written manifests using the sync vocabulary directly.
    "persona:prompt": ("system_append", "prompt"),
    "persona:model": ("model",),
    "persona:provider": ("provider",),
}
PERSONA_LIVE_ATTRS = frozenset(
    ("persona:id", "persona:json", *PERSONA_SYNC_FIELDS))
PERSONA_DELETED_ATTR = "persona:deleted"


def _projection_text(v) -> str:
    if isinstance(v, (dict, list)):
        return json.dumps(v, sort_keys=True)
    if isinstance(v, bool):
        return "true" if v else "false"
    return str(v)


_PERSONA_HOST_LOCAL_TOKEN_KEYS = frozenset({
    ("cwd",), ("workdir",), ("worktree",),
    ("work", "dir"), ("work", "dir", "path"),
    ("working", "dir"), ("working", "directory"),
    ("workdir", "path"), ("root", "dir"), ("host", "dir"),
    ("local", "dir"), ("local", "path"), ("base", "dir"),
    ("base", "path"), ("home", "dir"),
})


def _persona_host_local_key(key) -> bool:
    return tuple(_key_tokens(str(key))) in _PERSONA_HOST_LOCAL_TOKEN_KEYS


def _drop_persona_host_local(obj):
    """Remove host-local filesystem location keys from a persona copy.

    Personas are portable roles/prompts, not machine layout. Unknown extra
    manifest metadata may ride inside ``persona:json``; execution paths may
    not (W15-03 non-goal)."""
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if _persona_host_local_key(k):
                continue
            out[k] = _drop_persona_host_local(v)
        return out
    if isinstance(obj, list):
        return [_drop_persona_host_local(v) for v in obj]
    return obj


def _persona_sync_values(pid: str, doc: dict):
    """(attrs, secret-count) projected from one raw persona manifest."""
    clean, refs, dropped = scrub_secrets(doc)
    if not isinstance(clean, dict):
        clean = {}
    clean = _drop_persona_host_local(clean)
    attrs = {
        "persona:id": pid,
        "persona:json": json.dumps(clean, sort_keys=True),
    }
    for attr, keys in PERSONA_SYNC_FIELDS.items():
        for key in keys:
            value = clean.get(key)
            if value not in (None, ""):
                attrs[attr] = _projection_text(value)
                break
    return attrs, dropped + len(refs)


def _persona_current(conn, pid: str) -> dict:
    return {a: v for a, v in conn.execute(
        "SELECT a, v FROM v_current WHERE e = ? AND a LIKE 'persona:%'",
        (f"persona:{pid}",))}


def _persona_live_datoms(conn, pid: str, desired: dict):
    """Live-state datoms, including removal of an older tombstone."""
    current = _persona_current(conn, pid)
    if all(current.get(a) == desired.get(a) for a in PERSONA_LIVE_ATTRS) \
            and current.get(PERSONA_DELETED_ATTR) is None:
        return []
    e = f"persona:{pid}"
    datoms = []
    for attr in sorted(PERSONA_LIVE_ATTRS):
        wanted = desired.get(attr)
        have = current.get(attr)
        if wanted is not None and wanted != have:
            datoms.append((e, attr, wanted, True))
        elif wanted is None and have is not None:
            datoms.append((e, attr, have, False))
    tombstone = current.get(PERSONA_DELETED_ATTR)
    if tombstone is not None:
        datoms.append((e, PERSONA_DELETED_ATTR, tombstone, False))
    return datoms


def _persona_tombstone_datoms(conn, pid: str):
    current = _persona_current(conn, pid)
    if current.get(PERSONA_DELETED_ATTR) == "true":
        return []
    return [(f"persona:{pid}", PERSONA_DELETED_ATTR, "true", True)]


def _persona_hlc(ms: int, node: str) -> str:
    return f"{max(0, int(ms)):013d}.00000.{_node_part(node)}"


def _ingest_persona_projection(conn, pid: str, ms: int, node: str,
                               datoms) -> int:
    if not datoms:
        return 0
    res = ingest(conn, actor("proj", node, f"persona:{pid}"), int(ms),
                 _persona_hlc(ms, node), datoms)
    if res.refused:
        raise RuntimeError(
            f"persona projection refused for {pid}: {res.refused} datoms")
    return int(res.applied)


def _persona_cursor_state(value) -> tuple[int, int, bool]:
    """(file mtime ms, projection seq ms, deleted) from a cursor row."""
    if isinstance(value, dict):
        try:
            mtime = int(value.get("mtime") or 0)
            seq = int(value.get("seq") or mtime)
            return mtime, seq, bool(value.get("deleted"))
        except (TypeError, ValueError):
            return 0, 0, False
    try:
        mtime = int(value or 0)
        return mtime, mtime, False
    except (TypeError, ValueError):
        return 0, 0, False


def _local_persona_projection_ids(conn, node: str) -> set[str]:
    """Persona ids this node has previously projected through proj actors."""
    prefix = actor("proj", node, "persona:")
    ids = set()
    for (origin,) in conn.execute(
            "SELECT DISTINCT origin_actor FROM tx"
            " WHERE origin_actor >= ? AND origin_actor < ?",
            (prefix, prefix + chr(0x10FFFF))):
        if isinstance(origin, str) and origin.startswith(prefix):
            ids.add(origin[len(prefix):])
    return ids


def _persona_projection_highwater(conn, pid: str, node: str) -> int:
    """Highest origin_seq already used by this node's actor for ``pid``."""
    return max(0, next_seq(
        conn, actor("proj", node, f"persona:{pid}")) - 1)


def project_personas(conn, ws_dir: Path, node: str = "") -> dict:
    """Incrementally project ``personas/*/persona.json`` into store.db.

    Files are the local write surface; the store projection is the sync
    surface. Secret-shaped keys/values are scrubbed before either flattened
    attrs or the full ``persona:json`` copy is written. Deleting a local
    manifest tombstones only personas this node previously projected —
    cursor state is local, so one host cannot erase another host's persona.
    """
    ensure_domains(conn)
    node = node or local_node_id()
    ws_dir = Path(ws_dir)
    root = ws_dir / "personas"
    stats = {"projected": 0, "deleted": 0, "dupes": 0, "skipped": 0,
             "files": 0, "redacted": 0}
    cursors = _load_cursors(ws_dir)
    old_states = cursors.get("personas")
    states = dict(old_states) if isinstance(old_states, dict) else {}
    changed = False
    seen: set[str] = set()

    if root.is_dir():
        for manifest in sorted(root.glob("*/persona.json")):
            if scan_blocked(manifest, root):
                continue
            pid = manifest.parent.name
            try:
                ms = int(manifest.stat().st_mtime * 1000)
            except OSError:
                stats["skipped"] += 1
                continue
            seen.add(pid)
            stats["files"] += 1
            if ms > int(time.time() * 1000) + MAX_DRIFT_MS:
                # agents-store refuses far-future HLCs because they would
                # pin LWW forever. Leave the cursor untouched so the file
                # becomes projectable when clock drift no longer applies.
                log.warning("persona %s mtime is beyond sync clock drift", pid)
                stats["skipped"] += 1
                continue
            old_ms, old_seq, old_deleted = _persona_cursor_state(
                states.get(pid))
            if not old_deleted and old_ms == ms:
                stats["skipped"] += 1
                continue
            # origin_seq is the file mtime in the normal monotonic case.
            # Delete-then-restore within one clock tick, a preserved mtime,
            # or cursor loss must still mint a new origin row, so the
            # sequence is clamped forward only when the raw mtime would
            # collide with local cursor/store high-water.
            highwater = max(
                old_seq, _persona_projection_highwater(conn, pid, node))
            proj_ms = max(ms, highwater + 1) if highwater else ms
            try:
                doc = json.loads(manifest.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                stats["skipped"] += 1
                continue
            if not isinstance(doc, dict):
                stats["skipped"] += 1
                continue
            # Mark only a parseable persona as locally projected. A malformed
            # file must not become a deletion cursor that can tombstone a
            # peer's same-id persona later.
            states[pid] = {"mtime": ms, "seq": proj_ms, "deleted": False}
            changed = True
            desired, redacted = _persona_sync_values(pid, doc)
            stats["redacted"] += redacted
            datoms = _persona_live_datoms(conn, pid, desired)
            if not datoms:
                stats["dupes"] += 1
                continue
            applied = _ingest_persona_projection(
                conn, pid, proj_ms, node, datoms)
            if applied:
                stats["projected"] += 1
            else:
                stats["dupes"] += 1

    known = set(states) | _local_persona_projection_ids(conn, node)
    now_ms = int(time.time() * 1000)
    for pid in sorted(known - seen):
        old_ms, old_seq, old_deleted = _persona_cursor_state(
            states.get(pid))
        if old_deleted:
            continue
        # The delete event is newer than the file state it replaces. This
        # also keeps origin_seq distinct when both happen in one ms.
        highwater = max(
            old_seq, _persona_projection_highwater(conn, pid, node))
        ms = max(now_ms, highwater + 1)
        datoms = _persona_tombstone_datoms(conn, pid)
        states[pid] = {"mtime": old_ms, "seq": ms, "deleted": True}
        changed = True
        if not datoms:
            stats["dupes"] += 1
            continue
        applied = _ingest_persona_projection(conn, pid, ms, node, datoms)
        if applied:
            stats["deleted"] += 1
        else:
            stats["dupes"] += 1

    if changed:
        cursors["personas"] = states
        _save_cursors(ws_dir, cursors)
    return stats


MEMORY_SUFFIXES = (".md", ".yaml", ".yml")
MEMORY_MAX_BYTES = 1024 * 1024
MEMORY_MAX_ENV = "KLANKER_MIGRATE_MEMORY_MAX_BYTES"


def _memory_max_bytes(override: int | None = None) -> int:
    """Effective limit: override, else env, else 1 MiB. 0 = no limit;
    negative or non-integer values are an error, never "no limit"."""
    if override is not None:
        if isinstance(override, bool) or not isinstance(override, int) \
                or override < 0:
            raise ValueError(
                f"memory_max_bytes must be an integer >= 0: {override!r}")
        return override
    raw = os.environ.get(MEMORY_MAX_ENV, "").strip()
    if not raw:
        return MEMORY_MAX_BYTES
    try:
        val = int(raw)
    except ValueError:
        val = -1
    if val < 0:
        raise ValueError(
            f"{MEMORY_MAX_ENV} must be an integer >= 0: {raw!r}")
    return val


# Generated projection lives under memory/projection/ — one-way store.db
# -> files. It must never feed back through the importer (or through the
# bidirectional agents_store folder.sync adapter, which is deprecated for
# agents-memory trees exactly for this reason).
GENERATED_MARKER = "<!-- generated from store.db -->"
PROJECTION_DIR = "projection"


def _memory_files(root: Path):
    """memory/**/*.{md,yaml,yml}; symlinks, dot-dirs and the generated
    ``memory/projection/`` tree are skipped — projection files are outputs
    of the store, never import sources."""
    for p in sorted(root.rglob("*")):
        rel = p.relative_to(root)
        if rel.parts and rel.parts[0] in (PROJECTION_DIR, ".versions"):
            continue
        if any(part.startswith(".") for part in rel.parts):
            continue
        if scan_blocked(p, root) or not p.is_file():
            continue
        if p.suffix.lower() in MEMORY_SUFFIXES:
            yield p, rel


def _memory_unit(src: Path, rel: Path, stats: dict, node: str = ""):
    """(slug, datoms, redactions) for one memory file, or None."""
    try:
        text = src.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None
    if GENERATED_MARKER in text[:400]:
        return None  # generated projection, not a source
    # top-level notes keep their historic slug (stem); nested files
    # and YAML use the relative path so names never collide
    if len(rel.parts) == 1 and src.suffix.lower() == ".md":
        slug = src.stem
    elif src.suffix.lower() == ".md":
        slug = rel.with_suffix("").as_posix()
    else:
        slug = rel.as_posix()
    text, n = redact_text(text)
    stats["redacted"] += n
    title = ""
    if src.suffix.lower() == ".md":
        for line in text.splitlines():
            if line.strip().startswith("#"):
                title = line.strip().lstrip("#").strip()
                break
    e = f"mem:{slug}"
    datoms = [(e, "mem:file", rel.as_posix(), True),
              (e, "mem:text", text, True)]
    if node:
        # ownership marker: only the importing host may later retract
        # this entity when the file vanishes (klanker#155)
        datoms.append((e, "mem:host", node, True))
    if title:
        datoms.append((e, "mem:title", title, True))
    return slug, datoms


def _retract_missing_memory(conn, imp: _Importer, seen: set[str],
                            stats: dict) -> None:
    """Files deleted from this host's ``memory/`` retract their ``mem:*``
    datoms so the projection removes the note on every peer.

    Scoped to ``mem:host == <this node>`` — a mem entity another host
    imported must survive here even though the file never existed on
    this disk (memory syncs through the store, not the filesystem).
    Legacy entities without ``mem:host`` are never retracted.
    """
    cur: dict[str, dict] = {}
    for e, a, v in current_rows(conn, "mem:"):
        cur.setdefault(e, {})[a] = v
    for e in sorted(cur):
        d = cur[e]
        if str(d.get("mem:host") or "") != imp.node:
            continue
        rel = note_path(d.get("mem:file"))
        if rel and rel not in seen:
            datoms = [(e, a, v, False) for a, v in d.items()]
            imp.submit("memory", f"memory/{rel}", f"retract:{e}", datoms)
            stats["retracted"] += 1


# Notes of a workspace in a folder that once held personal memory are stored
# below this name. Under the old name every device removes them at its start,
# for all devices, as personal notes that came back.
WORKSPACE_NOTES = "workspace-notes/"


def note_path(stored: str) -> str:
    """Path in ``memory/`` of a stored ``mem:file``."""
    return str(stored or "").strip().removeprefix(WORKSPACE_NOTES)


def _migrate_memory(conn, ws_dir: Path, imp: _Importer,
                    max_bytes: int | None, warnings: list | None,
                    follow: bool = False, own_note=None):
    """Collect memory units. Returns (stats, pending).

    ``follow`` keeps the files themselves in line with the store
    (:mod:`klanker.memfollow`) before the changed ones are imported.
    """
    root = ws_dir / "memory"
    stats = {"imported": 0, "dupes": 0, "archived": 0, "redacted": 0,
             "skipped_large": 0, "retracted": 0, "epoch_skipped": 0}
    pending = []
    limit = _memory_max_bytes(max_bytes)
    epoch_present = user_split_epoch_present(conn)
    if epoch_present:
        # Lazy import: usermigrate calls back into this module for the
        # projection re-render, so a top-level import would be circular.
        from .usermigrate import _matches_split_path
    else:
        _matches_split_path = None
    seen: set[str] = set()
    current: dict[str, str] = {}
    settled: set[str] = set()
    if follow and root.is_dir():
        from .memfollow import follow_store, note_for

        def importable(src, rel):
            if limit > 0 and src.stat().st_size > limit:
                return None
            unit = _memory_unit(src, rel, {"redacted": 0})
            return unit and (unit[1][0][0], unit[1][1][2])

        current = {e: v for e, a, v in current_rows(conn, "mem:") if a == "mem:text"}
        settled = follow_store(
            conn, ws_dir, list(_memory_files(root)), importable, current,
            imp.origin)
    if root.is_dir():
        for src, rel in list(_memory_files(root)):
            seen.add(rel.as_posix())
            stored = rel
            try:
                size = src.stat().st_size
            except OSError:
                continue
            if (epoch_present
                    and _matches_split_path(rel.as_posix())):
                # Presence of the replicated user-split epoch makes every
                # split-shaped path inert in this workspace forever. This
                # is deliberately NOT mtime-based: copied legacy files can
                # carry either old or new timestamps, and post-split files
                # with these names stay on disk as inert workspace-local
                # artifacts instead of re-entering the synced mem domain.
                # User-plane stores carry no workspace epoch, so their
                # legitimate USER.md projection is unaffected.
                # A note the caller knows as the workspace's own goes on.
                if own_note is None or not own_note(rel.as_posix()):
                    stats["epoch_skipped"] += 1
                    continue
                stored = Path(WORKSPACE_NOTES) / rel
            if limit > 0 and size > limit:
                stats["skipped_large"] += 1
                msg = (f"memory/{rel.as_posix()}: {size} bytes > {limit},"
                       " skipped (not imported, not archived)")
                log.warning("migrate: %s", msg)
                if warnings is not None:
                    warnings.append(msg)
                continue
            unit = _memory_unit(src, stored, stats, node=imp.node)
            if unit is None:
                continue
            slug, datoms = unit
            entity = datoms[0][0]
            if entity in settled:
                stats["dupes"] += 1
                continue
            u = imp.submit("memory", f"memory/{rel.as_posix()}", slug,
                           datoms)
            if follow:
                u.note = note_for(current.get(entity))
            pending.append((u, src))
    _retract_missing_memory(conn, imp, seen, stats)
    return stats, pending


def migrate_memory(conn, ws_dir: Path, archive: bool,
                   node: str = "", max_bytes: int | None = None,
                   warnings: list | None = None) -> dict:
    imp = _Importer(conn, node)
    stats, pending = _migrate_memory(conn, ws_dir, imp, max_bytes, warnings)
    imp.flush()
    return _settle(stats, pending, archive, ws_dir)


def project_memory(conn, ws_dir: Path, node: str = "", *,
                   follow: bool = False, own_note=None) -> dict:
    """Fold live ``<ws>/memory`` writes into ``mem:*`` datoms.

    Incremental bridge leg (files -> store): unchanged files dedupe on
    content, new/edited files transact under the next import seq.
    The generated ``memory/projection/`` tree and marker files are never
    projected back. With ``follow`` (the user's own memory) a file whose
    newer version came from another device is updated in place. ``own_note``
    says of a path that looks personal whether it belongs to the workspace.
    """
    ensure_domains(conn)
    imp = _Importer(conn, node)
    stats, _pending = _migrate_memory(
        conn, Path(ws_dir), imp, None, None, follow, own_note)
    imp.flush()
    out = {"projected": 0, "dupes": 0}
    for u in imp.units:
        out["projected" if u.applied else "dupes"] += 1
    stats.update(out)
    return stats


def render_memory_projection(conn, ws_dir: Path) -> dict:
    """store.db -> generated legacy markdown under ``memory/projection/``.

    Read-only w.r.t. store truth: writes only files, never datoms. Each
    file carries ``GENERATED_MARKER`` so importers and folder.sync never
    feed it back. Stale projections whose entity vanished are removed.
    """
    ws_dir = Path(ws_dir)
    out_dir = ws_dir / "memory" / PROJECTION_DIR
    if is_link_or_reparse(out_dir):
        # A junctioned projection root makes resolve()-containment agree on
        # both sides — memory bodies would land in arbitrary host dirs.
        # Generated state may never be a link: remove the object itself.
        log.warning("replacing linked generated memory projection root: %s",
                    out_dir)
        unlink_link_or_reparse(out_dir)
    rows: dict[str, dict] = {}
    for e, a, v in current_rows(conn, "mem:"):
        rows.setdefault(e, {})[a] = v
    stats = {"written": 0, "unchanged": 0, "removed": 0}
    keep: set[Path] = set()
    for e in sorted(rows):
        d = rows[e]
        rel = note_path(d.get("mem:file"))
        if not rel:
            rel = e[len("mem:"):] + ".md"
        dst = (out_dir / rel).resolve()
        if not dst.is_relative_to(out_dir.resolve()):
            continue  # mem:file must never escape the projection dir
        body = (f"{GENERATED_MARKER}\n\n"
                f"{d.get('mem:text') or ''}\n")
        keep.add(dst)
        try:
            if dst.read_text(encoding="utf-8") == body:
                stats["unchanged"] += 1
                continue
        except OSError:
            pass
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_text(body, encoding="utf-8")
        stats["written"] += 1
    if out_dir.is_dir() and not is_link_or_reparse(out_dir):
        # os.walk with dir pruning: rglob would descend into directory
        # junctions and p.unlink() would then delete files in the junction
        # TARGET — an arbitrary host file deletion primitive (QA wave F1
        # class). Link objects inside generated state are removed as
        # objects, never followed.
        for dirpath, dirnames, filenames in os.walk(out_dir):
            base = Path(dirpath)
            kept_dirs = []
            for d in dirnames:
                linked = base / d
                if is_link_or_reparse(linked):
                    log.warning("removing linked dir in memory projection: %s",
                                linked)
                    try:
                        unlink_link_or_reparse(linked)
                    except OSError:
                        pass
                    continue
                kept_dirs.append(d)
            dirnames[:] = kept_dirs
            for fname in filenames:
                p = base / fname
                if is_link_or_reparse(p):
                    try:
                        unlink_link_or_reparse(p)
                    except OSError:
                        pass
                    continue
                if p.is_file() and p.resolve() not in keep:
                    p.unlink()
                    stats["removed"] += 1
    return stats


LEGACY_PROVIDER_RENAMES = {"openrouter.local": "openrouter"}


def _write_json_atomic(path: Path, data) -> None:
    """Replace ``path`` with valid JSON through a same-directory temp file."""
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{path.name}.", dir=str(path.parent), text=True)
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
        try:
            shutil.copymode(path, tmp)
        except OSError:
            pass
        os.replace(tmp, path)
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def _rewrite_json_file(path: Path, mutate) -> bool:
    """Run ``mutate`` over one JSON file and atomically write real changes."""
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError:
        return False
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return False
    try:
        changed = bool(mutate(data))
    except Exception as exc:  # noqa: BLE001 - one bad file must not stop others
        log.warning("provider migration: skipped %s: %s", path, exc)
        return False
    if not changed:
        return False
    try:
        _write_json_atomic(path, data)
    except OSError as exc:
        log.warning("provider migration: failed to write %s: %s", path, exc)
        return False
    return True


def _rename_provider_value(value, renames: dict[str, str]) -> str:
    return renames.get(value, value) if isinstance(value, str) else value


def _migrate_workspace_config_refs(path: Path, renames: dict[str, str]) -> bool:
    def mutate(doc) -> bool:
        if not isinstance(doc, dict):
            return False
        changed = False
        provider = doc.get("provider")
        renamed = _rename_provider_value(provider, renames)
        if renamed != provider:
            doc["provider"] = renamed
            changed = True
        model = doc.get("model")
        if isinstance(model, dict):
            provider = model.get("provider")
            renamed = _rename_provider_value(provider, renames)
            if renamed != provider:
                model["provider"] = renamed
                changed = True
        return changed

    return _rewrite_json_file(path, mutate)


def _migrate_persona_refs(path: Path, renames: dict[str, str]) -> bool:
    def mutate(doc) -> bool:
        if not isinstance(doc, dict):
            return False
        provider = doc.get("provider")
        renamed = _rename_provider_value(provider, renames)
        if renamed == provider:
            return False
        doc["provider"] = renamed
        return True

    return _rewrite_json_file(path, mutate)


def _migrate_session_refs(path: Path, renames: dict[str, str]) -> bool:
    def rename_row(row) -> bool:
        if not isinstance(row, dict):
            return False
        provider = row.get("provider")
        renamed = _rename_provider_value(provider, renames)
        if renamed == provider:
            return False
        row["provider"] = renamed
        return True

    def mutate(doc) -> bool:
        if not isinstance(doc, dict):
            return False
        changed = False
        if doc.get("version") == 2:
            sessions = doc.get("sessions") if isinstance(doc.get("sessions"), dict) else {}
            for entry in sessions.values():
                if not isinstance(entry, dict):
                    continue
                changed = rename_row(entry.get("pick")) or changed
                users = entry.get("users") if isinstance(entry.get("users"), dict) else {}
                for row in users.values():
                    changed = rename_row(row) or changed
            users = doc.get("users") if isinstance(doc.get("users"), dict) else {}
            for row in users.values():
                changed = rename_row(row) or changed
            return changed
        # v1 compatibility: the file was directly keyed by session id.
        for row in doc.values():
            changed = rename_row(row) or changed
        return changed

    return _rewrite_json_file(path, mutate)


def _migrate_favorite_refs(path: Path, renames: dict[str, str]) -> bool:
    def mutate(doc) -> bool:
        rows = doc.get("favorites") if isinstance(doc, dict) else doc
        if not isinstance(rows, list):
            return False
        changed = False
        seen: set[tuple[str, str]] = set()
        out = []
        for row in rows:
            if isinstance(row, dict):
                provider = row.get("provider")
                renamed = _rename_provider_value(provider, renames)
                if renamed != provider:
                    row["provider"] = renamed
                    changed = True
                provider = row.get("provider")
                model = row.get("model")
                if isinstance(provider, str) and isinstance(model, str):
                    key = (provider, model)
                    if key in seen:
                        changed = True
                        continue
                    seen.add(key)
            out.append(row)
        if len(out) != len(rows):
            rows[:] = out
        return changed

    return _rewrite_json_file(path, mutate)


def migrate_legacy_provider_refs(host: Host | None = None) -> dict[str, int]:
    """Rename legacy provider ids in file-backed picks, atomically and once.

    A custom manifest at ``<host>/providers/<old-id>.json`` is explicit user
    configuration and disables that rename for the whole migration run.
    Missing or malformed JSON files are ignored without affecting other files.
    Counts are rewritten files per domain.
    """
    if host is None:
        from agents_workspace import Host as HostCls

        host = HostCls.from_env()
    renames = {
        old: new for old, new in LEGACY_PROVIDER_RENAMES.items()
        if not (host.providers / f"{old}.json").is_file()
    }
    summary = {"workspaces": 0, "personas": 0, "sessions": 0,
               "favorites": 0, "total": 0}
    if not renames:
        return summary

    for path in sorted(host.workspaces_dir.glob("*/config.json")):
        if _migrate_workspace_config_refs(path, renames):
            summary["workspaces"] += 1
    for path in sorted(host.workspaces_dir.glob("*/personas/*/persona.json")):
        if _migrate_persona_refs(path, renames):
            summary["personas"] += 1
    if _migrate_session_refs(host.clients / "sessions.json", renames):
        summary["sessions"] += 1
    if _migrate_favorite_refs(host.clients / "favorites.json", renames):
        summary["favorites"] += 1
    summary["total"] = (summary["workspaces"] + summary["personas"]
                        + summary["sessions"] + summary["favorites"])
    return summary


def migrate_to_store(ws_dir: str | Path, *, archive: bool = False,
                     node: str = "",
                     memory_max_bytes: int | None = None) -> dict:
    """Import file domains into store.db. Sources are kept unless
    ``archive=True`` -- the runtime still reads the files."""
    ws_dir = Path(ws_dir)
    memory_max_bytes = _memory_max_bytes(memory_max_bytes)  # fail early
    node = node or local_node_id()
    conn = connect(ws_dir / "store.db")
    try:
        ensure_migrate_domain(conn)
        imp = _Importer(conn, node)
        warnings: list[str] = []
        pstats, ppending = _migrate_personas(conn, ws_dir, imp)
        mstats, mpending = _migrate_memory(
            conn, ws_dir, imp, memory_max_bytes, warnings)
        imp.flush()
        out: dict = {}
        out["personas"] = _settle(pstats, ppending, archive, ws_dir)
        out["memory"] = _settle(mstats, mpending, archive, ws_dir)
        # store -> files leg right after import: retracted mem:* entities
        # drop their generated projection file (klanker#155)
        out["projection"] = render_memory_projection(conn, ws_dir)
        out["warnings"] = warnings
        return out
    finally:
        conn.close()

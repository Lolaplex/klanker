"""Shared store.db schema registry: every attr a remote op may carry.

``ingest`` refuses unknown attrs, so hub AND spokes must register the
full domain set before any sync or import runs — otherwise migrated
``persona:*``/``cfg:*``/``mem:*`` datoms die as ``unknown_attr``
refusals on the receiving host. ``ensure_domains`` is the one call that
guarantees that; ``msgsync.ensure_domain`` and
``migrate.ensure_migrate_domain`` both delegate here.
"""
from __future__ import annotations

from .msgsync import MSG_ATTRS

# migrate --to-store domain: file domains folded into datoms (klanker#143,
# frontier #19). Entities ``persona:<id>``, ``cfg:<key>``, ``mem:<slug>``.
MIGRATE_ATTRS = {
    "persona:id": ("text", "one"),
    "persona:name": ("text", "one"),
    "persona:json": ("text", "one"),
    # Chosen look and uploaded picture. The relay manifest does not
    # carry these. The record lives on the host store; a mirror in the
    # workspace store lets a peer receive the same text value.
    "persona:face": ("text", "one"),
    # First-launch progress for one user. Canonical state lives in the
    # user-plane store; the attr remains registered here so legacy host and
    # workspace mirrors can be read/adopted without ingest refusals.
    "user:id": ("text", "one"),
    "user:onboarding": ("text", "one"),
    # live persona projection (W15-03): canonical non-secret fields
    # synced between hosts; persona:archived is the restorable lifecycle
    # state, persona:deleted is the hard-delete tombstone.
    "persona:role": ("text", "one"),
    "persona:prompt": ("text", "one"),
    "persona:model": ("text", "one"),
    "persona:provider": ("text", "one"),
    "persona:archived": ("bool", "one"),
    "persona:deleted": ("bool", "one"),
    "cfg:key": ("text", "one"),
    "cfg:value": ("text", "one"),
    "cfg:key_env": ("text", "one"),
    "mem:file": ("text", "one"),
    "mem:title": ("text", "one"),
    "mem:text": ("text", "one"),
    # host that imported this entity from its on-disk memory/ tree; the
    # deleted-file retraction only touches entities it owns (klanker#155)
    "mem:host": ("text", "one"),
    # user-split resurrection guard: presence of this attr on the
    # ``migration:user-split`` entity means split-shaped memory paths are inert in
    # this workspace store forever. The value is a plain marker ("1"), not
    # a timestamp; the datom's own ord supplies ordering.
    "meta:epoch": ("text", "one"),
}

# Unified notification projection (klanker#203/#221). Entity shape is
# ``notif:<id>``; values are text-encoded because the op log is transport
# canonical. ``notif:ts`` is the UTC epoch float as a string.
NOTIF_ATTRS = {
    "notif:id": ("text", "one"),
    "notif:type": ("text", "one"),
    "notif:severity": ("text", "one"),
    "notif:title": ("text", "one"),
    "notif:body": ("text", "one"),
    "notif:url": ("text", "one"),
    "notif:workspace": ("text", "one"),
    # ``user`` rides the owner user-plane store; ``workspace`` rides the
    # workspace op log. Legacy rows without this attr mean ``workspace``.
    "notif:scope": ("text", "one"),
    "notif:persona": ("text", "one"),
    "notif:session": ("text", "one"),
    "notif:source": ("text", "one"),
    "notif:ref_id": ("text", "one"),
    "notif:dedupe_key": ("text", "one"),
    "notif:ts": ("text", "one"),
    "notif:created_at": ("text", "one"),
    "notif:read": ("bool", "one"),
    "notif:read_at": ("text", "one"),
    "notif:dismissed": ("bool", "one"),
    "notif:dismissed_at": ("text", "one"),
    "notif:resolved_at": ("text", "one"),
    "notif:origin_host": ("text", "one"),
}

# Portable notification preferences (klanker#242). Exactly one canonical
# entity, ``notif_pref:user_prefs``, carries the user-level category matrix
# and quiet hours. Host-local channel master switches, targets, bot tokens,
# webhook URLs, VAPID keys, and vault material are outside this schema.
NOTIF_PREF_ATTRS = {
    "notif_pref:key": ("text", "one"),
    "notif_pref:categories_json": ("text", "one"),
    "notif_pref:quiet_hours_json": ("text", "one"),
    "notif_pref:updated_at": ("text", "one"),
    "notif_pref:origin_host": ("text", "one"),
}

# Workshop map projection (klanker-workshop §2.2): one node = one
# ``map:<id>`` entity. Placement is a synced datom set so every share peer
# renders the same map; unplace is a restorable ``map:archived`` tombstone,
# never a physical delete. ``map:x``/``map:y`` are ``json``-typed so both
# integer grid slots and fractional canvas positions validate on the wire.
MAP_ATTRS = {
    "map:id": ("text", "one"),
    "map:kind": ("text", "one"),
    "map:ref": ("ref", "one"),
    "map:x": ("json", "one"),
    "map:y": ("json", "one"),
    "map:dock": ("text", "one"),
    "map:archived": ("bool", "one"),
}

# Board overlay pin (klanker-workshop §6): ``board:project`` asserted on
# the ``ws:<id>`` entity pins a lolaplex-board project id to the workspace
# as a synced attr — the pin travels with the datom log, the bearer never
# does (mediation mints in-process tickets instead).
BOARD_ATTRS = {
    "board:project": ("text", "one"),
}

# Inbox/handoff projection (board #275). A task is mutable and multi-field,
# so the whole task travels as ONE JSON blob per transaction — never as
# per-field inbox:status/inbox:owner/... attrs, which v_current would
# interleave across concurrent writes. Writer provenance stays in the op's
# origin actor; the only other attr is the lifecycle tombstone.
INBOX_ATTRS = {
    "inbox:task": ("json", "one"),
    "inbox:deleted": ("bool", "one"),
}

# Generalized file-collection projection (board #277). One entity is one
# domain-relative file: ``ufile:<domain>/<posix-path>``. Every live write
# carries the complete content+meta facet set in one transaction so v_current
# cannot interleave two versions of the same file; ``ufile:deleted`` is the
# tombstone facet and is asserted false on every live write. ``ufile:host``
# is the host whose source-file projection owns the current version.
UFILE_ATTRS = {
    "ufile:domain": ("text", "one"),
    "ufile:path": ("text", "one"),
    "ufile:host": ("text", "one"),
    "ufile:content": ("text", "one"),
    "ufile:encoding": ("text", "one"),
    "ufile:sha256": ("text", "one"),
    "ufile:size": ("int", "one"),
    "ufile:mtime_ms": ("int", "one"),
    "ufile:deleted": ("bool", "one"),
}

# abi/v1 ``state.*`` synced-store projection (maintainer chrome-state
# ruling): one ``state:<scope>/<key>`` entity per (scope, key) where the
# scope is ``"workspace"`` or a plugin id. ``state:value``/``state:rev``
# carry the JSON-encoded value and the optimistic-concurrency revision;
# ``state:deleted`` is the restorable tombstone reserved for a future
# state.del verb — reads treat it as absent.  Per-device keys are never
# datoms at all: the ``dev:`` key prefix is bound to the ``local-ui``
# class, so device state stays in the never-synced ``<ws>/.local/`` pile.
STATE_ATTRS = {
    "state:scope": ("text", "one"),
    "state:key": ("text", "one"),
    "state:value": ("json", "one"),
    "state:rev": ("int", "one"),
    "state:deleted": ("bool", "one"),
}

# Artifact-index projection (klanker#278).  One artifact = one mutable
# metadata blob; payload bytes never enter the datom log and are fetched
# on demand through the content-addressed blob lane.  Keeping the whole
# row in one json attr follows the inbox:task concurrency rule exactly:
# v_current must never interleave half of one host's metadata update with
# half of another host's update.
ARTIFACT_ATTRS = {
    "artifact:id": ("text", "one"),
    "artifact:row": ("json", "one"),
    # klanker#293 tombstone lane: artifact:host names the owning/producing
    # node so exactly one host may retract a vanished index row, and
    # artifact:deleted is the durable tombstone flag — same deleted-flag
    # pattern as the ufile lane (ufile:host / ufile:deleted).
    "artifact:host": ("text", "one"),
    "artifact:deleted": ("bool", "one"),
}

SCHED_RUN_ATTRS = {
    # klanker#317 hub-fires-display-everywhere: the execution owner writes
    # one result entity per firing; every synced peer renders routine run
    # history from its own replica.
    "sched_run:name": ("text", "one"),
    "sched_run:status": ("text", "one"),
    "sched_run:reply_summary": ("text", "one"),
    "sched_run:fired_at": ("instant", "one"),
    "sched_run:fired_by": ("text", "one"),
    "sched_run:one_shot": ("bool", "one"),
    "sched_run:minute": ("text", "one"),
}


# Signed inter-persona/inter-klanker lane (card #347). Envelopes are
# immutable signed JSON facts; flat attrs are query facets only.
A2A_ATTRS = {
    "a2a_msg:envelope": ("json", "one"),
    "a2a_msg:conversation_id": ("text", "one"),
    "a2a_msg:root_task_id": ("text", "one"),
    "a2a_msg:to_persona": ("text", "one"),
    "a2a_msg:from_persona": ("text", "one"),
    "a2a_msg:kind": ("text", "one"),
    "a2a_claim:envelope": ("json", "one"),
    "a2a_claim:state": ("text", "one"),
    "a2a_claim:result_msg_id": ("text", "one"),
    "a2a_claim:error": ("text", "one"),
}

SIGNER_REV_ATTRS = {
    # klanker#332 (DID-D4): owner-authored signer revocation. One entity per
    # revoked did:key; ops signed by that key with hlc > after_ord refuse
    # fleet-wide, pre-cutoff history stays valid (no history rewrite).
    "signer_rev:did": ("text", "one"),
    "signer_rev:after_ord": ("text", "one"),
    "signer_rev:revoked_by": ("text", "one"),
    "signer_rev:reason": ("text", "one"),
}

FLEET_KEY_ATTRS = {
    # klanker#339: Hub-published fleet pubkey directory so spokes can pin
    # trusted signers and verify privileged-op authority locally without
    # direct access to the hub's devices.json.
    "fleet_key:did": ("text", "one"),
    "fleet_key:device_id": ("text", "one"),
    "fleet_key:role": ("text", "one"),
    "fleet_key:host_id": ("text", "one"),
    "fleet_key:active": ("bool", "one"),
}

USER_KEY_ATTRS = {
    # klanker#340: User-plane signer pin (uid -> did:key). Replicates across
    # the owner's fleet so every host pins the user's signing DID.
    "user_key:uid": ("text", "one"),
    "user_key:did": ("text", "one"),
}

ALL_ATTRS = {**MSG_ATTRS, **MIGRATE_ATTRS, **NOTIF_ATTRS, **NOTIF_PREF_ATTRS, **MAP_ATTRS, **BOARD_ATTRS, **STATE_ATTRS, **INBOX_ATTRS, **UFILE_ATTRS, **ARTIFACT_ATTRS, **SCHED_RUN_ATTRS, **A2A_ATTRS, **SIGNER_REV_ATTRS, **FLEET_KEY_ATTRS, **USER_KEY_ATTRS}


def ensure_domains(conn) -> None:
    """Idempotently register every syncable domain attr on ``conn``."""
    for name, (vt, card) in ALL_ATTRS.items():
        conn.execute(
            "INSERT OR IGNORE INTO attr (name, value_type, cardinality, doc)"
            " VALUES (?, ?, ?, ?)",
            (name, vt, card, "klanker sync domain"))

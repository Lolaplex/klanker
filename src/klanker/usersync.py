"""User-plane op-log replication over relay ``user:op``/``user:ack`` frames.

Architecture mirrors ``wssync.py`` with one deliberate narrowing: the user
plane carries one human's private store, never a shared workspace.  Hub-side
ACL is re-read for every frame and every fan-out recipient: the user must be
``synced``, the device id must be present in ``user.json`` ``sync_hosts``,
and the paired-device registry role must be exactly ``host``.  Unknown users,
``local`` users, malformed policy state, guests, and unpaired devices all
fail closed.

The relay user-frame API is feature-detected.  Older agents-relay builds do
not know the frame kinds; in that case this module attaches nothing and the
user plane simply remains local.
"""
from __future__ import annotations

import concurrent.futures
import inspect
import json
import logging
import os
import threading
import time
from pathlib import Path

from agents_store.db import connect
from agents_store.ingest import ResyncRequired, floor_tx, ingest, ops_since
from agents_store.store import Store
from agents_sync.opdist import BoundedSeen, PeerBook, deliver, receive

from .msgsync import local_origin_prefixes
from .wssync import TICK_SEC, WAKE_DEBOUNCE_SEC, _batch_scrubs, _cold_snapshot_threshold, _device_role, _emit_local_event, _fleet_scrub_keys, _hub_device_connected, count_pending_ops, drain_coalesced

log = logging.getLogger(__name__)

STALL_SEC = max(5.0, float(os.environ.get("KLANKER_SYNC_STALL_SEC", "45") or 45))


def _client_stream_connected(client) -> bool | None:
    if client is None or bool(getattr(client, "revoked", False)):
        return False
    if hasattr(client, "stream_connected"):
        return bool(getattr(client, "stream_connected", False))
    connected = getattr(client, "connected", None)
    if callable(connected):
        return bool(connected())
    if isinstance(connected, bool):
        return connected
    return None


def _batch_touches(envelopes: list, prefixes: tuple[str, ...]) -> bool:
    for env in envelopes or []:
        if not isinstance(env, dict):
            continue
        for datom in env.get("datoms") or []:
            if not isinstance(datom, dict):
                continue
            attr = datom.get("a")
            if isinstance(attr, str) and attr.startswith(prefixes):
                return True
    return False


def _connect_db(path: Path):
    try:
        return connect(path, check_same_thread=False)
    except TypeError:
        log.warning("agents-store too old for check_same_thread; user sync conn is unsynchronized")
        return connect(path)


class UserSync:
    """One user store's sync state on one peer link."""

    def __init__(
        self,
        uid: str,
        user_dir: str | Path,
        node_id: str,
        peer_id: str,
        send,
        *,
        origin_only: bool = False,
        local_node: str | None = None,
        book: PeerBook | None = None,
        peer_node: str = "",
        sign_envelope=None,
        verify_envelope=None,
        expected_did=None,
    ) -> None:
        self.uid = str(uid)
        self.peer = str(peer_id)
        self.node_id = str(node_id)
        self.local_node = local_node or node_id
        self.peer_node = peer_node
        user_dir = Path(user_dir)
        user_dir.mkdir(parents=True, exist_ok=True)
        self.user_dir = user_dir
        self.conn = _connect_db(user_dir / "store.db")
        self._db = threading.Lock()
        from .store_domains import ensure_domains

        ensure_domains(self.conn)
        self.store = Store(self.conn, node_id)
        self.book = book or PeerBook(user_dir / "sync_peers.json")
        self.seen = BoundedSeen()
        self._send = send
        self._origin_only = origin_only
        # DID-D3 user-plane signing (klanker#331): frames sign with the
        # user-plane ed25519 key of this uid when it exists on this host —
        # never minted from inside a sync worker. sign_envelope=False
        # opts out explicitly.
        if sign_envelope is False:
            self._sign_envelope = None
        elif sign_envelope is not None:
            self._sign_envelope = sign_envelope
        else:
            from .oplog_auth import make_user_signer

            self._sign_envelope = make_user_signer(self.uid)
        if verify_envelope is False:
            self._verify_envelope = None
        elif verify_envelope is not None:
            self._verify_envelope = verify_envelope
        else:
            from .oplog_auth import (
                make_user_verifier,
                record_user_signer_pin,
                resolve_user_expected_did,
            )

            if expected_did is False:
                eff_expected = None
                on_verified = None
            elif expected_did is not None:
                eff_expected = expected_did
                on_verified = None
            else:
                # klanker#340: Pin user-plane signers to local user key,
                # replicated user_key:<uid>, user.json did, or TOFU pin.
                eff_expected = (
                    lambda conn=self.conn, u=self.uid, d=self.user_dir:
                    resolve_user_expected_did(conn, u, d)
                )
                on_verified = (
                    lambda did, u=self.uid, d=self.user_dir:
                    record_user_signer_pin(d, u, did)
                )
            verifier_kw = {}
            if expected_did is None:
                try:
                    if "trusted_signers" in inspect.signature(make_user_verifier).parameters:
                        verifier_kw["trusted_signers"] = self._user_op_trusted_signers
                except (TypeError, ValueError):  # pragma: no cover - exotic callables fail closed old-style
                    pass
            self._verify_envelope = make_user_verifier(
                self.conn, self.uid,
                expected_did=eff_expected,
                on_verified_signer=on_verified,
                **verifier_kw)

    def _user_op_trusted_signers(self) -> set[str]:
        """Owner-fleet host device DIDs trusted beside the pinned user DID.

        Every source is independent proof of host-role fleet membership.
        ws_member/client/guest keys never enter this set, even when they are
        present in the same registry or replicated fleet-key directory.
        """
        out: set[str] = set()
        try:
            from . import oplog_auth

            all_pubkeys = getattr(oplog_auth, "all_device_pubkeys", None)
            if callable(all_pubkeys):
                for did, meta in (all_pubkeys() or {}).items():
                    if str((meta or {}).get("role") or "") == "host":
                        did = str(did or "").strip()
                        if did.startswith("did:key:z"):
                            out.add(did)
        except Exception:  # noqa: BLE001 - registry unreadable contributes no trust
            log.debug("user %s: device registry trust source unavailable", self.uid, exc_info=True)
        try:
            from agents_workspace import Host

            from .ownership import _read_hub_link_rows

            row = _read_hub_link_rows(Host.from_env()).get(str(self.peer or ""))
            if owner_link_state(row) == "owner":
                hub_did = str((row or {}).get("hub_did") or "").strip()
                if hub_did.startswith("did:key:z"):
                    out.add(hub_did)
        except Exception:  # noqa: BLE001 - hub-link unreadable contributes no trust
            log.debug("user %s: hub-link trust source unavailable", self.uid, exc_info=True)
        try:
            from . import oplog_auth

            secret_bytes = getattr(oplog_auth, "device_secret_bytes", None)
            if callable(secret_bytes):
                _secret, did = secret_bytes()
                did = str(did or "").strip()
                if did.startswith("did:key:z"):
                    out.add(did)
        except Exception:  # noqa: BLE001 - keyless host contributes no trust
            log.debug("user %s: local device trust source unavailable", self.uid, exc_info=True)
        try:
            from . import oplog_auth

            directory = getattr(oplog_auth, "store_fleet_key_directory", None)
            if callable(directory):
                for did, row in (directory(self.conn) or {}).items():
                    if bool((row or {}).get("active")) and str((row or {}).get("role") or "") == "host":
                        did = str(did or "").strip()
                        if did.startswith("did:key:z"):
                            out.add(did)
        except Exception:  # noqa: BLE001 - directory unreadable contributes no trust
            log.debug("user %s: fleet-key directory trust source unavailable", self.uid, exc_info=True)
        return out

    def close(self) -> None:
        with self._db:
            try:
                self.conn.close()
            except Exception:  # noqa: BLE001
                pass

    # -- push side ------------------------------------------------------

    def _frame(self, batch: dict) -> dict:
        frame = dict(batch)
        frame.pop("ws", None)
        frame["user"] = self.uid
        return frame

    def _deliver_once(self) -> int:
        # klanker#340: Publish local user-plane signing DID idempotently so
        # sibling owner hosts receive user_key:<uid> and pin the signer.
        try:
            from .oplog_auth import publish_user_key

            publish_user_key(self.conn, self.uid, node=self.local_node)
        except Exception:  # noqa: BLE001 - keyless host stays no-op
            log.debug("user %s: publish_user_key skipped", self.uid, exc_info=True)
        local = tuple(local_origin_prefixes(self.local_node))
        node_id = str(getattr(self, "node_id", "") or "")
        node_prefixes = tuple(local_origin_prefixes(node_id)) if (node_id and node_id != self.local_node) else ()
        local_with_node = tuple(dict.fromkeys((*local, *node_prefixes, *((node_id,) if node_id else ()))))
        exclude = local_origin_prefixes(self.peer_node) \
            if self.peer_node and self.peer_node != self.local_node else ()

        def _ops(since, origin_only=None, local_origins=None, **_ignored):
            eff_origin_only = self._origin_only if origin_only is None else bool(origin_only)
            eff_local = tuple(local_origins) if local_origins is not None else local_with_node
            try:
                return ops_since(
                    self.conn, since, origin_only=eff_origin_only,
                    local_origins=eff_local)
            except TypeError:
                return ops_since(self.conn, since, origin_only=eff_origin_only)

        sign_kw = {}
        if self._sign_envelope is not None:
            try:
                if "sign_envelope" in inspect.signature(deliver).parameters:
                    sign_kw = {"sign_envelope": self._sign_envelope,
                               "scope": f"user:{self.uid}"}
            except (TypeError, ValueError):  # pragma: no cover
                pass
        # klanker#344: compaction-floor escape hatch — signed snapshot
        # instead of a wedged cursor. Default-on when keyed.
        try:
            params = inspect.signature(deliver).parameters
            if "snapshot_builder" in params and self._snapshot_sender_available():
                sign_kw["snapshot_builder"] = self._snapshot_builder
            if "cold_snapshot_threshold" in params and "snapshot_builder" in sign_kw:
                sign_kw["cold_snapshot_threshold"] = _cold_snapshot_threshold()
        except (TypeError, ValueError):  # pragma: no cover
            pass
        # klanker#250: optional E2E op-log sealing lane.
        try:
            if "seal_op" in inspect.signature(deliver).parameters:
                seal = self._seal_op_fn()
                if seal is not None:
                    sign_kw["seal_op"] = seal
        except (TypeError, ValueError):  # pragma: no cover
            pass

        def _send_batch(batch):
            if str(batch.get("kind") or "") == "user:snapshot":
                # Snapshot frames must keep their exact wire shape.
                self._send("user:op", {"user": self.uid,
                                       "kind": "user:snapshot",
                                       "snapshot": batch})
            else:
                self._send("user:op", self._frame(batch))

        return deliver(
            _ops,
            self.book,
            self.peer,
            self.node_id,
            _send_batch,
            origin_only=self._origin_only,
            local_origins=local_with_node,
            exclude_origin=self.peer,
            exclude_origin_prefixes=exclude,
            **sign_kw,
        )

    # -- snapshot + floor recovery (klanker#344) -------------------------

    def export_snapshot_frame(self, *, origin_host_id: str = "") -> dict:
        """Sign + export this user store's live-state snapshot frame."""
        from agents_sync.snapshot_sync import build_snapshot_frame

        from .oplog_auth import device_secret_bytes

        secret, _did = device_secret_bytes()
        if not secret:
            raise RuntimeError(
                "no device key on this host — cannot sign a snapshot frame")
        with self._db:
            return build_snapshot_frame(
                self.store, secret, plane="user", plane_id=self.uid,
                origin_host_id=origin_host_id or self.local_node)

    def _snapshot_sender_available(self) -> bool:
        """A signed snapshot can only be minted when this host is keyed."""
        try:
            from .oplog_auth import device_secret_bytes

            secret, _did = device_secret_bytes()
            return bool(secret)
        except Exception:  # noqa: BLE001 - key substrate absent == no sender
            return False

    def _snapshot_builder(self, **_kwargs) -> dict:
        """deliver() floor escape hatch — the db lock is already held."""
        from agents_sync.snapshot_sync import build_snapshot_frame

        from .oplog_auth import device_secret_bytes

        secret, _did = device_secret_bytes()
        if not secret:
            raise RuntimeError(
                "no device key on this host — cannot sign a snapshot frame")
        return build_snapshot_frame(
            self.store, secret, plane="user", plane_id=self.uid,
            origin_host_id=self.local_node)

    def _snapshot_trusted_signers(self) -> set[str]:
        """Owner keys trusted to sign user-plane snapshots (klanker#340).

        The pinned user DID (local key file / replicated user_key:<uid> /
        user.json / TOFU pin) plus the owner-fleet device DIDs — a user
        snapshot is owner-plane infrastructure, never guest verifiable.
        """
        out: set[str] = set()
        try:
            from .oplog_auth import resolve_user_expected_did

            did = resolve_user_expected_did(self.conn, self.uid, self.user_dir)
            if did:
                out.add(did)
        except Exception:  # noqa: BLE001 - pin resolution failure is no trust
            log.warning("user %s: signer pin resolution failed for "
                        "snapshot trust", self.uid, exc_info=True)
        try:
            from agents_relay.devices import all_device_pubkeys

            out |= {str(d) for d in (all_device_pubkeys() or {})
                    if str(d).startswith("did:key:z")}
        except Exception:  # noqa: BLE001
            pass
        try:
            from agents_workspace import Host
            from .ownership import _read_hub_link_rows

            row = _read_hub_link_rows(Host.from_env()).get(str(self.peer or ""))
            if isinstance(row, dict) and bool(row.get("owner_link")):
                hub_did = str(row.get("hub_did") or "").strip()
                if hub_did.startswith("did:key:z"):
                    out.add(hub_did)
        except Exception:  # noqa: BLE001
            pass
        try:
            from .oplog_auth import device_secret_bytes

            _s, did = device_secret_bytes()
            if did:
                out.add(did)
        except Exception:  # noqa: BLE001
            pass
        return out

    def apply_incoming_snapshot(self, frame: dict, *,
                                trusted_signers=None) -> dict:
        """Fail-closed install of one incoming user:snapshot frame.

        Verification failures raise inside ``apply_snapshot_frame`` before
        the store or cursors are touched — never swallowed here.
        """
        from agents_sync.snapshot_sync import apply_snapshot_frame

        signers = trusted_signers
        if signers is None:
            signers = self._snapshot_trusted_signers()
        with self._db:
            result = apply_snapshot_frame(
                self.store, frame,
                trusted_signers=signers,
                expected_plane="user",
                expected_plane_id=self.uid,
                peer_book=self.book, peer_id=self.peer)
        log.warning("user %s: installed signed snapshot from %s at head %s",
                    self.uid, self.peer,
                    frame.get("envelope", {}).get("head_ord"))
        head_ord = int(frame["envelope"]["head_ord"])
        try:
            self._materialize_hooks([])
        except Exception:  # noqa: BLE001 - projections re-render next tick
            log.warning("user %s: post-snapshot materialization failed",
                        self.uid, exc_info=True)
        try:
            from agents_workspace import Host
            from .ownership import (
                apply_replicated_machine_labels,
                reconcile_user_machine_directory,
            )

            _host = Host.from_env()
            reconcile_user_machine_directory(_host, node=self.node_id)
            apply_replicated_machine_labels(_host, self.uid)
        except Exception:  # noqa: BLE001 - label heal retries on next reconcile
            log.debug("user %s: post-snapshot machine label heal skipped",
                      self.uid, exc_info=True)
        try:
            rt = _runtime()
            if rt is not None:
                rt._observe_worker(self)
        except Exception:  # noqa: BLE001
            pass
        _emit_local_event(
            "sync.snapshot_installed",
            {"scope": "user", "user": self.uid, "peer": self.peer,
             "head_ord": head_ord})
        try:
            self._send("user:ack", {"user": self.uid, "cursor": head_ord})
        except Exception:  # noqa: BLE001 - ack loss redelivers the snapshot
            pass
        return result

    # -- E2E op-log encryption (klanker#250) ------------------------------

    def _seal_op_fn(self):
        """seal_op callable for deliver() when this plane is E2E-enabled."""
        try:
            from .e2e_plane import plane_e2e_enabled

            if not plane_e2e_enabled("user", self.uid):
                return None
        except Exception:  # noqa: BLE001 - state unreadable == not enabled
            return None

        def seal(frame):
            from .e2e_plane import seal_frame
            from .oplog_auth import device_secret_bytes

            _secret, did = device_secret_bytes()
            if not did:
                raise RuntimeError(
                    "e2e user plane requires a device key for sealing")
            return seal_frame(frame, "user", self.uid, did)

        return seal

    def _unseal_op_fn(self):
        """unseal_op callable for receive() — fail-closed on missing keys."""

        def unseal(frame):
            from .e2e_plane import unseal_frame

            return unseal_frame(frame, "user", self.uid)

        return unseal

    def drain(self) -> int:
        """Deliver the unacked local tail. Returns the batch cursor."""
        with self._db:
            try:
                return self._deliver_once()
            except ResyncRequired as exc:
                # Honest v1 bounded-full-history contract (klanker#326):
                # a NONZERO compaction floor can never be bridged by
                # resetting the peer cursor to 0 — halt loudly instead of
                # looping a structurally broken resync; closing the gap
                # requires the future snapshot protocol. floor == 0 means
                # a corrupt/inconsistent cursor with the full history
                # still present — the cursor-reset fallback is sound there.
                floor = getattr(exc, "floor", None)
                if floor is None:
                    floor = floor_tx(self.conn)
                cursor = getattr(exc, "cursor", None)
                if cursor is None:
                    cursor = self.book.acked(self.peer)
                if int(floor or 0) > 0:
                    log.error(
                        "user %s: sync HALTED for peer %s — cursor %d is "
                        "behind nonzero compaction floor %d "
                        "(snapshot_required, v1 bounded-full-history "
                        "contract)", self.uid, self.peer,
                        int(cursor or 0), int(floor))
                    _emit_local_event(
                        "sync.floor_blocked",
                        {"scope": "user", "user": self.uid,
                         "peer": self.peer, "cursor": int(cursor or 0),
                         "floor": int(floor), "reason": "snapshot_required"})
                    return -1
                log.warning("user %s: %s cursor inconsistent (floor 0) — resyncing", self.uid, self.peer)
                self.book.resync(self.peer)
                try:
                    return self._deliver_once()
                except ResyncRequired:
                    log.warning("user %s: %s still behind floor after resync", self.uid, self.peer)
                    return -1

    def on_ack(self, payload: dict) -> None:
        if str((payload or {}).get("user") or "") != self.uid:
            return
        self.book.ack(self.peer, int(payload.get("cursor") or 0))
        try:
            rt = _runtime()
            if rt is not None:
                rt.notify()
                rt._observe_worker(self)
        except Exception:  # noqa: BLE001 - ack bookkeeping is already durable
            pass

    # -- receive side ---------------------------------------------------

    def on_op(self, payload: dict) -> None:
        if str((payload or {}).get("user") or "") != self.uid:
            return
        # klanker#344: snapshot frames ride the user:op channel — route
        # them through the fail-closed install path, never the op ingest.
        if str((payload or {}).get("kind") or "") == "user:snapshot":
            frame = (payload or {}).get("snapshot")
            try:
                self.apply_incoming_snapshot(frame)
            except Exception as exc:  # noqa: BLE001 - fail closed loud, store untouched
                log.warning("user %s: REFUSED snapshot frame from %s: %s",
                            self.uid, self.peer, exc)
            return
        with self._db:
            verify_kw = {}
            if self._verify_envelope is not None:
                try:
                    import inspect

                    if "verify_envelope" in inspect.signature(receive).parameters:
                        verify_kw = {"verify_envelope": self._verify_envelope,
                                     "scope": f"user:{self.uid}"}
                except (TypeError, ValueError):  # pragma: no cover
                    pass
            # klanker#250: unseal E2E frames before verification; when the
            # plane requires E2E, plaintext frames refuse loudly.
            try:
                if "unseal_op" in inspect.signature(receive).parameters:
                    verify_kw["unseal_op"] = self._unseal_op_fn()
                    from .e2e_plane import plane_require_e2e

                    if plane_require_e2e("user", self.uid):
                        verify_kw["require_e2e"] = True
            except (TypeError, ValueError):  # pragma: no cover
                pass
            stats = receive(payload.get("envelopes") or [], self._ingest, self.seen,
                            **verify_kw)
        if stats["applied"]:
            log.info("user %s: +%d datoms from %s", self.uid, stats["applied"], self.peer)
            self._materialize_hooks(payload.get("envelopes") or [])
            _emit_local_event(
                "user.changed",
                {"source": "sync", "user": self.uid, "applied": stats["applied"]},
            )
        if stats.get("refused") or stats.get("errors"):
            log.warning(
                "user %s: op batch from %s refused=%d errors=%d",
                self.uid, self.peer, stats.get("refused") or 0, stats.get("errors") or 0,
            )
        bc = payload.get("batch_cursor")
        if bc is not None and not (stats.get("refused") or stats.get("errors")):
            self._send("user:ack", {"user": self.uid, "cursor": bc})

    def _ingest(self, actor, seq, hlc, datoms, *, op="assert", note=None,
                  origin_signer=None, origin_sig=None):
        try:
            return ingest(
                self.conn, actor, seq, hlc, datoms,
                op=op, note=note, clock=self.store._clock,
                local_node_id=self.node_id,
                scrub_keys=_fleet_scrub_keys(),
                origin_signer=origin_signer, origin_sig=origin_sig,
            )
        except TypeError:
            if op == "scrub" and str(note or "").strip().startswith("attr-hmac:"):
                # old agents-store without the keyed-scrub lane: never fall
                # back to an unkeyed ingest for a keyed scrub note — the
                # fingerprint target would misparse and the tombstone would
                # silently hole (klanker#316 fail-closed).
                log.warning(
                    "agents-store too old for keyed scrub tombstones; "
                    "refusing attr-hmac op")
                from agents_store.ingest import IngestResult

                return IngestResult(tx=0, applied=0, dupes=0, refused=1)
            return ingest(
                self.conn, actor, seq, hlc, datoms,
                op=op, note=note, clock=self.store._clock,
                local_node_id=self.node_id,
            )

    def _materialize_hooks(self, envelopes: list) -> None:
        """Run the local materializers for replicated user-plane rows."""
        if _batch_touches(envelopes, ("user_machine:", "user_device:")):
            try:
                from agents_workspace import Host

                from .ownership import (
                    apply_replicated_machine_labels,
                    read_user_machines,
                    reconcile_user_machine_directory,
                )

                host = Host.from_env()
                reconcile_user_machine_directory(host, node=self.local_node)
                healed = apply_replicated_machine_labels(host, self.uid)
                if healed.get("host") or healed.get("hubs") or healed.get("devices"):
                    _emit_local_event(
                        "devices.changed",
                        {"source": "sync", "user": self.uid, "machine_labels": True})
                own_hid = str(host.host_id() or "").strip()
                if own_hid:
                    own_row = next(
                        (m for m in read_user_machines(host, self.uid, strict=False)
                         if str(m.get("host_id") or "") == own_hid),
                        None,
                    )
                    transfer = (own_row or {}).get("hub_transfer")
                    if isinstance(transfer, dict) and str(transfer.get("target_host_id") or "") == own_hid:
                        from . import mgmt as _mgmt

                        _mgmt.schedule_incoming_hub_transfer(transfer)
            except Exception:  # noqa: BLE001 - machine materialization retries on tick/redelivery
                log.debug("user %s: machine directory materialize failed", self.uid, exc_info=True)
        if _batch_touches(envelopes, ("user_ws:",)):
            try:
                from agents_workspace import Host

                from .ownership import reconcile_user_wide_state

                host = Host.from_env()
                res = reconcile_user_wide_state(host, node=self.local_node)
                if res.get("changed"):
                    try:
                        from agents_relay.workspaces import invalidate_workspace_read_cache

                        invalidate_workspace_read_cache()
                    except Exception:  # noqa: BLE001
                        pass
                    _emit_local_event(
                        "workspace.changed",
                        {"source": "sync", "user": self.uid, "catalog": True})
            except Exception:  # noqa: BLE001 - catalog reconcile retries on tick/redelivery
                log.debug("user %s: workspace catalog materialize failed", self.uid, exc_info=True)
        if _batch_touches(envelopes, ("notif_pref:",)):
            try:
                from agents_workspace import Host

                from .notifsync import apply_replicated_notif_prefs

                apply_replicated_notif_prefs(self.user_dir, host=Host.from_env())
            except Exception:  # noqa: BLE001 - materialization retries on redelivery/tick
                log.debug("user %s: notif prefs apply failed", self.uid, exc_info=True)
            _emit_local_event(
                "notif.changed", {"source": "sync", "prefs": True, "user": self.uid})
        if _batch_touches(envelopes, ("notif:",)):
            conn = None
            try:
                from .notifsync import materialize_user_from_envelopes

                conn = _connect_db(self.user_dir / "store.db")
                materialize_user_from_envelopes(conn, envelopes)
            except Exception:  # noqa: BLE001 - materialization retries on redelivery/tick
                log.debug("user %s: notification materialize failed", self.uid, exc_info=True)
            finally:
                if conn is not None:
                    conn.close()
            _emit_local_event(
                "notif.changed", {"source": "sync", "user": self.uid})
        if _batch_touches(envelopes, ("mem:",)):
            try:
                from .migrate import render_memory_projection

                conn = None
                try:
                    conn = _connect_db(self.user_dir / "store.db")
                    render_memory_projection(conn, self.user_dir)
                finally:
                    if conn is not None:
                        conn.close()
            except Exception:  # noqa: BLE001
                log.debug("user %s: memory projection render failed", self.uid, exc_info=True)
        if _batch_touches(envelopes, ("ufile:",)) \
                or _batch_scrubs(envelopes, ("ufile:",)):
            try:
                from .ufilesync import render_user_ufiles

                conn = None
                try:
                    conn = _connect_db(self.user_dir / "store.db")
                    render_user_ufiles(conn, self.user_dir)
                finally:
                    if conn is not None:
                        conn.close()
            except Exception:  # noqa: BLE001
                log.debug("user %s: ufile projection render failed", self.uid, exc_info=True)
            _emit_local_event(
                "ufile.changed", {"source": "sync", "user": self.uid})
        if _batch_touches(envelopes, ("main_client:",)):
            try:
                from agents_workspace import Host

                from .ownership import render_main_client_record

                render_main_client_record(Host.from_env(), self.user_dir, self.uid)
            except Exception:  # noqa: BLE001 - materialization retries on redelivery/tick
                log.debug("user %s: main-client materialize failed", self.uid, exc_info=True)
        if _batch_touches(envelopes, ("user_specialist:",))                 or _batch_scrubs(envelopes, ("user_specialist:",)):
            try:
                from agents_workspace import Host

                from .ownership import render_user_specialist_records

                render_user_specialist_records(Host.from_env(), self.user_dir, self.uid)
            except Exception:  # noqa: BLE001 - materialization retries on redelivery/tick
                log.debug("user %s: specialist materialize failed", self.uid, exc_info=True)
        if _batch_touches(envelopes, ("user:onboarding",)):
            try:
                from agents_workspace import Host

                from .onboarding import materialize_replicated_identity

                if materialize_replicated_identity(Host.from_env(), self.uid):
                    # USER.md is file-shaped state. Project it back into mem:*
                    # immediately so the receiving host is not merely a store
                    # replica while its live profile waits up to one tick.
                    from .migrate import project_memory, render_memory_projection

                    conn = None
                    try:
                        conn = _connect_db(self.user_dir / "store.db")
                        project_memory(
                            conn, self.user_dir, node=self.local_node, follow=True)
                        render_memory_projection(conn, self.user_dir)
                    finally:
                        if conn is not None:
                            conn.close()
                    rt = _get_runtime()
                    if rt is not None and hasattr(rt, "notify"):
                        rt.notify()
            except Exception:  # noqa: BLE001
                log.debug("user %s: onboarding identity materialize failed", self.uid, exc_info=True)
        if _batch_touches(envelopes, ("persona:face",)):
            # persona:face remains workspace-scoped.  This hook is only a
            # compatibility guard for legacy user-store rows: installing the
            # wrappers is idempotent and never copies the row into a workspace.
            try:
                from .persona_appearance import install_persona_face

                install_persona_face()
            except Exception:  # noqa: BLE001
                log.debug("user %s: persona face compatibility hook failed", self.uid, exc_info=True)
        if _batch_touches(envelopes, ("state:",)):
            # Synced-store chrome rows replicated on the user plane: re-read
            # the touched entities as committed and fan them onto the local
            # relay bus for every workspace whose first plugin home is the
            # user scope — same incremental slice as the workspace hook in
            # wssync.
            try:
                entries = self._synced_state_entries(envelopes)
            except Exception:  # noqa: BLE001
                log.debug("user %s: uistate entry projection failed", self.uid, exc_info=True)
                entries = []
            if entries:
                try:
                    from agents_workspace import Host

                    from .kernel import plugin_home

                    for ws_obj in Host.from_env().list_workspaces():
                        try:
                            homes = plugin_home.homes(ws_obj)
                            if not homes or homes[0].scope != "user":
                                continue
                            _emit_local_event(
                                "uistate.changed",
                                {"source": "sync", "entries": entries},
                                workspace=str(ws_obj.id))
                        except Exception:  # noqa: BLE001 - one workspace never blocks the rest
                            log.debug("user %s: uistate emit failed for workspace", self.uid, exc_info=True)
                except Exception:  # noqa: BLE001
                    log.debug("user %s: uistate workspace fan-out failed", self.uid, exc_info=True)

    def _synced_state_entries(self, envelopes: list) -> list[dict]:
        """Committed rows for every ``state:<scope>/<key>`` entity a batch
        touched — the payload ``uistate.changed`` carries to the kernel."""
        from .kernel.state import synced_entity_row

        entities = {
            str(d.get("e"))
            for env in envelopes
            for d in (env.get("datoms") or [])
            if isinstance(d, dict)
            and isinstance(d.get("a"), str)
            and str(d.get("a")).startswith("state:")
            and isinstance(d.get("e"), str)
        }
        entries = []
        with self._db:
            for entity in sorted(entities):
                row = synced_entity_row(self.conn, entity)
                if row is not None:
                    entries.append(row)
        return entries


_OWNER_CONFLICT_FILE = "owner-identity-conflicts.json"
_OWNER_CONFLICT_LOCK = threading.RLock()


def _conflict_host(host=None):
    if host is not None:
        return host
    from agents_workspace import Host

    return Host.from_env()


def _owner_conflict_path(host=None) -> Path:
    return Path(_conflict_host(host).run) / _OWNER_CONFLICT_FILE


def _read_owner_conflict_book(host=None) -> dict:
    path = _owner_conflict_path(host)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"version": 1, "conflicts": {}}
    rows = data.get("conflicts") if isinstance(data, dict) else None
    if not isinstance(rows, dict):
        return {"version": 1, "conflicts": {}}
    return {"version": 1, "conflicts": rows}


def owner_identity_conflicts(host=None) -> list[dict]:
    """Durable unresolved owner-identity conflict rows, newest first.

    This is the queryable surface backing ``GET /v1/klanker/user/conflicts``.
    Read errors fail closed to an empty list for the endpoint; the original
    conflict was still logged/emitted at write time.
    """
    try:
        rows = [
            dict(row) for row in
            (_read_owner_conflict_book(host).get("conflicts") or {}).values()
            if isinstance(row, dict)
        ]
    except Exception:  # noqa: BLE001 - query endpoint never 500s on state shape
        return []

    def _seen(row: dict) -> float:
        try:
            return float(row.get("last_seen") or 0)
        except (TypeError, ValueError):
            return 0.0

    return sorted(rows, key=_seen, reverse=True)


def _write_owner_conflict_book(book: dict, host=None) -> None:
    path = _owner_conflict_path(host)
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        from agents_relay.state import write_json_atomic

        write_json_atomic(path, book)
    except Exception:  # noqa: BLE001 - direct write is a last-ditch local audit trail
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_text(json.dumps(book, indent=2, sort_keys=True), encoding="utf-8")
        tmp.replace(path)


def _record_owner_identity_conflict(
        result: dict, payload: dict, *, side: str,
        peer_device_id: str = "", host=None) -> dict:
    """Persist + emit one loud both-content owner identity conflict.

    The row is keyed by the unordered uid pair rather than by device: repeated
    reconnects update one conflict instead of filling the audit file, while
    two different conflicting peers still produce distinct rows.  All writes
    are best-effort; the log/error path is the always-on loud surface.
    """
    now = time.time()
    local_uid = str(result.get("local_uid") or "")
    peer_uid = str(result.get("peer_uid") or "")
    key = "|".join(sorted(part for part in (local_uid, peer_uid) if part))
    if not key:
        key = f"unknown-{int(now)}"
    row: dict = {
        "id": key,
        "action": "owner_identity_conflict",
        "status": "unresolved",
        "local_uid": local_uid,
        "peer_uid": peer_uid,
        "local_did": "",
        "peer_did": str(payload.get("owner_did") or ""),
        "local_fresh": bool(result.get("local_fresh")),
        "peer_fresh": bool(payload.get("owner_fresh")),
        "side": side,
        "peer_device_id": str(peer_device_id or ""),
        "first_seen": now,
        "last_seen": now,
        "count": 1,
    }
    try:
        local = _conflict_host(host).user(local_uid) if local_uid else None
        row["local_did"] = str(getattr(local, "did", "") or "")
    except Exception:  # noqa: BLE001 - DID is diagnostic only
        pass
    try:
        with _OWNER_CONFLICT_LOCK:
            book = _read_owner_conflict_book(host)
            rows = book.setdefault("conflicts", {})
            old = rows.get(key) if isinstance(rows.get(key), dict) else {}
            if old:
                row["first_seen"] = float(old.get("first_seen") or now)
                row["count"] = int(old.get("count") or 1) + 1
            rows[key] = row
            _write_owner_conflict_book(book, host)
    except Exception as exc:  # noqa: BLE001 - SSE/log still carry the conflict
        log.warning("owner identity conflict state write failed: %s", exc)
    log.error(
        "OWNER IDENTITY CONFLICT: local owner %s and peer owner %s are "
        "both content-bearing; no automatic convergence write was made "
        "(side=%s peer_device=%s)",
        local_uid or "-", peer_uid or "-", side,
        str(peer_device_id or "-"))
    try:
        from .serve_boot import emit_user_split_event

        emit_user_split_event(dict(row))
    except Exception:  # noqa: BLE001 - conflict logging above is authoritative
        pass
    return row


def _forget_owner_conflict(peer_device_id: str, host=None) -> None:
    """The paired computer now has our account, so its conflict is over."""
    if not peer_device_id:
        return
    try:
        with _OWNER_CONFLICT_LOCK:
            book = _read_owner_conflict_book(host)
            left = {k: row for k, row in book["conflicts"].items()
                    if (row or {}).get("peer_device_id") != peer_device_id}
            if len(left) != len(book["conflicts"]):
                _write_owner_conflict_book({**book, "conflicts": left}, host)
    except Exception as exc:  # noqa: BLE001 - stale diagnostics only
        log.warning("owner conflict cleanup failed: %s", exc)


def _merge_own_accounts(local_uid: str, peer_uid: str, peer_did: str,
                        host=None) -> bool:
    """Let the local account give way to the paired computer's account."""
    from .account_merge import gives_way, record_merge

    if not gives_way(local_uid, peer_uid):
        return False  # the other computer moves
    try:
        host = _conflict_host(host)
        record_merge(host, local_uid, peer_uid)
        host.set_owner_user(peer_uid)
        user = host.ensure_owner_user()
        if peer_did and not str(getattr(user, "did", "") or ""):
            host.update_user(peer_uid, did=peer_did)
        return True
    except Exception as exc:  # noqa: BLE001 - recorded as a conflict instead
        log.warning("account merge into %s failed: %s", peer_uid, exc)
        return False


def converge_owner_hello(
        payload: dict,
        *,
        side: str,
        peer_device_id: str = "",
        host=None,
        runtime=None) -> dict:
    """Apply owner-identity convergence rules to one channel hello payload.

    ``side`` is the local role in the relationship: ``"spoke"`` when the
    payload came downstream from a hub, ``"hub"`` when it came upstream from
    a spoke.  The function is synchronous, idempotent, and never raises; it
    is safe to call once on every connect/reconnect.
    """
    side_clean = str(side or "").strip().lower()
    body = payload if isinstance(payload, dict) else {}
    peer_uid = str(body.get("owner_user") or "").strip()
    peer_did = str(body.get("owner_did") or "").strip()
    out: dict = {
        "action": "ignored",
        "reason": "",
        "side": side_clean,
        "peer_device_id": str(peer_device_id or ""),
        "peer_uid": peer_uid,
    }
    if side_clean not in ("hub", "spoke"):
        out["reason"] = "invalid-side"
        return out
    if not peer_uid:
        # Old relays/spokes do not send the additive owner fields at all.
        out["reason"] = "no-owner-user"
        return out
    peer_fresh = body.get("owner_fresh")
    if type(peer_fresh) is not bool:  # bool only — no truthy wire coercion
        out["reason"] = "missing-owner-fresh"
        return out
    try:
        from agents_relay.channel_client import _adopt_owner_identity
    except Exception as exc:  # noqa: BLE001 - parallel relay too old: stay local
        out["reason"] = f"relay-convergence-unavailable: {exc}"
        return out

    result = _adopt_owner_identity(
        peer_uid,
        peer_did,
        peer_fresh=peer_fresh,
        spoke_side=(side_clean == "spoke"),
        peer_label=("hub" if side_clean == "spoke" else f"spoke {peer_device_id}".strip()),
    )
    out.update(result)
    out["side"] = side_clean
    out["peer_device_id"] = str(peer_device_id or "")
    out["peer_uid"] = peer_uid

    if out.get("reason") == "same-owner":
        _forget_owner_conflict(str(peer_device_id or ""), host)
    if out.get("action") == "conflict":
        merged = _merge_own_accounts(
            str(out.get("local_uid") or ""), peer_uid, peer_did, host)
        if merged:
            out.update({"action": "adopted", "reason": "accounts-merged",
                        "adopted_uid": peer_uid})
    if out.get("action") == "conflict":
        out["conflict"] = _record_owner_identity_conflict(
            out, body, side=side_clean,
            peer_device_id=peer_device_id, host=host)
        return out
    adopted = out.get("action") == "adopted"
    local_content_peer_empty = (
        out.get("action") == "none"
        and out.get("local_fresh") is False
        and peer_fresh is True
    )
    if not (adopted or local_content_peer_empty):
        return out

    # Reuse the existing narrow boot reconcile in the two cases where this
    # hello proves the local owner is the one that must replicate:
    #
    # - adoption changed which user is the owner, so the newly adopted user
    #   needs exactly the host-role fleet membership it would have had if it
    #   had been owner all along; and
    # - the local side is already the content-bearing owner while the peer
    #   is empty.  This closes the live first-pairing race: mgmt has just
    #   written the owner_link marker, but the next boot-time reconcile may
    #   be days away.  The helper is deliberately idempotent, so a second
    #   post-adoption hello (same uid) does not even call it.
    try:
        out["reconcile"] = reconcile_owner_user_sync(host)
    except Exception as exc:  # noqa: BLE001 - reconcile retries on boot/tick paths
        out["reconcile"] = {"changed": False, "hosts": [], "reason": f"error: {exc}"}
        log.warning("post-adoption owner sync reconcile failed: %s", exc)
    rt = runtime if runtime is not None else _get_runtime()
    should_notify = adopted or bool(
        isinstance(out.get("reconcile"), dict)
        and out["reconcile"].get("changed"))
    if should_notify and rt is not None and hasattr(rt, "notify"):
        try:
            rt.notify()
        except Exception:  # noqa: BLE001 - sync wakeup is best-effort
            pass
    return out


def owner_link_state(row: dict) -> str:
    """Credential-kind evidence state of one ``hubs.json`` row.

    ``owner`` and ``ws_member`` are the only trustworthy states. The boolean
    marker is one redeem-time proof; an explicit ``role`` written by
    ``agents_relay.channel_client.connect_hub`` is the same class of proof
    for direct API pairings that never passed through klanker's management
    wrapper. Rows with neither proof are ``legacy``/ambiguous and must never
    be inferred into owner evidence by a consumer.
    """
    if not isinstance(row, dict):
        return "legacy"
    marker = row.get("owner_link")
    if marker is True:
        return "owner"
    if marker is False:
        return "ws_member"
    role = str(row.get("role") or "").strip()
    if role == "host":
        return "owner"
    if role == "ws_member":
        return "ws_member"
    return "legacy"


def _owner_link_device_ids(host) -> tuple[list, list]:
    """(owner device ids, legacy ambiguous hub ids) from ``hubs.json``.

    Only rows explicitly marked ``owner_link: true`` qualify — the marker
    is written by ``mgmt.hub_connect`` at redeem time, where the ws grant
    in the redeem response exactly discriminates ws_member invites from
    owner-fleet host pairings. Rows without the marker predate the
    discrimination and are reported as legacy/ambiguous, never trusted.
    """
    import json as _json

    owner, legacy = [], []
    try:
        p = host.dir / "clients" / "hubs.json"
        rows = (_json.loads(p.read_text(encoding="utf-8")) or {}).get("hubs") or {}
        if not isinstance(rows, dict):
            return owner, legacy
        for hub_id, row in rows.items():
            if not isinstance(row, dict):
                legacy.append(str(hub_id))
                continue
            state = owner_link_state(row)
            if state == "owner":
                did = str(row.get("device_id") or "").strip()
                if did:
                    owner.append(did)
            elif state == "legacy":
                legacy.append(str(hub_id))
    except (OSError, ValueError):
        pass
    return owner, legacy


def reconcile_owner_user_sync(host=None) -> dict:
    """Backfill owner-user sync for pre-feature paired host devices.

    Relay pairing now seeds user sync when the first host device pairs, but
    devices paired before that activation path existed never re-fire it.
    This boot-time reconcile is intentionally narrow and idempotent: only
    the owner user, only when ``local`` or ``synced`` with an empty member
    set, and only devices whose registry role is exactly ``host``. Guests
    (``ws_member``) and end-user clients never join the owner fleet.

    Two device sources union into the backfill:

    - remote host-role devices from the local paired-device registry
      (authoritative on a hub), and
    - this host's *own* channel device ids from owner-marked hub links in
      ``hubs.json``. A pure spoke has no registry entries for itself, but
      the sender ACL (``_user_allows_device``) matches its own link device
      id — without this second source a spoke can receive fan-out yet never
      upload its local user-plane ops. Links are only eligible when marked
      ``owner_link`` at connect time (``mgmt.hub_connect``); ws-invite
      links carry ws_member credentials and must never authorize the owner
      user plane, and unmarked legacy rows are ambiguous, so they stay
      excluded until the operator repairs them with
      ``klanker hub mark-owner <hub>`` or re-establishes the link.
    """
    out = {"changed": False, "hosts": [], "reason": ""}
    try:
        if host is None:
            from agents_workspace import Host

            host = Host.from_env()
        uid = str(host.owner_user_id(create=False) or "").strip()
        if not uid or not host.user_exists(uid):
            out["reason"] = "no-owner-user"
            return out
        user = host.user(uid)
        policy = str(getattr(user, "sync_policy", "") or "local").strip().lower()
        existing = [str(h).strip() for h in (getattr(user, "sync_hosts", None) or ())
                    if str(h).strip()]
        needs_backfill = policy == "local" or (policy == "synced" and not existing)
        if not needs_backfill:
            out["reason"] = "already-configured"
            out["hosts"] = sorted(existing)
            return out

        from agents_relay.devices import load_devices

        host_devices = sorted(
            str(device_id).strip()
            for device_id, meta in (load_devices() or {}).items()
            if str(device_id).strip()
            and isinstance(meta, dict)
            and str(meta.get("role") or "") == "host"
        )
        own_link_ids, legacy_links = _owner_link_device_ids(host)
        if legacy_links:
            log.info(
                "user %s: %d hub link(s) predate the owner_link marker — "
                "repair them (`klanker hub mark-owner <hub>`) or re-link to "
                "enable user-plane upload from this device", uid, len(legacy_links))
        host_devices = sorted(set(host_devices) | set(own_link_ids))
        if not host_devices:
            out["reason"] = "no-host-devices"
            return out
        host.update_user(uid, sync_policy="synced", sync_hosts=host_devices)
        out.update({"changed": True, "hosts": host_devices,
                    "reason": "backfilled"})
        log.info("user %s: owner sync backfilled to host-role devices %s",
                 uid, ", ".join(host_devices))
        return out
    except Exception as exc:  # noqa: BLE001 - boot reconcile is loud, never fatal
        out["reason"] = f"error: {exc}"
        log.warning("owner user sync reconcile failed: %s", exc)
        return out


def sync_users() -> dict:
    """Syncable initialized users: ``uid -> {dir, hosts}``.

    ``synced`` with an empty ``sync_hosts`` list is intentionally closed —
    the non-empty requirement is part of the user-plane ACL.
    """
    try:
        from agents_workspace import Host

        from .ownership import reconcile_user_device_directory, reconcile_user_machine_directory, reconcile_user_sync_hosts

        host = Host.from_env()
        try:
            reconcile_user_machine_directory(host)
            device_state = reconcile_user_device_directory(host)
            device_rows = None if device_state.get("store_write_error") else list(device_state.get("rows") or [])
            reconcile_user_sync_hosts(host, device_rows=device_rows)
        except Exception:  # noqa: BLE001 - projection failure leaves legacy ACL closed as-is
            pass
        users = host.list_users()
    except Exception:  # noqa: BLE001 - no user plane means no user sync
        return {}
    out: dict[str, dict] = {}
    for user in users:
        try:
            hosts = frozenset(str(d).strip() for d in (user.sync_hosts or ()) if str(d).strip())
            if user.is_syncable() and hosts:
                out[str(user.id)] = {"dir": Path(user.dir), "hosts": hosts}
        except Exception:  # noqa: BLE001 - malformed user fails closed only for itself
            continue
    return out


def client_supports_user_frames(client) -> bool:
    """Feature-detect the parallel agents-relay user-frame client API."""
    return hasattr(client, "on_user_op") and hasattr(client, "on_user_ack")


def hub_supports_user_frames(hub) -> bool:
    """Feature-detect the parallel agents-relay user-frame hub API."""
    return callable(getattr(hub, "set_user_op_handler", None)) and callable(
        getattr(hub, "set_user_ack_handler", None))


def _fanout_user_safe(workers, payload: dict, method: str) -> None:
    uid = str((payload or {}).get("user") or "")
    for worker in workers:
        if worker.uid != uid:
            continue
        try:
            getattr(worker, method)(payload)
        except Exception as exc:  # noqa: BLE001 - channel reader must survive bad frames
            log.warning("user %s: %s failed: %s", uid, method, exc)


def _try_drain(worker: UserSync) -> None:
    rt = _runtime()
    if rt is not None and rt.hub_peer_offline(worker):
        rt._observe_worker(worker)
        return
    drain_coalesced(worker, _drain_once)


def _drain_once(worker: UserSync) -> None:
    error = ""
    rc = None
    try:
        rc = worker.drain()
    except Exception as exc:  # noqa: BLE001
        error = str(exc)
        log.warning("user %s: drain failed: %s", worker.uid, exc)
    if rc == -1 and not error:
        error = "sync halted behind compaction floor (snapshot required)"
    try:
        rt = _runtime()
        if rt is not None:
            rt._observe_worker(worker, error=error)
    except Exception:  # noqa: BLE001 - telemetry never breaks sync
        pass


def _device_host(device_id: str) -> str:
    """device_id -> paired host_id, used to suppress projection echo."""
    try:
        from agents_relay.devices import list_public

        for row in list_public():
            if row.get("id") == device_id:
                return str(row.get("host_id") or "")
    except Exception:  # noqa: BLE001
        pass
    return ""


def _ws_member_bound_to_uid(host, device_id: str, uid: str) -> bool:
    """Prove a ws_member device is bound to exactly this uid in a workspace.

    The proof is intentionally expensive and fail-closed: registry corruption,
    malformed ids, workspace ACL denial, duplicate rows, and every exception
    deny.  Most importantly a ws_member credential can never synchronize the
    host owner's plane, even if somebody force-added it to that plane's
    ``sync_hosts``.
    """
    device_id = str(device_id or "").strip()
    uid = str(uid or "").strip()
    if not device_id or not uid:
        return False
    try:
        owner_uid = str(host.owner_user_id(create=False) or "").strip()
        if not owner_uid or uid == owner_uid:
            return False
        from agents_workspace.members import member_user_id, read_members_strict

        for ws in host.list_workspaces():
            try:
                if not ws.allows_device(device_id):
                    continue
                rows = read_members_strict(ws)
                matches = [row for row in rows if str(row.get("id") or "") == device_id]
                if len(matches) == 1 and member_user_id(matches[0]) == uid:
                    return True
            except Exception:  # noqa: BLE001 - one corrupt workspace is no proof
                continue
    except Exception:  # noqa: BLE001 - owner/registry truth failure is denial
        return False
    return False


class UserSyncRuntime:
    """Serve-lifetime registry of UserSync workers for spoke and hub roles."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._stop = threading.Event()
        self._dirty = threading.Event()
        self._client_workers: dict[str, list[UserSync]] = {}
        self._clients: dict[str, object] = {}
        self._hub_workers: dict[tuple[str, str], UserSync] = {}  # (uid, dev)
        self._books: dict[str, PeerBook] = {}
        self._hub = None
        self._hub_node = ""
        self._user_lookup: dict[str, dict] = {}
        self._local_node: str | None = None
        self._thread: threading.Thread | None = None
        self._migrated: set[str] = set()
        self._state_lock = threading.RLock()
        self._worker_states: dict[int, dict] = {}
        self._user_plane_state = {"state": "local", "pending_ops": 0,
                                  "last_synced_at": 0.0, "error": ""}
        self._state_last_emit = 0.0
        self._state_emit_timer: threading.Timer | None = None

    def local_node(self) -> str:
        if self._local_node is None:
            from .msgsync import local_node_id

            self._local_node = self._hub_node or local_node_id()
        return self._local_node

    def notify(self) -> None:
        self._dirty.set()

    # -- live sync telemetry ---------------------------------------------

    def _pending_ops_count(self, worker: UserSync) -> int:
        try:
            local = tuple(local_origin_prefixes(worker.local_node))
            node_id = str(getattr(worker, "node_id", "") or "")
            node_prefixes = tuple(local_origin_prefixes(node_id)) if (node_id and node_id != worker.local_node) else ()
            local_with_node = tuple(dict.fromkeys((*local, *node_prefixes, *((node_id,) if node_id else ()))))
            peer_node = str(getattr(worker, "peer_node", "") or "")
            exclude = tuple(local_origin_prefixes(peer_node)) if (peer_node and peer_node != worker.local_node) else ()
            origin_only = bool(getattr(worker, "_origin_only", False))

            def count_rows(acked: int) -> int:
                count = 0
                for op in ops_since(worker.conn, acked, limit=1000,
                                    origin_only=origin_only,
                                    local_origins=local_with_node):
                    origin = str(op.get("origin_actor") or "")
                    if origin_only and origin and origin != node_id and not any(
                            origin.startswith(prefix) for prefix in local_with_node if prefix):
                        continue
                    if origin and origin == str(worker.peer):
                        continue
                    if exclude and any(origin.startswith(prefix) for prefix in exclude if prefix):
                        continue
                    count += 1
                return count

            return count_pending_ops(worker, count_rows)
        except Exception:  # noqa: BLE001 - unknown backlog is zero, not a crash
            return 0

    def hub_peer_offline(self, worker) -> bool:
        """True when ``worker`` serves a hub device that has no stream now."""
        with self._lock:
            hub = self._hub
            if hub is None or not any(w is worker for w in self._hub_workers.values()):
                return False
        return not _hub_device_connected(hub, worker.peer)

    def _worker_peer_status(self, worker) -> tuple[str, bool | None]:
        with self._lock:
            for (_scope_id, dev), w in self._hub_workers.items():
                if w is worker:
                    if self._hub is None:
                        return ("hub", False)
                    fn = getattr(self._hub, "connected_devices", None)
                    if callable(fn):
                        return ("hub", str(dev) in set(fn()))
                    return ("hub", None)
            for hub_id, rows in self._client_workers.items():
                if any(w is worker for w in rows):
                    if hub_id in getattr(self, "_dead_hubs", ()):
                        return ("spoke", False)
                    client = self._clients.get(hub_id)
                    return ("spoke", _client_stream_connected(client))
        return ("unknown", None)

    def _observe_worker(self, worker: UserSync, *, error: str = "") -> dict:
        pending = self._pending_ops_count(worker)
        try:
            acked = int(worker.book.acked(worker.peer) or 0)
        except Exception:  # noqa: BLE001
            acked = 0
        role, peer_connected = self._worker_peer_status(worker)
        now = time.time()
        with self._state_lock:
            prior = self._worker_states.get(id(worker)) or {}
            prior_scope = dict(self._user_plane_state)
            prev_acked = int(prior.get("last_acked", -1))
            prev_pending = int(prior.get("pending_ops", 0))
            last_progress_at = float(prior.get("last_progress_at") or 0.0)
            if pending == 0:
                last_progress_at = now
            elif prev_pending == 0 or acked > prev_acked or last_progress_at <= 0:
                last_progress_at = now
            eff_error = str(error or "")
            if eff_error:
                state = "error"
            elif pending == 0:
                state = "offline" if (role == "spoke" and peer_connected is False) else "synced"
            elif peer_connected is False:
                state = "offline" if role == "spoke" else "waiting"
            elif peer_connected is True and (now - last_progress_at) >= STALL_SEC:
                state = "stalled"
                eff_error = f"sync stalled ({pending} pending ops unacknowledged)"
            elif acked <= 0:
                state = "bootstrapping"
            else:
                state = "syncing"
            last_synced = float(prior.get("last_synced_at") or 0.0)
            if state == "synced" and (prior.get("state") != "synced" or not last_synced):
                last_synced = now
            if pending <= 0:
                batch_start_pending = 0
            elif prev_pending == 0:
                batch_start_pending = pending
            else:
                batch_start_pending = max(int(prior.get("batch_start_pending") or 0), pending)
            transfer_total = batch_start_pending if pending > 0 else 0
            transfer_done = max(0, transfer_total - pending) if pending > 0 else 0
            row = {"state": state, "pending_ops": pending,
                   "last_synced_at": last_synced, "error": eff_error,
                   "last_acked": acked, "last_progress_at": last_progress_at,
                   "batch_start_pending": batch_start_pending,
                   "transfer_done": transfer_done, "transfer_total": transfer_total}
            self._worker_states[id(worker)] = row
            self._recompute_user_plane_locked()
            scope = self._user_plane_state
            changed = any(prior_scope.get(k) != scope.get(k)
                          for k in ("state", "pending_ops", "error"))
        if changed:
            self._emit_state_transition()
        return dict(row)

    @staticmethod
    def _compute_plane_state(rows: list) -> dict:
        if not rows:
            return {"state": "local", "pending_ops": 0,
                    "last_synced_at": 0.0, "error": ""}
        states = {str(row.get("state") or "") for row in rows}
        for candidate in ("error", "stalled", "bootstrapping", "syncing", "offline", "synced", "waiting"):
            if candidate in states:
                state = candidate
                break
        else:
            state = "synced"
        out = {
            "state": state,
            "pending_ops": sum(int(row.get("pending_ops") or 0) for row in rows if str(row.get("state") or "") != "waiting"),
            "last_synced_at": max(float(row.get("last_synced_at") or 0.0) for row in rows),
            "error": next((str(row.get("error") or "") for row in rows if row.get("error")), ""),
        }
        transferring = [row for row in rows
                        if str(row.get("state") or "") in ("syncing", "bootstrapping")
                        and int(row.get("transfer_total") or 0) > 0]
        if transferring:
            out["transfer_done"] = sum(int(row.get("transfer_done") or 0) for row in transferring)
            out["transfer_total"] = sum(int(row.get("transfer_total") or 0) for row in transferring)
        return out

    def _recompute_user_plane_locked(self) -> None:
        self._user_plane_state = self._compute_plane_state(
            list(self._worker_states.values()))

    def user_plane_state(self, *, owner_uid: str = "") -> dict:
        with self._lock:
            workers = [w for rows in self._client_workers.values() for w in rows]
            workers.extend(self._hub_workers.values())
        live = {id(w) for w in workers}
        for worker in workers:
            self._observe_worker(worker)
        with self._state_lock:
            for key in list(self._worker_states):
                if key not in live:
                    self._worker_states.pop(key, None)
            self._recompute_user_plane_locked()
            unscoped = dict(self._user_plane_state)
        owner_uid = str(owner_uid or "")
        if not owner_uid:
            return unscoped
        if not workers:
            return unscoped
        matching = [w for w in workers
                    if str(getattr(w, "uid", "") or "") == owner_uid]
        if not matching:
            return {"state": "local", "pending_ops": 0,
                    "last_synced_at": 0.0, "error": ""}
        with self._state_lock:
            rows = [self._worker_states[id(w)] for w in matching
                    if id(w) in self._worker_states]
            return self._compute_plane_state(rows)

    def hub_connected(self) -> bool:
        with self._lock:
            if self._hub is not None:
                return True
            clients = list(self._clients.values())
        for client in clients:
            try:
                stream_state = _client_stream_connected(client)
                if stream_state is True:
                    return True
                if stream_state is None and getattr(client, "device_id", ""):
                    return True
            except Exception:  # noqa: BLE001
                continue
        return False

    def _emit_state_transition(self) -> None:
        now = time.monotonic()
        with self._state_lock:
            due = now - self._state_last_emit >= 0.25
            if due:
                self._state_last_emit = now
            elif self._state_emit_timer is None:
                def _later():
                    with self._state_lock:
                        self._state_emit_timer = None
                        self._state_last_emit = time.monotonic()
                    _emit_local_event("sync.state", {"source": "sync", "scope": "user"})

                timer = threading.Timer(0.25, _later)
                timer.daemon = True
                self._state_emit_timer = timer
                timer.start()
                return
            else:
                return
        _emit_local_event("sync.state", {"source": "sync", "scope": "user"})

    def _book_for(self, user_dir) -> PeerBook:
        key = str(Path(user_dir).resolve())
        with self._lock:
            book = self._books.get(key)
            if book is None:
                book = PeerBook(Path(user_dir) / "sync_peers.json")
                self._books[key] = book
            return book

    # -- ACL -------------------------------------------------------------

    @staticmethod
    def _user_live(uid: str):
        try:
            from agents_workspace import Host

            return Host.from_env().user(uid)
        except Exception:  # noqa: BLE001 - unknown/malformed users fail closed
            return None

    @classmethod
    def _user_allows_device(cls, uid: str, device_id: str) -> bool:
        """user.json admission only; role proof is hub-local, not spoke-local."""
        device_id = str(device_id or "").strip()
        if not uid or not device_id:
            return False
        user = cls._user_live(uid)
        if user is None:
            return False
        try:
            from agents_workspace import Host

            from .ownership import read_user_devices_with_machines, uid_v2_complete

            host = Host.from_env()
            rows = [row for row in read_user_devices_with_machines(host, uid, transport_fallback=False)
                    if row.get("device_id") == device_id]
            if rows and any(row.get("status") == "revoked" for row in rows):
                return False
            if not uid_v2_complete(host):
                # Pre-cutover compatibility: machine/device rows are only a
                # mirror. user.json sync_hosts remains the legacy authority
                # until the migration marker makes the uid directory authoritative.
                return bool(user.allows_device(device_id))
            return bool(rows) and all(row.get("status") == "active" for row in rows)
        except Exception:  # noqa: BLE001
            return False

    @classmethod
    def _allows_host_device(cls, uid: str, device_id: str) -> bool:
        device_id = str(device_id or "").strip()
        if not device_id or _device_role(device_id) != "host":
            return False
        return cls._user_allows_device(uid, device_id)

    @classmethod
    def _allows_user_device(cls, uid: str, device_id: str) -> bool:
        """Transport-role-aware per-user ACL, fail-closed on every proof.

        ``host`` devices keep owner-fleet semantics. ``ws_member`` devices are
        admitted only when a shared workspace proves ``device -> uid`` through
        a strict members row AND the user plane itself admits the device.
        Owner planes are never available to ws_member credentials.
        """
        device_id = str(device_id or "").strip()
        if not uid or not device_id:
            return False
        role = _device_role(device_id)
        if role == "host":
            return cls._user_allows_device(uid, device_id)
        if role != "ws_member":
            return False
        try:
            from agents_workspace import Host

            bound = _ws_member_bound_to_uid(Host.from_env(), device_id, uid)
        except Exception:  # noqa: BLE001 - binding proof failure is denial
            bound = False
        if not bound:
            log.warning(
                "user %s: ws_member device %s lacks member-binding proof",
                uid, device_id)
            return False
        if not cls._user_allows_device(uid, device_id):
            log.warning(
                "user %s: ws_member device %s is not in user sync_hosts",
                uid, device_id)
            return False
        return True

    # -- spoke role ------------------------------------------------------

    def attach_client(self, client, users) -> bool:
        """Wire user frames on one hub channel client. False when unsupported."""
        if not client_supports_user_frames(client):
            log.info("hub client %s lacks user-frame API; user sync disabled on this link",
                     getattr(client, "hub_id", "?"))
            return False
        peer = str(getattr(client, "hub_id", "") or "hub")
        workers: list[UserSync] = []
        local_device = str(getattr(client, "device_id", "") or "")
        local_role = str(getattr(client, "device_role", "host") or "host")
        for row in users or []:
            if isinstance(row, dict):
                uid, user_dir = str(row.get("uid") or row.get("id") or ""), row.get("dir")
            else:
                uid, user_dir = row[0], row[1]
            if not uid or not user_dir:
                continue
            if not self._user_allows_device(uid, local_device):
                # sync_hosts is a sender ACL as well as the hub fan-out
                # allowlist.  An unlisted device must never even transmit
                # private user-plane ops for the hub to drop.
                continue
            workers.append(UserSync(
                uid, user_dir, client.device_id, peer,
                lambda kind, p, c=client: c.send(kind, p),
                origin_only=True,
                local_node=self.local_node(),
                book=self._book_for(user_dir),
            ))
        def _workers(hid=client.hub_id):
            with self._lock:
                return list(self._client_workers.get(hid) or [])

        client.on_user_op = lambda p: _fanout_user_safe(_workers(), p, "on_op")
        client.on_user_ack = lambda p: _fanout_user_safe(_workers(), p, "on_ack")
        # Relay has one shared ``hello`` hook.  Compose with the workspace
        # sync handler when boot wired it first; never overwrite it.
        prior_hello = getattr(client, "on_hello", None)

        def _on_hello(payload, prior=prior_hello):
            # Owner-identity convergence is part of the same channel hello
            # composition point as user-op catch-up.  It runs first so a
            # fresh/empty spoke adopts before this connect's drains, and so
            # a failing workspace hello hook can never suppress identity
            # convergence.  The helper itself is non-raising; the outer guard
            # protects the reader thread against integration mistakes.
            if local_role == "host":
                try:
                    converge_owner_hello(
                        payload, side="spoke", peer_device_id=peer, runtime=self)
                except Exception as exc:  # noqa: BLE001 - channel reader must survive
                    log.warning("spoke owner convergence failed: %s", exc)
            else:
                # ws_member/client links are guests or operator endpoints,
                # never owner-fleet peers — even a malformed/malicious hub
                # hello carrying owner fields cannot move this host's owner.
                log.debug(
                    "owner hello convergence skipped on non-host link role=%s",
                    local_role)
            if callable(prior):
                prior(payload)
            return [_try_drain(w) for w in _workers()]

        client.on_hello = _on_hello
        with self._lock:
            self._client_workers[client.hub_id] = workers
            self._clients[client.hub_id] = client
        for worker in workers:
            _try_drain(worker)
        return True

    def detach_client(self, hub_id: str) -> bool:
        with self._lock:
            client = self._clients.pop(hub_id, None)
            workers = self._client_workers.pop(hub_id, [])
        for worker in workers:
            try:
                worker.close()
            except Exception:  # noqa: BLE001
                pass
        if client is not None:
            try:
                client.stop()
            except Exception:  # noqa: BLE001
                pass
            return True
        return False

    def client_connected(self, hub_id: str) -> bool:
        with self._lock:
            return hub_id in self._clients

    # -- hub role --------------------------------------------------------

    def attach_hub(self, hub, users: dict, node_id: str) -> bool:
        """Attach user-frame hub handlers. False when the relay lacks them."""
        if not hub_supports_user_frames(hub):
            log.info("hub channel lacks user-frame API; hub-side user sync disabled")
            return False
        self._hub = hub
        self._hub_node = node_id
        with self._lock:
            self._user_lookup = dict(users or {})
        hub.set_user_op_handler(self._hub_user_op)
        hub.set_user_ack_handler(self._hub_user_ack)
        # Owner convergence rides the parallel host-control hello channel.
        # Feature-detect separately: minimal/older relay test doubles may
        # implement user frames without yet knowing upstream hello routing.
        set_hello = getattr(hub, "set_hello_handler", None)
        if callable(set_hello):
            set_hello(self._hub_owner_hello)
        return True

    def _hub_owner_hello(self, device_id: str, payload: dict) -> None:
        # agents-relay already fail-closes upstream hello routing to
        # role="host" devices.  Re-check here as defense in depth: app-level
        # convergence must remain safe with a minimal/older hub integration
        # or a test double that routes the frame without that gate.
        if _device_role(device_id) != "host":
            log.warning(
                "owner hello from non-host device %s ignored before convergence",
                device_id)
            return
        try:
            converge_owner_hello(
                payload, side="hub", peer_device_id=device_id, runtime=self)
        except Exception as exc:  # noqa: BLE001 - hub transport must survive policy errors
            log.warning("hub owner convergence failed for %s: %s", device_id, exc)

    def _hub_user_op(self, device_id: str, payload: dict) -> None:
        uid = str((payload or {}).get("user") or "")
        if not uid or not self._allows_user_device(uid, device_id):
            log.warning("user %s: dropping op from unauthorized device %s", uid or "-", device_id)
            return
        worker = self._hub_worker(device_id, uid)
        if worker is None:
            return
        try:
            worker.on_op(payload)
        except Exception as exc:  # noqa: BLE001
            log.warning("user %s: hub ingest from %s failed: %s", uid, device_id, exc)
            return
        self._drain_user_members(uid)

    def _hub_user_ack(self, device_id: str, payload: dict) -> None:
        uid = str((payload or {}).get("user") or "")
        if not uid or not self._allows_user_device(uid, device_id):
            return
        worker = self._hub_worker(device_id, uid)
        if worker is not None:
            worker.on_ack(payload)

    def _hub_worker(self, device_id: str, uid: str) -> UserSync | None:
        if not self._allows_user_device(uid, device_id):
            self._retire_hub_worker(uid, device_id)
            return None
        with self._lock:
            key = (uid, device_id)
            worker = self._hub_workers.get(key)
            if worker is not None:
                return worker
            row = (getattr(self, "_user_lookup", {}) or {}).get(uid)
            user = self._user_live(uid)
            user_dir = Path((row or {}).get("dir") or getattr(user, "dir", "") or "")
            if not user_dir:
                return None
            hub = self._hub
            worker = UserSync(
                uid,
                user_dir,
                self._hub_node or self.local_node(),
                device_id,
                lambda kind, p, dev=device_id: hub.publish(dev, kind, p),
                local_node=self.local_node(),
                book=self._book_for(user_dir),
                peer_node=_device_host(device_id),
            )
            self._hub_workers[key] = worker
        try:
            from . import oplog_auth

            publish = getattr(oplog_auth, "publish_fleet_keys", None)
            if callable(publish):
                with worker._db:
                    publish(worker.conn, ws_members=set(), node=worker.local_node)
        except Exception:  # noqa: BLE001 - trust-directory publication retries through sync upkeep
            log.debug("user %s: host-only fleet-key publication skipped", uid, exc_info=True)
        return worker

    def _retire_hub_worker(self, uid: str, device_id: str) -> None:
        with self._lock:
            worker = self._hub_workers.pop((uid, device_id), None)
        if worker is not None:
            try:
                worker.close()
            except Exception:  # noqa: BLE001
                pass

    def _drain_user_members(self, uid: str) -> None:
        user = self._user_live(uid)
        if user is None:
            return
        try:
            from agents_workspace import Host

            from .ownership import read_user_devices_with_machines, uid_v2_complete

            host = Host.from_env()
            rows = read_user_devices_with_machines(host, uid, transport_fallback=False)
            if uid_v2_complete(host):
                members = {row.get("device_id") for row in rows
                           if row.get("status") == "active" and row.get("device_id")}
            else:
                members = set(user.sync_hosts or ())
                members -= {row.get("device_id") for row in rows
                            if row.get("status") == "revoked"}
        except Exception:  # noqa: BLE001
            return
        hub = self._hub
        if hub is None:
            return
        try:
            connected = set(hub.connected_devices())
        except Exception:  # noqa: BLE001
            connected = set()
        for device_id in sorted(members):
            if device_id not in connected or not self._allows_user_device(uid, device_id):
                continue
            worker = self._hub_worker(device_id, uid)
            if worker is not None:
                _try_drain(worker)

    # -- projection/migration/tick ---------------------------------------

    def _project_user_once(self, uid: str, user_dir: Path) -> None:
        """Run file projections for this user dir.

        Persona and trace projection are workspace concepts and deliberately
        have no user-plane equivalent here. User rules, skills, and persona
        templates ride only this host-only L2 lane.
        """
        conn = None
        try:
            conn = _connect_db(Path(user_dir) / "store.db")
            from .migrate import project_memory, render_memory_projection
            from .store_domains import ensure_domains
            from .ufilesync import project_user_ufiles, render_user_ufiles

            ensure_domains(conn)
            project_memory(
                conn, Path(user_dir), node=self.local_node(), follow=True)
            project_user_ufiles(conn, Path(user_dir), node=self.local_node())
            try:
                from agents_workspace import Host

                from .ownership import project_main_client_record, project_user_specialist_records

                project_main_client_record(
                    Host.from_env(), Path(user_dir), uid, node=self.local_node())
                project_user_specialist_records(
                    Host.from_env(), Path(user_dir), uid, node=self.local_node())
            except Exception:  # noqa: BLE001 - specialist metadata projection is additive
                pass
            render_memory_projection(conn, Path(user_dir))
            render_user_ufiles(conn, Path(user_dir))
        except Exception as exc:  # noqa: BLE001 - retry on next tick
            log.warning("user %s: memory/ufile projection failed: %s", uid, exc)
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass

    def _adopt_legacy_once(self, uid: str, user_dir: Path) -> None:
        key = str(Path(user_dir).resolve())
        if key in self._migrated:
            return
        try:
            from agents_workspace import Host

            host = Host.from_env()
            from .notifsync import adopt_legacy_notif_prefs
            from .onboarding import adopt_legacy_progress

            adopt_legacy_progress(host, uid)
            adopt_legacy_notif_prefs(host=host, user_id=uid)
            self._migrated.add(key)
        except Exception as exc:  # noqa: BLE001 - retry next tick; never block sync
            log.debug("user %s: legacy user-plane adoption failed: %s", uid, exc)

    def _reconcile_client_users(self, desired: dict | None = None) -> None:
        if desired is None:
            desired = sync_users()
        with self._lock:
            clients = dict(self._clients)
            existing = {hid: list(rows) for hid, rows in self._client_workers.items()}
        for hub_id, client in clients.items():
            if not client_supports_user_frames(client):
                continue
            workers = existing.get(hub_id, [])
            have = {w.uid: w for w in workers}
            changed = False
            local_device = str(getattr(client, "device_id", "") or "")
            for uid in sorted(set(have) - set(desired)):
                worker = have.pop(uid)
                try:
                    worker.close()
                except Exception:  # noqa: BLE001
                    pass
                workers.remove(worker)
                changed = True
            for uid in sorted(set(have) & set(desired)):
                if self._user_allows_device(uid, local_device):
                    continue
                worker = have.pop(uid)
                try:
                    worker.close()
                except Exception:  # noqa: BLE001
                    pass
                workers.remove(worker)
                changed = True
            for uid, row in desired.items():
                if uid in have or not self._user_allows_device(uid, local_device):
                    continue
                worker = UserSync(
                    uid,
                    row["dir"],
                    client.device_id,
                    hub_id,
                    lambda kind, p, c=client: c.send(kind, p),
                    origin_only=True,
                    local_node=self.local_node(),
                    book=self._book_for(row["dir"]),
                )
                workers.append(worker)
                changed = True
            if changed:
                with self._lock:
                    self._client_workers[hub_id] = workers

    def _reconcile_hub_users(self, desired: dict | None = None) -> None:
        if self._hub is None:
            return
        if desired is None:
            desired = sync_users()
        with self._lock:
            self._user_lookup = desired
            keys = list(self._hub_workers)
        for uid, device_id in keys:
            if uid not in desired or not self._allows_user_device(uid, device_id):
                self._retire_hub_worker(uid, device_id)
        for uid in desired:
            self._drain_user_members(uid)

    def tick(self) -> None:
        desired = sync_users()
        self._reconcile_client_users(desired)
        for uid, row in desired.items():
            user_dir = Path(row["dir"])
            self._adopt_legacy_once(uid, user_dir)
            self._project_user_once(uid, user_dir)
        self._reconcile_hub_users(desired)
        with self._lock:
            workers = [w for rows in self._client_workers.values() for w in rows]
            workers.extend(self._hub_workers.values())
        if len(workers) > 1:
            with concurrent.futures.ThreadPoolExecutor(
                    max_workers=min(4, len(workers)),
                    thread_name_prefix="user-drain") as pool:
                list(pool.map(_try_drain, workers))
        else:
            for worker in workers:
                _try_drain(worker)

    def _run(self) -> None:
        while not self._stop.is_set():
            woke = self._dirty.wait(TICK_SEC)
            if self._stop.is_set():
                break
            if woke:
                self._dirty.clear()
                time.sleep(min(WAKE_DEBOUNCE_SEC, TICK_SEC))
                self._dirty.clear()
            try:
                self.tick()
            except Exception as exc:  # noqa: BLE001 - sync loop survives one bad worker
                log.warning("user sync tick failed: %s", exc)

    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(target=self._run, name="user-sync", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=2)
            self._thread = None
        with self._lock:
            workers = [w for rows in self._client_workers.values() for w in rows]
            workers.extend(self._hub_workers.values())
            self._client_workers.clear()
            self._hub_workers.clear()
            self._clients.clear()
        for worker in workers:
            try:
                worker.close()
            except Exception:  # noqa: BLE001
                pass


_RUNTIME = None


def _runtime():
    return _RUNTIME


def _get_runtime():
    return _RUNTIME


def _set_runtime(rt) -> None:
    global _RUNTIME
    _RUNTIME = rt

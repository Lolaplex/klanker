"""Presence/workshop stream projection: hydrators + relay-bus bridge.

Wave A5 (docs/plans/klanker-workshop.md §3): the ``presence`` and
``workshop`` stream topics carry derived — never invented — state.  The
baseline hydrator recomputes the aggregate from the seams klanker already
owns (channel links, device registry, lease book, host-rpc registry,
hub links); bus events (``device.connected``, ``device.disconnected``,
``device.presence``, ``lease.changed``, ``workspace.changed``,
``ws.announced``/``ws.revoked``, ``session.bound``) arrive as bounded
patch deltas that mutate the SAME shape the next hydration would emit —
incremental == recompute.

Cross-host liveness is a trigger, not a promise: a device that drops while
holding live run-lock leases emits ``presence.device.offline`` through the
kernel's trigger ingress (durable notification before ``accepted``), once
per (device, workspace) disconnect — the dedupe key keeps a flap storm
from drowning the operator.
"""
from __future__ import annotations

import logging
import queue
import threading
import time
from typing import Any

log = logging.getLogger("klanker.kernel.presence")

# relay-bus kinds -> projection routing
_PRESENCE_EVENTS = {"device.connected", "device.disconnected", "device.presence"}
_WORKSHOP_EVENTS = {"lease.changed", "workspace.changed", "ws.announced", "ws.revoked", "session.bound"}
# ``uistate.changed`` is emitted by wssync when an op batch lands state:*
# datoms on this host — the remote leg of the synced-store chrome lane.
_UISTATE_EVENTS = {"uistate.changed"}

_OFFLINE_TRIGGER = "presence.device.offline"


class PresenceProjector:
    def __init__(self, kernel) -> None:
        self._kernel = kernel
        self._bus_sub = None
        self._bus_thread: threading.Thread | None = None
        self.trigger_error_count = 0

    # --------------------------------------------------------------
    # stream hydrators (invoked under the hub lock at baseline time —
    # everything they read is local state, never the network)

    def snapshot(self) -> dict[str, Any]:
        from .. import workshop

        return workshop.presence_state(self._kernel.host, rpc_devices=self._kernel.host_rpc.devices())

    def workshop_snapshot(self) -> dict[str, Any]:
        from .. import workshop

        return workshop.workshop_state(
            self._kernel.host,
            workspace_limit=workshop.WORKSHOP_STATE_WORKSPACE_LIMIT,
            rpc_devices=self._kernel.host_rpc.devices(),
        )

    # --------------------------------------------------------------
    # event bridge

    def note_event(self, kind: str, payload: dict[str, Any], *, workspace: str = "") -> None:
        """Fold one relay-bus event into the topic projections.

        Each arm mutates hub state so the emitted patch delta and the next
        baseline agree — a delta is a deterministic slice of the same
        derive, not a parallel ledger.
        """
        if not isinstance(payload, dict):
            return
        did = str(payload.get("device_id") or payload.get("device") or "").strip()
        now = time.time()
        if kind in _PRESENCE_EVENTS:
            self._note_device_event(kind, did, payload, now)
        if kind in _WORKSHOP_EVENTS:
            self._note_workshop_event(kind, payload, workspace, now)
        if kind in _UISTATE_EVENTS:
            self._kernel.note_synced_state(workspace, payload.get("entries"))

    def _device_row_delta(self, did: str, **overrides) -> dict[str, Any]:
        """Recompute one device row through the same derivation the
        baseline uses, then apply the event's immediate overrides."""
        from .. import workshop

        row = workshop.device_row(
            did,
            ch=None,
            registry_row=workshop._registry_rows().get(did),
            self_id=str(self._kernel.host.host_id() or ""),
            self_label=str(self._kernel.host.host_label() or "").strip(),
            leases=workshop._leases_by_holder().get(did) or [],
            rpc_row=next(
                (r for r in self._kernel.host_rpc.devices() if str(r.get("device_id") or "") == did),
                None,
            ),
        )
        row.update(overrides)
        return row

    def _note_device_event(self, kind: str, did: str, payload: dict[str, Any], now: float) -> None:
        if not did:
            return
        overrides: dict[str, Any]
        if kind == "device.connected":
            overrides = {"online": True, "via": "channel", "status": "online", "stale": False, "last_seen": now}
        elif kind == "device.presence":
            overrides = {
                "status": str(payload.get("status") or "online"),
                "last_seen": float(payload.get("ts") or now),
                "stale": False,
                "online": True,
                "via": "channel",
            }
        else:  # device.disconnected
            overrides = {"online": False, "via": "none", "status": "offline", "stale": True}
        row = self._device_row_delta(did, **overrides)

        def mutate(state: dict[str, Any]) -> None:
            state.setdefault("devices", {})[did] = row
            state["as_of"] = round(now, 3)

        self._kernel.hub.publish_delta(
            "presence", "patch",
            {"kind": kind, "device_id": did, "row": row},
            mutate,
        )
        # stale rows on the workshop aggregate follow the same recompute
        def mutate_ws(state: dict[str, Any]) -> None:
            state.setdefault("devices", {})[did] = row
            for ws_row in (state.get("workspaces") or {}).values():
                for member in ws_row.get("members") or []:
                    if member.get("device_id") == did:
                        member.update(row)
                ws_row["offline_hosts"] = sorted(
                    m["device_id"] for m in (ws_row.get("members") or []) if not m.get("online")
                )
                ws_row["busy_hosts"] = sorted(
                    m["device_id"] for m in (ws_row.get("members") or []) if m.get("status") == "busy"
                )
            state["as_of"] = round(now, 3)

        self._kernel.hub.publish_delta(
            "workshop", "patch",
            {"kind": "device", "device_id": did, "row": row},
            mutate_ws,
        )
        if kind == "device.disconnected" or (kind == "device.presence" and row.get("status") == "offline"):
            self._maybe_offline_trigger(did, row)

    def _note_workshop_event(self, kind: str, payload: dict[str, Any], workspace: str, now: float) -> None:
        ws_id = str(payload.get("ws") or payload.get("workspace") or workspace or "").strip()
        delta: dict[str, Any] = {"kind": kind, "workspace_id": ws_id, "payload": dict(payload)}

        def mutate(state: dict[str, Any]) -> None:
            state["as_of"] = round(now, 3)
            ws_state = state.setdefault("workspaces", {})
            if kind == "ws.revoked":
                ws_state.pop(ws_id, None)
                return
            row = ws_state.get(ws_id)
            if row is None:
                return  # unknown ws: baseline recompute covers it
            if kind in ("workspace.changed", "ws.announced"):
                try:
                    ws = self._kernel.host.workspace(ws_id)
                    devices = state.get("devices") or {}
                    from .. import workshop

                    ws_state[ws_id] = workshop.workspace_row(ws, devices, map_limit=workshop.WORKSHOP_MAP_LIMIT)
                except Exception:  # noqa: BLE001 - ws gone between event and derive
                    ws_state.pop(ws_id, None)
                return
            if kind == "lease.changed":
                from .. import workshop

                row["leases"] = [
                    dict(r) for rows in workshop._leases_by_holder().values() for r in rows
                    if r.get("ws") == ws_id
                ]

        self._kernel.hub.publish_delta("workshop", "patch", delta, mutate)

    def _maybe_offline_trigger(self, did: str, row: dict[str, Any]) -> None:
        """Offline-with-live-leases is a trigger event — durable before
        accepted, never silently dropped (infrastructure signals only)."""
        leases = [dict(r) for r in (row.get("leases") or []) if r.get("holder") == did]
        if not leases:
            return
        for lease in leases:
            ws = str(lease.get("ws") or "")
            try:
                self._kernel.triggers.emit(
                    _OFFLINE_TRIGGER,
                    {
                        "device_id": did,
                        "workspace": ws,
                        "session": lease.get("session"),
                        "run_id": lease.get("run_id"),
                        "fence": lease.get("fence"),
                        "status": "offline",
                        "reason": "device dropped or went offline while holding a run-lock lease",
                    },
                    ws,
                    dedupe_key=f"presence.offline:{did}:{ws}:{lease.get('session')}",
                )
            except Exception:  # noqa: BLE001 - trigger ingress must never break the bridge
                self.trigger_error_count += 1
                log.warning("presence offline trigger failed for %s/%s", did, ws, exc_info=True)

    # --------------------------------------------------------------
    # relay-bus subscription (production wiring calls attach_bus once;
    # tests drive note_event directly)

    def attach_bus(self) -> None:
        if self._bus_sub is not None:
            return
        from agents_relay import events as relay_events

        self._bus_sub = relay_events.subscribe(tag=f"klanker-presence-{id(self):x}", include_global=True)
        self._bus_thread = threading.Thread(
            target=self._pump, name=f"klanker-presence-{id(self):x}", daemon=True
        )
        self._bus_thread.start()

    def _pump(self) -> None:
        sub = self._bus_sub
        while True:
            try:
                evt = sub.queue.get(timeout=1.0)
            except queue.Empty:
                if self._bus_sub is not sub:
                    return
                continue
            if evt is None or self._bus_sub is not sub:
                return
            try:
                self.note_event(str(evt.get("kind") or ""), evt.get("payload") or {}, workspace=str(evt.get("workspace") or ""))
            except Exception:  # noqa: BLE001 - a bad event must not kill the bridge
                log.warning("presence bridge dropped event %r", evt.get("kind"), exc_info=True)

    def close(self) -> None:
        sub, self._bus_sub = self._bus_sub, None
        if sub is not None:
            try:
                from agents_relay import events as relay_events

                relay_events.unsubscribe(sub)
            except Exception:  # noqa: BLE001
                try:
                    sub.queue.put_nowait(None)
                except Exception:  # noqa: BLE001
                    pass

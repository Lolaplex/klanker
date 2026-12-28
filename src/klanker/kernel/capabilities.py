"""Capability registry and deterministic resolver for abi/v1.

Implements the Rev 4 §10 registry model: providers declare capabilities with
rank and an optional declaration signature; resolution outcomes are exactly
``ok | missing | ambiguous | forbidden`` and multiple surviving candidates
are a picker, never a nondeterministic pick.  Identical capability
declarations dedupe; a same-id/different-shape declaration is a collision —
it is audit-logged and refused closed.  Workspace overrides (pins) beat
provider ranking and are persisted into the workspace ``local-ui`` state pile
by the dispatcher's pin-store adapter.
"""
from __future__ import annotations

import threading
from typing import Any, Callable

from .callers import grant_allowed, is_plugin
from .errors import VerbError
from .events import deepcopy_json

CapabilityInvoker = Callable[[dict[str, Any], dict[str, Any], dict[str, Any]], Any]
AuditSink = Callable[..., None]

# Provider-row keys that are registration metadata, never wire-visible
# resolver output.
_PRIVATE_ROW_KEYS = {"requires_grant", "plugin_requires_grant", "signature", "enabled", "workspace_id"}


class CapabilityRegistry:
    """Explicit provider registry.

    Providers are registered through kernel extension points.  Production wiring
    registers real core services; conformance wiring may register test providers
    without the shipped kernel hardcoding fixture names.
    """

    def __init__(self):
        self._lock = threading.RLock()
        self._entries: dict[str, list[dict[str, Any]]] = {}
        self._invokers: dict[str, CapabilityInvoker] = {}
        self._pins: dict[tuple[str, str], str] = {}
        # (workspace scope or None, capability id) -> declaration signature.
        # Two providers may serve the same capability only when they carry the
        # identical declaration shape; a same-id different-shape registration is
        # a collision and fails closed.
        self._signatures: dict[tuple[str | None, str], Any] = {}
        self._audit: AuditSink | None = None

    def set_audit(self, sink: AuditSink | None) -> None:
        """Attach the durable audit sink: ``fn(kind, workspace_id=..., **fields)``."""
        self._audit = sink

    def _record(self, kind: str, workspace_id: str | None, **fields: Any) -> None:
        sink = self._audit
        if sink is not None:
            sink(kind, workspace_id=workspace_id, **fields)

    def register(
        self,
        capability_id: str,
        *,
        provider_id: str,
        rank: int,
        origin: str,
        affordances: list[str],
        invoker: CapabilityInvoker,
        requires_grant: str | None = None,
        plugin_requires_grant: str | None = None,
        device_id: str | None = None,
        signature: Any = None,
        enabled: bool = True,
        workspace_id: str | None = None,
        tier: str | None = None,
        permissions: list[str] | None = None,
        contribution: str | None = None,
        match: dict[str, Any] | None = None,
    ) -> None:
        if not capability_id or not provider_id:
            raise ValueError("capability_id and provider_id are required")
        row: dict[str, Any] = {
            "provider_id": provider_id,
            "rank": int(rank),
            "origin": origin,
            "affordances": list(affordances),
        }
        if requires_grant:
            row["requires_grant"] = requires_grant
        if plugin_requires_grant:
            row["plugin_requires_grant"] = plugin_requires_grant
        if device_id:
            row["device_id"] = device_id
        if not enabled:
            row["enabled"] = False
        if workspace_id:
            row["workspace_id"] = workspace_id
        if tier:
            row["tier"] = tier
        if permissions:
            row["permissions"] = list(permissions)
        if contribution:
            row["contribution"] = contribution
        if match:
            row["match"] = deepcopy_json(match)
        if signature is not None:
            row["signature"] = deepcopy_json(signature)
        scope_key = (workspace_id, capability_id)
        with self._lock:
            if signature is not None:
                existing = self._signatures.get(scope_key)
                if existing is not None and existing != deepcopy_json(signature):
                    # Fail closed on same-id/different-shape; audit the refused
                    # declaration before raising.  The refusal itself never
                    # depends on the audit write succeeding.
                    try:
                        self._record(
                            "collision",
                            workspace_id,
                            capability_id=capability_id,
                            provider_id=provider_id,
                            reason="same capability id registered with a different declaration shape",
                        )
                    except Exception:  # noqa: BLE001 - refusal must not depend on audit
                        pass
                    raise VerbError(
                        "conflict",
                        "capability declaration collision: same id with different shape",
                        {"capability_id": capability_id, "provider_id": provider_id},
                    )
                self._signatures[scope_key] = deepcopy_json(signature)
            providers = self._entries.setdefault(capability_id, [])
            def same(p: dict[str, Any]) -> bool:
                return p["provider_id"] == provider_id and p.get("workspace_id") == workspace_id

            deduped = any(same(p) for p in providers)
            providers[:] = [p for p in providers if not same(p)]
            providers.append(row)
            self._invokers[provider_id] = invoker
        self._record(
            "register",
            workspace_id,
            capability_id=capability_id,
            provider_id=provider_id,
            origin=origin,
            outcome="deduped" if deduped else "registered",
        )

    def unregister_provider(self, provider_id: str, workspace_id: str | None = None) -> None:
        """Remove a provider, everywhere or in one workspace only."""

        def gone(row: dict[str, Any]) -> bool:
            return row["provider_id"] == provider_id and workspace_id in (None, row.get("workspace_id"))

        with self._lock:
            for capability_id in list(self._entries):
                removed = [p for p in self._entries[capability_id] if gone(p)]
                self._entries[capability_id] = [p for p in self._entries[capability_id] if not gone(p)]
                for row in removed:
                    scope_key = (row.get("workspace_id"), capability_id)
                    if not any(p.get("workspace_id") == row.get("workspace_id") for p in self._entries[capability_id]):
                        self._signatures.pop(scope_key, None)
                if not self._entries[capability_id]:
                    del self._entries[capability_id]
            if not any(p["provider_id"] == provider_id for rows in self._entries.values() for p in rows):
                self._invokers.pop(provider_id, None)
            for key, value in list(self._pins.items()):
                if value == provider_id and workspace_id in (None, key[0]):
                    del self._pins[key]

    def set_provider_enabled(self, provider_id: str, enabled: bool, workspace_id: str | None = None) -> None:
        with self._lock:
            for providers in self._entries.values():
                for provider in providers:
                    if provider["provider_id"] == provider_id and workspace_id in (None, provider.get("workspace_id")):
                        if enabled:
                            provider.pop("enabled", None)
                        else:
                            provider["enabled"] = False

    def declared_signature(self, capability_id: str, workspace_id: str | None = None) -> Any:
        with self._lock:
            return deepcopy_json(self._signatures.get((workspace_id, capability_id)))

    @staticmethod
    def _public_provider(provider: dict[str, Any]) -> dict[str, Any]:
        return {key: deepcopy_json(value) for key, value in provider.items() if key not in _PRIVATE_ROW_KEYS}

    def _visible(self, provider: dict[str, Any], workspace_id: str | None) -> bool:
        if provider.get("enabled") is False:
            return False
        scope = provider.get("workspace_id")
        return scope is None or workspace_id is None or scope == workspace_id

    def entries(self, workspace_id: str | None = None) -> dict[str, list[dict[str, Any]]]:
        with self._lock:
            snapshot = deepcopy_json(self._entries)
        if workspace_id is None:
            return snapshot
        return {
            capability_id: [p for p in providers if self._visible(p, workspace_id)]
            for capability_id, providers in snapshot.items()
            if any(self._visible(p, workspace_id) for p in providers)
        }

    def list(self, workspace_id: str | None = None) -> dict[str, Any]:
        entries = self.entries(workspace_id)
        return {
            "capabilities": [
                {
                    "id": capability_id,
                    "affordances": sorted({a for provider in providers for a in provider.get("affordances", [])}),
                    "providers": sorted(
                        [self._public_provider(provider) for provider in providers],
                        key=lambda row: (row["rank"], row["provider_id"]),
                    ),
                }
                for capability_id, providers in sorted(entries.items())
            ]
        }

    def resolve(self, params: dict[str, Any], caller: dict[str, Any], workspace_id: str) -> dict[str, Any]:
        capability_id = params.get("capability_id")
        entries = self.entries(workspace_id)
        providers = list(entries.get(capability_id, []))
        affordance = params.get("affordance")
        if affordance:
            providers = [p for p in providers if affordance in p.get("affordances", [])]
        device_id = params.get("device_id")
        if device_id:
            providers = [p for p in providers if p.get("device_id") == device_id]
        if not providers:
            return {"status": "missing", "reason": "no provider satisfies the capability/affordance"}
        accessible = []
        for provider in providers:
            if provider.get("requires_grant") and not grant_allowed(caller, provider["requires_grant"]):
                continue
            # ``plugin_requires_grant`` gates plugin caller classes only
            # (abi/v1 §9.6: plugins cannot invoke host capabilities without a
            # grant covering them); every other caller class is unaffected.
            if is_plugin(caller) and provider.get("plugin_requires_grant") and not grant_allowed(caller, provider["plugin_requires_grant"]):
                continue
            accessible.append(provider)
        if providers and not accessible:
            return {"status": "forbidden", "reason": "authenticated caller lacks the required provider grant"}
        providers = sorted(accessible, key=lambda row: (row["rank"], row["provider_id"]))
        with self._lock:
            pin = self._pins.get((workspace_id, capability_id))
        if pin:
            for provider in providers:
                if provider["provider_id"] == pin:
                    return {"status": "ok", "provider": self._public_provider(provider)}
        if len(providers) == 1:
            return {"status": "ok", "provider": self._public_provider(providers[0])}
        return {
            "status": "ambiguous",
            "candidates": [self._public_provider(provider) for provider in providers],
            "reason": "multiple providers and no workspace pin",
        }

    def invoke(self, provider_id: str, params: dict[str, Any], caller: dict[str, Any], scope: dict[str, Any]) -> Any:
        with self._lock:
            invoker = self._invokers.get(provider_id)
        if invoker is None:
            raise VerbError("missing_capability", "resolved provider has no registered invoker", {"provider_id": provider_id})
        return invoker(params, caller, scope)

    def reserved(self) -> set[str]:
        """Capability and grant names in use outside of plugins."""
        with self._lock:
            rows = [(cap, p) for cap, providers in self._entries.items() for p in providers if p.get("origin") != "plugin"]
        return {cap for cap, _ in rows} | {str(p.get("plugin_requires_grant") or "").removeprefix("cap:") for _, p in rows}

    def provider_ids(self, capability_id: str, workspace_id: str | None = None) -> set[str]:
        with self._lock:
            return {
                provider["provider_id"]
                for provider in self._entries.get(capability_id, [])
                if self._visible(provider, workspace_id)
            }

    # ------------------------------------------------------------------
    # workspace overrides (pins)

    def load_pins(self, workspace_id: str, pins: dict[str, str]) -> None:
        """Merge persisted workspace overrides into the live pin table."""
        with self._lock:
            for capability_id, provider_id in pins.items():
                if isinstance(capability_id, str) and isinstance(provider_id, str):
                    self._pins[(workspace_id, capability_id)] = provider_id

    def pins_for(self, workspace_id: str) -> dict[str, str]:
        with self._lock:
            return {
                capability_id: provider_id
                for (ws, capability_id), provider_id in self._pins.items()
                if ws == workspace_id
            }

    def pin(self, capability_id: str, provider_id: str, workspace_id: str) -> None:
        if provider_id not in self.provider_ids(capability_id, workspace_id):
            raise VerbError(
                "not_found",
                "cannot pin a provider that does not provide the capability",
                {"capability_id": capability_id, "provider_id": provider_id, "workspace_id": workspace_id},
            )
        with self._lock:
            self._pins[(workspace_id, capability_id)] = provider_id

    def unpin(self, capability_id: str, workspace_id: str) -> bool:
        with self._lock:
            return self._pins.pop((workspace_id, capability_id), None) is not None

"""Capability registry and deterministic resolver for abi/v1."""
from __future__ import annotations

import threading
from typing import Any, Callable

from .callers import grant_allowed
from .errors import VerbError
from .events import deepcopy_json

CapabilityInvoker = Callable[[dict[str, Any], dict[str, Any], dict[str, Any]], Any]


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
        device_id: str | None = None,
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
        if device_id:
            row["device_id"] = device_id
        with self._lock:
            providers = self._entries.setdefault(capability_id, [])
            providers[:] = [p for p in providers if p["provider_id"] != provider_id]
            providers.append(row)
            self._invokers[provider_id] = invoker

    def unregister_provider(self, provider_id: str) -> None:
        with self._lock:
            for capability_id in list(self._entries):
                self._entries[capability_id] = [p for p in self._entries[capability_id] if p["provider_id"] != provider_id]
                if not self._entries[capability_id]:
                    del self._entries[capability_id]
            self._invokers.pop(provider_id, None)
            for key, value in list(self._pins.items()):
                if value == provider_id:
                    del self._pins[key]

    @staticmethod
    def _public_provider(provider: dict[str, Any]) -> dict[str, Any]:
        return {key: deepcopy_json(value) for key, value in provider.items() if key != "requires_grant"}

    def entries(self) -> dict[str, list[dict[str, Any]]]:
        with self._lock:
            return deepcopy_json(self._entries)

    def list(self) -> dict[str, Any]:
        entries = self.entries()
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
        entries = self.entries()
        providers = list(entries.get(capability_id, []))
        affordance = params.get("affordance")
        if affordance:
            providers = [p for p in providers if affordance in p.get("affordances", [])]
        device_id = params.get("device_id")
        if device_id:
            providers = [p for p in providers if p.get("device_id") == device_id]
        if not providers:
            return {"status": "missing", "reason": "no provider satisfies the capability/affordance"}
        accessible = [
            provider
            for provider in providers
            if not provider.get("requires_grant") or grant_allowed(caller, provider["requires_grant"])
        ]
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

    def provider_ids(self, capability_id: str) -> set[str]:
        with self._lock:
            return {provider["provider_id"] for provider in self._entries.get(capability_id, [])}

    def pin(self, capability_id: str, provider_id: str, workspace_id: str) -> None:
        if provider_id not in self.provider_ids(capability_id):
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

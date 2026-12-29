"""Caller identity, classes, and grant attenuation for the abi/v1 kernel."""
from __future__ import annotations

from typing import Any

from .errors import VerbError

CALLER_CLASSES = frozenset({
    "operator-ui",
    "cli",
    "mcp-agent",
    "remote-device",
    "plugin-t1",
    "plugin-t2",
})

# Class ceilings are deliberately explicit.  A caller object may narrow its
# authority by naming fewer grants, but it may never widen beyond the ceiling
# of its class.  `ws:*` is workspace-scope authority used for remote-device
# attenuation; capability grants use the abi/v1 `cap:<name>` convention.
CLASS_CEILINGS: dict[str, frozenset[str]] = {
    "operator-ui": frozenset({"operator:control-plane", "state:synced-store", "ws:*"}),
    "cli": frozenset({"operator:control-plane", "state:synced-store", "ws:*"}),
    "mcp-agent": frozenset({"operator:control-plane", "state:synced-store", "ws:*"}),
    "remote-device": frozenset({"operator:control-plane", "state:synced-store", "ws:*"}),
    "plugin-t1": frozenset(),
    "plugin-t2": frozenset(),
}

PLUGIN_CLASSES = frozenset({"plugin-t1", "plugin-t2"})


def validate_caller(caller: Any) -> dict[str, Any]:
    if not isinstance(caller, dict):
        raise VerbError("invalid_request", "caller must be an object")
    if set(caller) - {"id", "class", "grants"}:
        raise VerbError("invalid_request", "caller contains unknown fields")
    caller_id = caller.get("id")
    caller_class = caller.get("class")
    grants = caller.get("grants")
    if not isinstance(caller_id, str) or not caller_id.strip():
        raise VerbError("invalid_request", "caller.id must be a non-empty string")
    if caller_class not in CALLER_CLASSES:
        raise VerbError("invalid_request", "caller.class is not a valid abi/v1 caller class")
    if not isinstance(grants, list) or any(not isinstance(item, str) for item in grants):
        raise VerbError("invalid_request", "caller.grants must be an array of strings")
    return {
        "id": caller_id.strip(),
        "class": caller_class,
        "grants": [str(item) for item in grants],
    }


def local_process_caller() -> dict[str, Any]:
    """Principal for a binding that is already inside the local control process.

    The kernel does not infer remote identity from ambient process state.  This
    value is the explicit principal of the in-process binding itself; HTTP and
    device transports always replace it with credential-derived identity.
    """
    return {
        "id": "cli:local-process",
        "class": "cli",
        "grants": ["operator:control-plane", "state:synced-store", "ws:*"],
    }


def _covered_by_ceiling(ceiling: frozenset[str], grant: str) -> bool:
    if grant in ceiling:
        return True
    return any(entry.endswith("*") and grant.startswith(entry[:-1]) for entry in ceiling)


def attenuate_caller(caller: dict[str, Any], *, server_mediated: bool = False) -> dict[str, Any]:
    """Apply the class ceiling to caller-asserted grants.

    ``*`` means the class's default ceiling, not every capability id that may
    be registered later.  Exact ``cap:<id>`` rows are preserved for every
    class because they represent server-side capability mediation; wire
    callers cannot assert them because the HTTP binding replaces the whole
    caller object before dispatch.  Server-mediated plugin callers derived by
    ``PluginManager.caller()`` (passed via ``transport_caller``) may also
    retain an explicit ``state:synced-store`` grant declared in the enabled
    plugin manifest; self-asserted envelope callers never can.
    """
    clean = validate_caller(caller)
    ceiling = CLASS_CEILINGS[clean["class"]]
    requested = set(clean["grants"])
    if "*" in requested:
        effective = set(ceiling)
    else:
        effective = {
            grant
            for grant in requested
            if _covered_by_ceiling(ceiling, grant)
            or grant.startswith("cap:")
            or (server_mediated and grant == "state:synced-store")
        }
        if "*" in ceiling:
            effective = set(requested)
    return {**clean, "grants": sorted(effective)}


def grant_allowed(caller: dict[str, Any], grant: str) -> bool:
    grants = set(caller.get("grants") or [])
    if "*" in grants or grant in grants:
        return True
    return any(entry.endswith("*") and grant.startswith(entry[:-1]) for entry in grants)


def workspace_allowed(caller: dict[str, Any], workspace_id: str) -> bool:
    """Remote-device workspace attenuation.

    Operator and local-process callers are already credential-derived (or the
    explicit principal of an in-process binding).  Remote devices are the one
    abi/v1 class with per-workspace fan-out, matching the relay ws_member
    precedent.  Non-device callers are not narrowed by this function.
    """
    if caller.get("class") != "remote-device":
        return True
    grants = set(caller.get("grants") or [])
    return "ws:*" in grants or f"ws:{workspace_id}" in grants


def is_plugin(caller: dict[str, Any]) -> bool:
    return caller.get("class") in PLUGIN_CLASSES

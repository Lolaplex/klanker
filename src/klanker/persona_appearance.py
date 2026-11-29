"""Let a persona manifest keep a chosen look.

agents-relay writes only a fixed field set. ``appearance`` is the saved
look (seed, hue, eye). Widening the set here makes ``create_persona``
keep the object in ``persona.json``. ``list_personas`` already returns
the whole file, so a relay that learned the field sends it back.

A relay that has not been widened drops the field. The shell keeps a
local copy keyed by persona id, so a rename still does not change the look.
"""

from __future__ import annotations


def allow_persona_appearance() -> bool:
    """Return true when the running relay will store ``appearance``."""
    try:
        from agents_relay import workspaces as ws
    except Exception:  # noqa: BLE001
        return False
    fields = set(ws.WS_PERSONA_FIELDS)
    if "appearance" in fields:
        return True
    ws.WS_PERSONA_FIELDS = frozenset(fields | {"appearance"})
    return "appearance" in ws.WS_PERSONA_FIELDS

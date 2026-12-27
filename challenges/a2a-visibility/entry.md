---
name: a2a-visibility
area: relay
needs: []
accept: with the dispatcher off, a message to an agent shows as waiting with the reason, not silently pending
surface: any
status: open
evidence: V
provenance: board klanker#395; doctor.py reports the opt-in as pass
---

# a2a-visibility

Agent messages stay pending forever while `KLANKER_A2A_DISPATCH` is not set. The doctor calls that a pass.

## Acceptance

Send one with the dispatcher off and look at interface and doctor.

## Notes

Routing telemetry from the same card exists.

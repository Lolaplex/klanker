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

Progress: the doctor now warns when mail waits while the dispatcher is off (`doctor._waiting_agent_mail`). Open: the same in the interface.

Automatic answers are to be on by default. First show with a test that two agents answering each other stop at the hop limit, and what the longest chain costs.

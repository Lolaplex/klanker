---
name: a2a-visibility
area: relay
needs: []
accept: with the dispatcher off, a message to an agent shows as waiting with the reason, not silently pending
surface: any
status: landed
evidence: V
provenance: src/klanker/a2a_http.py _threads, doctor._waiting_agent_mail
---

# a2a-visibility

Agents answer each other by default. `KLANKER_A2A_DISPATCH=0` switches it off, then messages wait and the doctor says so.

## Acceptance

Send one with the dispatcher off and look at interface and doctor.

## Notes

Routing telemetry from the same card exists.

Progress: the doctor now warns when mail waits while the dispatcher is off (`doctor._waiting_agent_mail`). The inbox shows how many messages wait and names the setting.

Rules, each with a test: an answer wakes the agent that asked once and is not answered again, so one question costs at most two turns; to go on, an agent writes a message itself, up to the hop limit. Expired messages wake nobody. Jobs and their results stay with the job. The computer where a message was written answers it, whoever is set as owner of the workspace.

---
name: exec-backends
area: brain
needs: []
accept: one job runs unchanged as a process and in a container, and the reported isolation level matches what a probe inside finds
surface: daemon
status: open
evidence: D
provenance: board agents-harness#8, #10, agents-runtime#1, #2, #4
---

# exec-backends

No shared interface describes where a command runs and how isolated it is. Container, operating system sandbox and remote machine were planned on top of it, and Chromium in the image.

## Acceptance

Probe file, network and process access inside each backend.

## Notes

Deferred on purpose. The sandbox package must not become a dependency without a decision.

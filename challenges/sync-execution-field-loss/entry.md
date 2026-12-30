---
name: sync-execution-field-loss
area: wire
needs: []
accept: a test with three servers names the step at which the hub loses the execution setting of a workspace or 50 runs keep it
surface: relay
status: open
evidence: C
provenance: seen once in the three-server check of 2026-12; not reproduced
---

# sync-execution-field-loss

In a check with three servers the hub once lost the `execution` setting of a
workspace. It was seen a single time and could not be repeated, so neither
cause nor frequency is known.

## Acceptance

A repeated three-server run that compares the setting on all devices after
every sync round. It either catches the loss, with the step that caused it,
or stays clean for 50 runs, and then this slot is waived.

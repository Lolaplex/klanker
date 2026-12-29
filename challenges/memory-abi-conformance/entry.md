---
name: memory-abi-conformance
area: brain
needs: []
accept: a second implementation can run the fixture and fail or pass like the first
surface: any
status: open
evidence: M
provenance: board agents-memory#9
---

# memory-abi-conformance

The memory layout is specified, but no fixture proves it.

## Acceptance

Tiny vault with expected paths and a search and delete roundtrip.

## Notes

The other cards of that review (mutability, rejected values, write lock) are done in agents-memory.

Reopened 2026-12-29: Only `agents-memory`'s own reference runner (`abi_check.py`) has ever run fixture 010; no second implementation exists or was demonstrated passing/failing like the first.

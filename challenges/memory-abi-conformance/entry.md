---
name: memory-abi-conformance
area: brain
needs: []
accept: a second implementation can run the fixture and fail or pass like the first
surface: any
status: landed
evidence: M
provenance: board agents-memory#9
---

# memory-abi-conformance

The memory layout is specified, but no fixture proves it.

## Acceptance

Tiny vault with expected paths and a search and delete roundtrip.

## Notes

The other cards of that review (mutability, rejected values, write lock) are done in agents-memory.

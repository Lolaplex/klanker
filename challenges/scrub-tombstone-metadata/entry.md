---
name: scrub-tombstone-metadata
area: cli
needs: []
accept: python -m pytest -q tests/test_tombstone_privacy.py
surface: any
status: open
evidence: D
provenance: user-plane QA finding 15 (agents-store)
---

# scrub-tombstone-metadata

`agents_store.scrub` tombstones are documented as PII-free, but they
carry the entity id — for memory that is a path-derived slug like
`mem:notes/finance/...`. After physical redaction the plaintext
content is gone, yet the private path NAME persists in the op-log
forever and replicates to every peer. File names are themselves
sensitive metadata (people name files after employers, illnesses,
contracts). This is acceptable for the user-split use case (the
paths existed in the log before) but too weak for GDPR-flavoured
redaction claims. The gap: either scoped honesty — documentation
downgrades the claim to "content-free, not metadata-free" — or a
hashed/non-deterministic tombstone id scheme with a host-local
mapping. agents-store lives outside this repo; the card tracks the
klanker-side exposure either way.

## Acceptance

`tests/test_tombstone_privacy.py` proves whichever contract is
chosen: no path-derived substring of a scrubbed memory entity
survives in the replicated tombstone set, or the documented contract
explicitly scopes the guarantee and a test pins the documented shape.

## Notes

Non-deterministic entity ids would break projection addressing —
the mapping problem is real, not cosmetic. Decision belongs with the
memory-as-retrieval-engine rethink (agents-memory branch work) since
that redesigns what an entity id even is.

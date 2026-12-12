---
name: store-oplog-scrub-redelivery-defects
area: wire
needs: []
accept: python -m pytest -q (agents-store) — new failing-then-passing tests for D1/D2 orderings
surface: any
status: landed
evidence: M
provenance: read-only audit agents-store@7ef6d377 + maintainer decision 2026-12-11
---

# store-oplog-scrub-redelivery-defects

Two confirmed data-loss-class defects in the agents-store ingest/scrub
substrate that everything else (workspace sync, user sync, migrations)
builds on. Maintainer-ruled: fix before any new lane work.

**D1 — attr/value scrub is order-dependent and non-convergent.**
Entity scrubs write a durable `scrubbed(e,hlc)` tombstone; attr/value
scrubs do NOT. `_ingest_scrub` (agents-store `src/agents_store/ingest.py:201-217`)
deletes currently matching rows then writes the scrub tx — no persistent
attr tombstone. `_ingest_datoms` checks tombstones by entity only
(`ingest.py:239,282-285`). Result: order W→S removes the value, order
S→W lets it land — even below cutoff, because origin dedupe returns
before reprocessing (`ingest.py:152-158`) and redelivery can never repair.
Additionally `scrub_datoms` emits no scrub tx at all when zero local rows
matched (`scrub.py:229-241`), so a scrub applied before the data arrives
never propagates. The two-host gate does not falsify this because it only
ever exercises write-before-scrub same-origin ordering
(`klanker/scripts/gate-two-host.py:1129-1158`). Privacy angle: the
replicated value hash is unsalted `sha256(v)[:12]` (`scrub.py:103-105`) —
review low-entropy reversibility, and check whether refusal payloads
retain scrubbed plaintext (entity scrub redacts them, attr scrub does not
obviously).

**D2 — partially/fully refused ops black-hole on redelivery.**
Ingest inserts the origin tx row BEFORE per-datom validation
(`ingest.py:268-272`). Unknown/non-syncable/malformed datoms become
refusal rows. First delivery: klanker deliberately does not ack
(`klanker/src/klanker/wssync.py:1100-1106`). Redelivery: origin tx
already exists → ingest returns early reporting dupes → batch looks
fully handled → ack advances → unknown datoms NEVER apply even after
schema catch-up. This directly contradicts the opdist contract
(`agents-sync/src/agents_sync/opdist.py:655-657`: fully refused ops stay
unseen so redelivery can succeed after schema catch-up). Turns schema
rollout skew into silent permanent data loss after exactly one retry.

## Acceptance

New agents-store tests, each first failing on dev then passing:
- cross-origin order write→scrub AND scrub→write both converge to absent
- attr scrub with zero local matches still emits a propagating scrub tx
- redelivery after scrub cannot resurrect
- unknown-attr op → no ack → schema upgrade → redelivery applies the datoms
- partial valid/invalid op: valid datoms apply, invalid retry or are
  dead-lettered per the chosen ruling
The ruling itself (persistent attr tombstones vs scoped-down scrub; atomic
pre-validation vs dead-letter queue) is part of the work — defend the
choice in the commit, follow the fail-closed direction wherever ambiguous.

## Notes

Repo is agents-store, not klanker — card lives here because the board
tracks suite-wide work. klanker-side ack logic (wssync.py) may need a
matching adjustment depending on the D2 ruling. D3 (compaction scaffolding
dead) and D4 (schema evolution manual/brittle — caused the real
`session:deleted` resurrection regression) are related but OUT OF SCOPE
for this card; consider follow-up cards if the fixes touch the same
machinery.

---
name: explore-store-integration
area: docs
needs: []
accept: docs/research/store-integration.md landed + maintainer review
surface: any
status: landed
evidence: D
provenance: maintainer question 2026-12-11 — does store duplicate sync, where does store embed cleanly
---

# explore-store-integration

EXPLORATION CARD — research and design output, not implementation.
The maintainer's framing: agents-store and agents-sync were developed
at the same time and may overlap into pointlessness — OR store is a
genuinely useful general storage layer that should be embedded more
deeply and cleanly. Don't judge by what it is today; judge by what it
should become. Deliverable: `docs/research/store-integration.md`
answering the questions below with evidence, ending in a concrete
recommendation the maintainer can veto.

## Established facts (from the 2026-12-11 read-only audit — do not re-litigate)

- Layering today: agents-store = datom semantics (schema, HLC,
  v_current, scrub, ingest); agents-sync = transport envelopes +
  ack/peerbook; agents-relay = channels/auth; klanker = topology +
  projections. They are layers, not duplicates — but the boundaries
  are blurry in practice (klanker implements half the projection
  semantics itself).
- Production-discovered pattern: "project in, union out, never write
  back" — files stay the write surface, datoms are the sync/query
  replica. Store-as-canonical is NOT the production architecture and
  the audit recommends keeping it that way for human-authored content.
- Store is alpha (0.0.1): mediator/wrapper/certification machinery is
  POC-grade; LWW-per-attr; no compaction; schema evolution manual.
- Confirmed defects D1/D2 tracked in
  `store-oplog-scrub-redelivery-defects` (dependency for everything).

## Questions the research must answer

1. **Overlap verdict:** what does agents-sync do that store doesn't,
  and vice versa — precise boundary map. Is there real duplication
  (e.g. both implement ordering/dedupe notions?) or clean layering?
   Would merging them into one package reduce or increase clarity?
2. **Where store embedding pays off:** candidates found by audit —
   calendar-as-store-native (POC exists: Radicale plugin vertical
   slice, A1-A11 in lab), records domain (append-only events/tasks/
   notes), pane/HTML rendering, persona/inbox structured state.
   Which of these are real product value vs POC theater?
3. **The canonical-vs-replica ruling per data class:** human documents
   (files win), small structured control state (store native?),
   calendar events (store native behind CalDAV?), semi-structured
   records. Produce the decision matrix.
4. **What store needs to become production-serious** (ordered):
   D1/D2 fixes, schema negotiation/versioning, compaction or honest
   full-history contract, delete-semantics unification, frame signing
   (cross-ref wave-35 wire crypto cards), per-attr ACLs.
5. **The mediation/wrapper/mediator layer:** keep investing or
   amputate? Evidence says POC-only with hard unresolved problems
   (file merge is backlog). Honest cost-benefit.

## Acceptance

`docs/research/store-integration.md` exists, cites file:line evidence
for every load-bearing claim, answers all five questions, and ends
with a concrete go/no-go/phased recommendation per integration
candidate. Presented to maintainer before any implementation cards
spawn from it.

## Notes

Read the existing audit outputs first — the exploration that produced
this card already did deep read-only analysis of agents-store;
redoing it wastes the effort. Build on it. The maintainer explicitly
wants synergy-maximal thinking across the suite repos now, not
per-repo purity.
EOF
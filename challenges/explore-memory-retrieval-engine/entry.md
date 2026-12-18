---
name: explore-memory-retrieval-engine
area: brain
needs: [memory-index-plane-ownership]
accept: docs/research/memory-retrieval-direction.md landed + maintainer review
surface: any
status: landed
evidence: D
provenance: maintainer direction 2026-12-11 — evolve memory toward retrieval engine, explore what it takes
---

# explore-memory-retrieval-engine

EXPLORATION CARD — research/design output, not implementation.
Maintainer direction: agents-memory should evolve toward a retrieval
engine over sources (less "the markdown store itself", more "the
thing that finds knowledge wherever it lives"). The maintainer asks
explicitly: what would it take to get there, which parts of current
agents-memory fall away or get replaced, how does it integrate with
agents-store and the wider stack. Deliverable:
`docs/research/memory-retrieval-direction.md`.

## Established facts (from the branch audit — do not re-litigate)

- `origin/new-hybrid-memory-store` (agents-memory, Nov 21) is a small
  stale experiment: ~`stores/` package (Store protocol, fan-out, RRF
  merge), no MCP/CLI wiring, no user-plane awareness, store-collision
  bugs, unbounded trace scans. Salvage the protocol idea, not the
  branch.
- The measured agents-bench "hybrid" (1.000 hit / .982 MRR) is a
  DIFFERENT thing — tree/manifest index over append-only dialogue
  corpus, verbatim-marker probe ceiling, 138MB index cost. Not yet
  proven for natural queries.
- Current production truth: markdown files are the write surface;
  klanker projects them to `mem:*` datoms for replication;
  `memory/projection/` materializes remote memory back to files.
  agents-store is the replication substrate for memory, NOT a third
  independent memory corpus — treating it as one duplicates facts.
- Privacy planes are load-bearing: user/workspace/project scopes with
  zero-exception shared-workspace exclusion.
- The current `search_memory` facade works and is the contract agents
  know. Decision 002 in agents-memory already says agents must not
  pick between multiple search tools.

## Questions the research must answer

1. What is the target architecture: which sources become first-class
   (user memory, ws memory, project memory, repo docs, traces,
   synced projections, onboarding/profile, maybe calendar)?
2. What replaces what: does the FTS5 index become per-plane
   disposable caches? Does exact-scan survive? Does fan-out hide
   behind `search_memory` (maintainer-consistent) or get exposed?
3. Dedupe/identity model across file ↔ datom ↔ projection — the
   canonical-identity question (audit: RRF keys must carry store +
   canonical entity, provenance merges not first-hit-wins).
4. Write path: unchanged (markdown files + scope routing) or does the
   retrieval model change what "writing memory" means? (Hint: audit
   says writes should NOT change — retrieval is read-side evolution.
   Verify or refute.)
5. What falls away: `.agents/memory` per-repo mechanism (the Nov-21
   frag declared it dead but everything still uses it — contradiction
   unresolved), the stale history-design doc, the deprecated Plane-1
   file sync for memory.
6. Index/perf: is per-plane FTS5 enough, or does the traces/large-log
   class need the bench hybrid tree? When is the bench port justified
   (probe ceiling caveat)?
7. Migration path: what breaks for existing users, what the staged
   rollout looks like.

## Acceptance

`docs/research/memory-retrieval-direction.md` answers all seven with
evidence citations, includes an explicit replace/keep/remove table
for current agents-memory components, and a phased implementation
proposal small enough to card. Maintainer reviews before execution
cards are written.

## Notes

Depends on `memory-index-plane-ownership` because the index-location
repair establishes the plane-correct cache discipline any retrieval
design must respect. Cross-read `explore-store-integration` output if
it exists — the store-canonical question overlaps.
EOF
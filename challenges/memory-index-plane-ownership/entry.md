---
name: memory-index-plane-ownership
area: brain
needs: []
accept: python -m pytest -q (agents-memory) — plane index + projection-dedupe tests
surface: any
status: landed
evidence: M
provenance: retrieval-branch audit 2026-12-11 — maintainer approved immediate fix
---

# memory-index-plane-ownership

Two confirmed bugs in agents-memory dev that degrade search on every
split host TODAY (independent of any retrieval-engine future).

**Bug 1 — index location/plane mismatch.** `MemoryStore.index_dir` is
`<ws>/memory/.index` (`src/agents_memory/store.py:298-303`) and
`rebuild_index()` writes there by default (`index.py:159-163`) — but
`rebuild_index()` SCANS user-plane memory (`index.py:168-189` reads
USER_MEMORY) while `search_memory()` looks for the index under
`USER_MEMORY/.index` (`store.py:2982-2987`). On split solo hosts: user
memory gets indexed into the workspace tree, search looks in the user
tree, finds nothing, FTS fill silently disappears. Worse: one shared
index covering both planes is a privacy hazard in EITHER direction
(private user content indexed inside a shared workspace tree, or
workspace content inside the user plane).

**Bug 2 — projection duplicates in search.** klanker's sync materializes
remote memory as generated files under `memory/projection/` (marker
`<!-- generated from store.db -->`). agents-memory has zero awareness:
exact scan excludes only `mirror` (`store.py:2704-2713`), the FTS index
excludes only `.index`/`export` (`index.py:168-172`). Result: duplicated
or projection-derived hits. Do NOT fix by hiding projection entirely —
it is currently the ONLY path through which synced remote memory becomes
visible to file-based readers. Correct fix: dedupe by canonical identity
(source file beats projection copy of same entity), or model projection
explicitly with lower authority.

## Acceptance

- plane-specific disposable indexes: user-memory index inside the user
  plane, workspace-memory index inside the workspace — never mixed;
  shared/multi-member workspaces must never even build a user index there
- `search_memory` finds user memory through its index on a split host
  (byte-exact `ws.env()` regression test, same style as the
  env-precedence tests)
- projection copies never produce a duplicate hit when the source entity
  is present; synced entities still surface when only the projection
  exists locally
- full agents-memory suite green

## Notes

Repo is agents-memory. This is the minimal repair, NOT the
retrieval-engine redesign — see `explore-memo

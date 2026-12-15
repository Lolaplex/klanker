# Memory retrieval direction

Status: architecture decision record for the shipped Lolaplex retrieval engine.
Ground truth pinned during Phase 6: `agents-memory` implements the lanes in
`src/agents_memory/index.py`, `src/agents_memory/store.py`, and
`src/agents_memory/stores/*`; the quantitative rationale is
`agents-memory/docs/research/vector-lane-design.md`.

## Decision

Memory retrieval is a **plane-pure, two-level reciprocal-rank-fusion system**,
not a vector database service and not a cloud retrieval product.

1. **Canonical bytes stay canonical.** Markdown memory files remain the source
   of truth. FTS5 indexes, TF-IDF caches, and embedding vectors are disposable
   derived state inside the plane that owns the source bytes.
2. **One adapter seam behind `search_memory`.** Every non-memory source is a
   plane-aware `SourceAdapter` (`agents_memory.stores.base`) with `name`,
   `kind`, `plane`, `project`, `search()`, and `status()`. Automatic adapters
   cover `workspace-traces`, `workspace-docs`, and one
   `project-repo-docs/<slug>` adapter per registered project checkout;
   configured stores use the same seam.
3. **Level 1: intra-memory fusion.** Exact substring hits keep priority. For
   ranked semantic fill, each memory plane independently combines:
   - SQLite FTS5 BM25 term/phrase retrieval;
   - always-on stdlib word plus character-ngram TF-IDF cosine;
   - optional dense vectors from `agents_memory.embeddings` when
     `AGENTS_MEMORY_EMBED_PROVIDER=local-http|fastembed`.

   Those lanes are fused by **canonical entity key** with file-level RRF
   (`k=60`). The canonical key is essential: source documents and generated
   projection copies are the same logical memory entity, while unrelated FTS,
   TF-IDF, and dense rows for the same file must accumulate rank instead of
   splitting into separate identities.
4. **Level 2: cross-source fusion.** The unified memory ranking is then fused
   with legally visible source-adapter rankings by `stores/search.py::rrf_merge`.
   That merge deliberately keys by `(store, hit identity)` because external
   coordinate systems are incompatible. It must not be reused for the three
   intra-memory lanes.
5. **Isolation is a hard visibility rule, not a ranking tweak.** Scope and
   project tokens decide which planes may be opened before search starts:
   user, workspace, project, or the legal default union. Shared-workspace
   turns never open inactive user planes; project adapters are bound to
   registered project slugs; user-plane sources participate only when the
   actor-plane rules make the user plane legally visible.
6. **Dense retrieval is optional and local-first.** `off` remains a complete
   supported configuration. `local-http` targets a local OpenAI-compatible
   embeddings endpoint; `fastembed` uses a local ONNX runtime. Non-loopback
   remote embedding export requires explicit host opt-in
   (`AGENTS_MEMORY_EMBED_ALLOW_REMOTE=1`). `semantic=True` without a configured
   provider fails loud; configured-but-unavailable dense lanes degrade to the
   lexical lanes with a loud warning rather than pretending vectors ran.

## Why not a vector database

The measured corpus is small enough that a plane-local SQLite table of
unit-normalized float32 blobs plus brute-force cosine search is sufficient:
`vector-lane-design.md` measures roughly 724 KB for 350 documents, about
2 MB at 1,000 documents, and pure-stdlib scans under tens of milliseconds at
that scale. Introducing Qdrant/Chroma/FAISS/sqlite-vec would add a daemon or
native dependency, create another lifecycle failure mode, and still not solve
the actual recall problem by itself.

Embeddings also must never enter the op log. They are high-churn derived
binary state and can be rebuilt from replicated markdown on each host. This
keeps full-history catchup small and lets capable hosts run dense retrieval
while lightweight hosts remain correct on FTS5 + TF-IDF.

## Benchmark rationale

The vector-lane probe (`agents-memory/scripts/vector_probe.py`, 350 notes and
80 deterministic exact/split/morphology/paraphrase/cross-lingual queries)
showed:

- exact pre-index scan: Recall@20 `0.1875`, MRR `0.1875`;
- FTS5: Recall@20 `0.6125`, MRR `0.5522`;
- FTS5 + stdlib TF-IDF RRF: Recall@20 `0.7250`, MRR `0.5973`.

That same probe exposed the lexical ceiling: paraphrase recall stalled at
`0.3000` and cross-lingual recall at `0.5333`. Dense multilingual vectors are
therefore justified empirically, but only as an optional third lane fused with
the always-available lexical lanes — not as a replacement for them.

## Operational consequences

- Indexes and vector caches may be deleted; correctness is recovered by
  rebuilding from canonical markdown.
- A corrupt FTS database is rebuilt once, loudly, in the owning plane.
- Adapter failures are reported and the memory lane still answers; an adapter
  error never becomes silent cross-plane access.
- `search_memory` remains the single query choke point where visibility,
  canonicalization, lane fusion, and cross-source fusion are enforced.

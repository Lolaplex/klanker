# agents-store / agents-sync integration decision

> **TL;DR: Do not merge `agents-store` and `agents-sync`. The highest-value move is a small, versioned `agents-oplog-spec` module — envelope versions, canonical serialization, HLC shape/minting, origin/actor grammar, dedupe/ack rules, scrub encoding, and synced-attr manifests — consumed by both repos, then use it to implement signed and capability-checked op frames before any deeper store-canonical embedding.**

Exploration for board card klanker#279. Analysis authored 2026-12-12 by an
external research agent, maintainer-accepted and committed verbatim.

## Evidence base

Static, read-only inspection of clean working trees:

- `klanker` `326a0256e39fd9cc5308a93f455bff2972c806b9`
- `agents-store` `08536db1774f692b6af73c8f63c8c27ba4963fff`
- `agents-sync` `22b1d16250e064ef571a8f7dc52ec6e8aaf5afce`
- `agents-relay` `27e1d4f128a9760077715340aea31366ad3a81e2`

No repository files were changed. Test suites were not re-run; this is code/doc analysis, not a fresh performance or correctness measurement.

---

## 1. Boundary map

| Concern | `agents-store` owns | `agents-sync` owns | `klanker` owns | Duplication verdict |
|---|---|---|---|---|
| Durable semantic truth | SQLite schema, append-only `tx`/`datom`, origin uniqueness, `v_current`, scrub tombstones (`agents-store/src/agents_store/schema.sql:17-64`, `:75-99`) | Nothing durable about datom semantics | Chooses which local domains enter the store | **Clean layering.** Store is authoritative. |
| Ordering | HLC shape, total order, drift clamp (`agents-store/src/agents_store/hlc.py:1-17`, `:71-102`); ingest rejects malformed/far-future HLCs (`agents-store/src/agents_store/ingest.py:150-163`) | Treats `hlc` mostly as an opaque string and validates only that it is a string (`agents-sync/src/agents_sync/opdist.py:620-624`) | Projection writers mint their own fresh ordering keys | **Mostly clean, but HLC minting has leaked into klanker/relay helpers.** |
| Durable dedupe | `(origin_actor, origin_seq)` unique index (`agents-store/src/agents_store/schema.sql:24-29`); ingest dedupe/reprocessing (`agents-store/src/agents_store/ingest.py:169-195`) | `(actor, seq)` wire identity (`agents-sync/src/agents_sync/opdist.py:22-23`) | Uses both correctly | **Intentional defense in depth, not harmful duplication.** |
| Hot-path redelivery suppression | Store remains authoritative | `BoundedSeen` is explicitly only an in-memory short-circuit (`agents-sync/src/agents_sync/opdist.py:246-249`) | Instantiates one per worker | **Clean layering.** |
| Delivery cursors/retry | `ops_since()` produces the tail (`agents-store/src/agents_store/ingest.py:397-427`) | `PeerBook` ack floor; optimistic cursor never advances delivery (`agents-sync/src/agents_sync/opdist.py:319-326`, `:501-506`) | Calls `deliver`, withholds ack on refusal (`klanker/src/klanker/wssync.py:1402-1408`) | **Clean layering.** |
| Wire envelope shape | None; `ops_since` returns local row dicts | v1 datom envelope and v2 event envelope (`agents-sync/src/agents_sync/opdist.py:10-28`, `:85-104`) | Adds `ws` or `user` routing keys | **Contract is implicit and drifting; needs a spec module.** |
| Echo/origin filtering | `origin_only` + `local_origins` SQL filtering (`agents-store/src/agents_store/ingest.py:412-448`) | Reimplements authoritative in-memory filtering (`agents-sync/src/agents_sync/opdist.py:512-532`, `:559-570`) | Computes local/peer projection prefixes | **Real but small duplication.** |
| Attr vocabulary | `attr` table validates name/type/cardinality (`agents-store/src/agents_store/schema.sql:9-15`) | Opaque | `ensure_domains()` registers the production attr set (`klanker/src/klanker/store_domains.py:1-8`, `:170-179`) | **No negotiation/versioning; schema is klanker-local convention.** |
| Projection semantics | Store is domain-neutral | Transport is domain-neutral | Owns msgs/ufiles/inbox/artifact/state projections | **Correct ownership in principle, but implementation is sprawling.** |
| Read unions/direct overlay writes | None | None | Some in klanker; substantial inbox/session/persona union logic also lives in `agents-relay` (`agents-relay/src/agents_relay/inboxsync.py:1-15`, `agents-relay/src/agents_relay/storeproj.py:1-19`) | **Real architectural duplication/sprawl — worse than store/sync overlap.** |
| Hub transport | None | None | Hub-side `WsSync` ingests and fans out (`klanker/src/klanker/wssync.py:2129-2149`) | Relay transport treats op payloads as opaque (`agents-relay/src/agents_relay/channel.py:10-13`), but the deployed klanker hub is still a trusted semantic replica. |
| Large payload bytes | Metadata datoms only | Op transport only | Blob lane verifies digests and fetches lazily (`klanker/src/klanker/blobfetch.py:1-16`) | **Correct split.** |
| End-to-end security | Ingest validates shape/type/scrub target, but not author authorization (`agents-store/src/agents_store/ingest.py:36-41`) | No signatures | Membership ACL only | **Major gap, not duplication.** |

---

## 2. Answers to questions 1–7

### Q1. Overlap verdict: clean layers, but the contract is under-specified

**Verdict: do not merge the packages.**

`agents-sync` explicitly states the correct boundary: it delivers; `agents-store` decides. The wire layer does not import the store and hands received envelopes to a caller-supplied ingest callback (`agents-sync/src/agents_sync/opdist.py:1-8`). The store states the converse: remote ingest owns semantics while the distributor owns delivery (`agents-store/src/agents_store/ingest.py:1-6`).

The apparent ordering/dedupe duplication is mostly intentional redundancy:

- `BoundedSeen` is only a volatile hot-path ring; durable truth remains the store origin index (`agents-sync/src/agents_sync/opdist.py:246-249`).
- `PeerBook` is a delivery cursor book, not a semantic conflict resolver (`agents-sync/src/agents_sync/opdist.py:319-326`).
- `v_current` is semantic conflict resolution by max `ord` (`agents-store/src/agents_store/schema.sql:50-64`).

There are, however, three real duplication/drift points:

1. **Origin/echo filtering exists in both layers.** `ops_since` implements `origin_only`/`local_origins` filtering (`agents-store/src/agents_store/ingest.py:412-448`), while `opdist.deliver` repeats the decision in memory and calls itself authoritative (`agents-sync/src/agents_sync/opdist.py:512-532`, `:559-570`). Worse, `_since_kwargs` uses feature detection to paper over callable differences (`agents-sync/src/agents_sync/opdist.py:447-474`) — exactly the kind of implicit-contract drift a versioned spec should remove.

2. **HLC/origin helper logic escaped the store.** Klanker has `next_seq`, actor-prefix conventions, and `_fresh_ord` (`klanker/src/klanker/msgsync.py:84-118`, `:169-208`). Relay independently copies `_next_seq` and `_fresh_ord` (`agents-relay/src/agents_relay/storeproj.py:578-596`). The implementations are already not textually identical: klanker seeds only over `HLC_GLOB` (`klanker/src/klanker/msgsync.py:192-204`); relay scans unfiltered `MAX(ord)` (`agents-relay/src/agents_relay/storeproj.py:587-596`).

3. **Actor conventions are implicit.** Klanker defines local projection actor kinds `proj/import/bind/notif/map/board/state` (`klanker/src/klanker/msgsync.py:84-97`). Relay knows that `proj@` drains upstream but `relay@` does not (`agents-relay/src/agents_relay/storeproj.py:638-647`), yet `tombstone_session` still mints `relay@<node>:<session>` (`agents-relay/src/agents_relay/storeproj.py:599-621`). Whether that is a live replication bug depends on where the write occurs and is **unmeasured**; the inconsistency itself is evidence that the actor contract should not live in comments.

Merging the packages would increase coupling, not clarity:

- `opdist` now also carries v2 typed trace events, which are not store datoms (`agents-sync/src/agents_sync/opdist.py:25-28`); forcing every transport user through a store package would be the wrong shape.
- The store is useful embedded locally — records, Radicale, panes — without any network transport.
- The correct seam is narrow and already mostly respected. What is missing is a versioned contract at that seam.

Plane 1 file-bundle sync is explicitly legacy/deprecating (`agents-sync/AGENTS.md:5-8`; `klanker/docs/ARCHITECTURE.md:162-165`). A measured grep of `klanker/src` found no imports of `agents_sync.bundle`, `merge`, `tombstones`, `client`, or `server`. Its merge logic is not a hidden solution to file merging either: it is two-way bullet-union/LWW, not base/ours/theirs (`agents-sync/src/agents_sync/merge.py:20-63`, `:134-137`). Mine it for ideas if useful, but do not make it part of the forward architecture.

---

### Q2. Where deeper store embedding pays off

#### Proven already: small machine-generated control state

The strongest existing success is `synced-store` UI/control state. It is small, machine-written, cardinality-simple, and has explicit storage-class enforcement: `synced-store` lives as `state:*` datoms; `local-ui` stays in `.local/`; `dev:*` is forced local (`klanker/src/klanker/kernel/state.py:1-20`, `:61-79`). Writes go through ingest with whole-value JSON and a `state:rev` optimistic concurrency cursor (`klanker/src/klanker/kernel/state.py:451-476`).

This is real product value, not theater: per-user chrome follows devices without making human files store-canonical.

#### Records: real kernel, incomplete product

The records domain validates small event/task/note payloads and writes through `Store.transact` (`agents-store/src/agents_store/domains/records.py:1-20`, `:98-167`). Relay exposes append/items/pane endpoints (`agents-relay/src/agents_relay/store_api.py:126-237`), and the web UI already creates and previews records (`klanker/apps/web/src/components/workbench/tabs.tsx:421-447`).

So this is not POC theater. It is a live vertical slice of the exact data class where store-canonical makes sense: small structured records.

But it is not production-complete:

- No rich edit/delete UX.
- `agent` is stored in the local tx but not carried in the v1 wire envelope; compare `records.append` passing `agent=actor` (`agents-store/src/agents_store/domains/records.py:157-164`) with the envelope shape lacking `agent` (`agents-sync/src/agents_sync/opdist.py:10-20`, `:95-103`).
- Remote ingest explicitly does not re-check grants (`agents-store/src/agents_store/ingest.py:39-41`), so member-level write authorization is currently membership-only.

#### Calendar-as-store-native: real product direction, POC-grade implementation

The product decision is real: the plugin architecture says the calendar is a view over `agents-store`, not a second event database, with ICS as import/export interchange (`klanker/docs/plans/klanker-plugin-architecture.md:636-648`, decision repeated at `:778-779`). The open calendar card says the same and remains unlanded (`klanker/challenges/plugin-calendar-view/entry.md:14-27`).

The Radicale vertical slice is substantive engineering:

- Two fixed collections, `calendar` and `tasks`; membership is a view over attrs, not a user-managed collection table (`agents-store/plugins/radicale_agents_store/radicale_agents_store/storage.py:1-11`, `:34-50`).
- UID emitted is the entity id; href/client UID are projection/provenance (`agents-store/plugins/radicale_agents_store/radicale_agents_store/storage.py:1-7`, `:312-319`).
- PUT filters each surface's write-set and records out-of-projection refusals (`agents-store/plugins/radicale_agents_store/radicale_agents_store/storage.py:300-326`).
- DELETE is a surface-scoped retire, preserving other facets (`agents-store/plugins/radicale_agents_store/radicale_agents_store/storage.py:335-357`).
- The ical wrapper handles UTC, TZID, floating, and all-day forms and preserves unmapped properties in `ical:extra` (`agents-store/src/agents_store/wrappers/ical.py:1-25`).

But it is not yet production calendar infrastructure:

- POC auth is `none`; sync tokens are loud-but-not-delta; collection metadata is process-memory only (`agents-store/docs/acceptance-matrix.md:39-51`).
- Collection metadata writes are explicitly in-memory in the implementation (`agents-store/plugins/radicale_agents_store/radicale_agents_store/storage.py:365-368`).
- Existing `agents-calendar` is currently a CalDAV client/feeler, with server-side recurrence expansion assumed and no RRULE parser (`agents-calendar/AGENTS.md:3`, `:37-47`). Its current production credential model points at external CalDAV services (`agents-calendar/AGENTS.md:49-60`). Therefore existing external calendars remain externally canonical until a migration/bridge cutover exists.

**Verdict: phased go.** The strategic value is real — offline/team calendar, agent-native writes, sync, and standards interop — but the current slice must not silently become the system of record.

#### Pane/HTML rendering: real consumer, wrong side effect

Pane rendering is used: relay exposes `store/pane` (`agents-relay/src/agents_relay/store_api.py:155-187`), the UI calls it (`klanker/apps/web/src/components/workbench/tabs.tsx:438-445`), and `surface.render_pane` invokes the capability path (`agents-store/src/agents_store/surface.py:188-208`).

However, `mediate()` writes a tx plus mediator/provenance rows on every render (`agents-store/src/agents_store/mediator.py:116-127`). These rows do not replicate because `ops_since` drops non-scrub txs with no shippable datoms (`agents-store/src/agents_store/ingest.py:474-475`), but read-only previews still grow local history and blur observation vs materialization.

**Verdict: keep the simple render pipeline; split pure rendering from explicit durable materialization.**

#### Persona/inbox structured state: split verdict, mostly do not deepen

The inbox lane is deliberately coarse. A task is one mutable multi-field JSON blob on `inbox:task`, precisely to prevent per-field interleaving (`klanker/src/klanker/store_domains.py:115-123`). Files remain the local write surface; synced datoms are never materialized back as source files (`agents-relay/src/agents_relay/inboxsync.py:1-8`). If current state is file-backed, mutations go through the file implementation; if store-overlay state is ahead or sole, mutations write one replacement blob (`agents-relay/src/agents_relay/inboxsync.py:413-434`, `:452-484`, `:509-525`).

This is a pragmatic hybrid, not a missing fine-grained datom model. Fine-graining inbox fields would make concurrent updates worse, not better.

Persona state is already split:

- persona manifest/config remains file/projection territory;
- tiny machine-like fields such as persona face are written directly to store with `Store.transact` (`klanker/src/klanker/persona_appearance.py:425-465`);
- onboarding state similarly writes small JSON payloads into the user store (`klanker/src/klanker/onboarding.py:1135-1163`).

**Verdict: keep the hybrid. Do not make persona manifests or inbox files store-canonical. Do continue using store for tiny machine-generated lifecycle/profile fields.**

---

### Q3. Canonical-vs-replica ruling

The card's "project in, union out, never write back" pattern is now confirmed across the landed lanes:

- ufiles: source directories remain the only file-edit write surface; datoms never write back (`klanker/src/klanker/ufilesync.py:3-23`).
- msgs/traces: trace log remains live write source; `msg:*` is a regenerable overlay (`klanker/src/klanker/msgsync.py:1-21`; `klanker/docs/ARCHITECTURE.md:315-327`).
- artifacts: index metadata rides the op log; payload bytes do not (`klanker/src/klanker/artifactsync.py:1-8`).
- blobs: bytes move only on demand by digest (`klanker/src/klanker/blobfetch.py:1-16`).

The important refinement: this rule is for **human-authored or tool-authored source files**. It is not universal for machine-generated control state.

Full matrix is in §3 below.

---

### Q4. What store needs to become production-serious

D1/D2 are no longer the blocker. Current ingest reprocesses redelivered datom ops against the current attr registry, healing schema-skew refusals instead of blackholing them (`agents-store/src/agents_store/ingest.py:9-17`, `:174-183`). Scrub tombstones are persistent, ord-bounded, and replayed convergently (`agents-store/src/agents_store/scrub.py:9-29`, `:114-155`, `:188-217`).

The remaining ordered list is in §5. The headline: **security/authorization and wire/schema versioning come before deeper embedding; compaction can wait behind an honest bounded-full-history contract.**

A particularly urgent detail: scrub is a remote op class, but ingest does not check an operator capability. Any admitted workspace member who can craft an `op='scrub'` frame can reach the same ingest path: workspace membership is the hub gate (`klanker/src/klanker/wssync.py:2133-2149`), ingest validates the target but not the author (`agents-store/src/agents_store/ingest.py:222-260`), and grants are explicitly not re-checked (`agents-store/src/agents_store/ingest.py:39-41`). The asserted "scrub fleet key" ruling is therefore not a nice-to-have; it is a required privilege boundary. Its implementation is **unmeasured/absent in these checkouts** — searches for `fleet key`, `scrub fleet`, and `#316` across the four repos found no design or code.

---

### Q5. Mediator/wrapper layer: keep the codecs/rendering, freeze the speculative mediation

There are two different machines being called "mediator":

1. **Representation rendering.** `pane.render` gates targets and calls `mediate`; `surface.default_pane_registry` registers markdown/ical/jsoncal/html capabilities (`agents-store/src/agents_store/pane.py:1-24`, `:51-62`; `agents-store/src/agents_store/surface.py:36-49`). This half has a real downstream consumer through relay/UI.

2. **Generated derived attrs and write-back inversion.** `derive.generate` materializes mediator rows from witnessed correspondences; `derive._rederive` copies source values into target attrs and records provenance (`agents-store/src/agents_store/derive.py:1-18`, `:62-79`, `:133-174`). `Store.transact` inverts writes to derived attrs only for equal+witnessed edges (`agents-store/src/agents_store/store.py:156-203`).

A measured grep across the production `src` trees of klanker, agents-relay, agents-sync, and agents-store found `derive.generate` only in agents-store tests. No production caller was found. Meanwhile the hard file-merge problem remains explicitly unresolved: the backlog says current per-slot hashes cover only the quiescent-file case and a real base/ours/theirs merge does not exist (`agents-store/docs/tasks/BACKLOG.md:21-25`).

The grant/certificate machinery also needs a reality check. It is local discipline, not distributed authorization:

- internal wrapper `store` bypasses grants by construction (`agents-store/src/agents_store/grant.py:45-58`);
- production klanker writes often use wrapper `"store"` directly (`klanker/src/klanker/onboarding.py:1145-1160`; `klanker/src/klanker/persona_appearance.py:436-461`);
- remote ingest does not re-check grants (`agents-store/src/agents_store/ingest.py:39-41`);
- certificates hash the exact source file (`agents-store/src/agents_store/code_hash.py:12-24`) and grants require that hash to match current code (`agents-store/src/agents_store/grant.py:34-38`), which is strict but operationally brittle across implementation edits.

**Ruling: partial amputation.**

- **Keep** wrappers as codecs at external boundaries, especially ical/jsoncal/markdown.
- **Keep but simplify** pane/render composition; make ordinary rendering pure.
- **Freeze** correspondence-derived attrs, automatic write-back inversion, and generalized mediator investment until a real consumer exists.
- **Do not treat certificates/grants as the future ACL system.** They certify local wrapper behavior, not member/device authority.

---

### Q6. Shared spec module: yes, narrow and versioned

A shared module is high-value precisely because both sides already agree on ownership but encode the contract implicitly and inconsistently.

Recommended package shape: `agents-oplog-spec`, pure Python/stdlib, no SQLite schema implementation, imported by `agents-store`, `agents-sync`, `klanker`, and `agents-relay`.

Move into it:

1. **Wire envelope schemas**
   - v1 datom op envelope shape (`agents-sync/src/agents_sync/opdist.py:10-20`)
   - v2 typed-events envelope shape (`agents-sync/src/agents_sync/opdist.py:25-28`, `:111-140`)
   - batch envelope fields `v/ws-or-user/batch_cursor/envelopes` (`agents-sync/src/agents_sync/opdist.py:508-510`, `:579-585`)
   - ack/resync semantics, including refusal-withheld ack (`klanker/src/klanker/wssync.py:1402-1408`)

2. **Canonical serialization for signing**
   - exact UTF-8/JSON canonicalization, key ordering, whitespace, escaping, number rules;
   - canonical ordering of datoms inside an op;
   - golden byte vectors. The signing card explicitly names this as the real design work (`klanker/challenges/oplog-frame-signing/entry.md:34-38`).

3. **HLC contract and helpers**
   - shape, normalization, lexical ordering, drift clamp (`agents-store/src/agents_store/hlc.py:1-17`, `:24-32`, `:35-47`);
   - one sanctioned `fresh_ord`/`next_seq` helper instead of the divergent klanker/relay copies (`klanker/src/klanker/msgsync.py:112-118`, `:186-208`; `agents-relay/src/agents_relay/storeproj.py:578-596`).

4. **Origin/actor grammar**
   - `(origin_actor, origin_seq)` dedupe identity;
   - local/projection actor classes and echo-suppression rules (`klanker/src/klanker/msgsync.py:84-97`);
   - plane-specific signer identity rules. User-plane frames sign against user DID, workspace frames against workspace member grants (`klanker/challenges/oplog-frame-signing/entry.md:39-43`).

5. **Op and delete vocabulary**
   - tx op kinds (`assert/evolve/split/merge/correct/retire/scrub`) (`agents-store/src/agents_store/schema.sql:22`);
   - scrub note encodings and cutoff invariants (`agents-store/src/agents_store/ingest.py:87-98`; `agents-store/src/agents_store/scrub.py:328-338`);
   - explicit capability classes for who may emit each op.

6. **Synced attr manifests**
   - attr name, type, cardinality, syncable bit, plane, write class, size limit, deprecation version;
   - seed it by moving the data currently concentrated in `ensure_domains` (`klanker/src/klanker/store_domains.py:170-179`);
   - include core attrs from `seed.sql` (`agents-store/src/agents_store/seed.sql:3-26`).

7. **Conformance vectors**
   - same-ord cardinality collapse;
   - retract-wins inside one tx;
   - redelivery after `unknown_attr`;
   - entity/attr/value scrub replay;
   - malformed envelope refusal;
   - plane ACL fixtures.

Do **not** move into it:

- SQLite schema/migrations/query implementation;
- `PeerBook` persistence details;
- projection implementations for msgs/ufiles/inbox/artifacts;
- UI rendering/pane logic;
- domain-specific merge behavior;
- relay pairing machinery beyond signer identity references.

The spec should be semver-versioned. `v` in envelopes must mean the spec version, not merely the shape of one Python dict today.

---

### Q7. Does the architecture hold for two transport lanes?

**Yes — architecturally it already assumes two planes and mostly holds. Implementation should be refactored around one lane abstraction, not merged into one plane.**

Evidence:

- Workspace memory rides `op`/`ack`; user memory rides `user:op`/`user:ack` (`klanker/docs/ARCHITECTURE.md:167-183`, `:235-246`).
- The per-actor design says explicitly: two planes stay two planes (`klanker/docs/design/per-actor-user-planes.md:150-155`).
- User frames have no broadcast fallback and non-host senders are dropped before application (`agents-relay/src/agents_relay/channel.py:449-480`).
- Workspace and user stores are separate SQLite logs: `WsSync` opens `<ws>/store.db` (`klanker/src/klanker/wssync.py:824-851`); `UserSync` opens `<user>/store.db` and a separate peer book (`klanker/src/klanker/usersync.py:55-89`).

But the implementation is copy-shaped. `UserSync` mirrors `WsSync` deliver/drain/receive/ack structure with only routing keys and hooks changed (`klanker/src/klanker/usersync.py:1-13`, `:99-175`; compare `klanker/src/klanker/wssync.py:870-928`). This is the right place for a shared lane adapter: plane-specific frame keying and ACL outside, opdist cursor/delivery logic inside.

Current restriction matters: user-plane hub admission requires role exactly `host` (`klanker/src/klanker/usersync.py:723-742`), and the per-actor design calls widening this to member-bound ws_member devices security-sensitive (`klanker/docs/design/per-actor-user-planes.md:157-163`). Do not widen it before key-bound identity and signed frames.

Finally: the relay transport is opaque, but the klanker hub is not a mere relay today. It ingests spoke ops into its own store and fans out from that hub copy (`klanker/src/klanker/wssync.py:2141-2149`). If end-to-end encryption becomes a requirement, this topology must change so plaintext projections happen only at edges (`klanker/challenges/e2e-oplog-encryption/entry.md:24-33`, `:45-47`).

---

## 3. Canonical-vs-replica decision matrix

| Data class | Canonical truth | Store role | Write-back/materialization | Ruling |
|---|---|---|---|---|
| Human-authored markdown/rules/skills/persona templates/schedules | Source files | Whole-file versioned replica for sync/query | Generated read-only projection only; never source write-back (`klanker/src/klanker/ufilesync.py:3-23`) | **Files canonical. No store-canonical embedding.** |
| Persona inbox task files | File-backed rows: source file. Overlay-only/newer rows: store blob | Coarse sync overlay | Read-time union; mutations choose file path or replacement blob by source (`agents-relay/src/agents_relay/inboxsync.py:187-231`, `:413-434`) | **Keep deliberate hybrid. Do not fine-grain.** |
| Chat/trace events | `agents-traces` event log | Regenerable query/session overlay | Never write back to traces (`klanker/docs/ARCHITECTURE.md:315-327`) | **Traces canonical; store replica.** |
| Artifact metadata | Artifact index is local write surface today | Small one-row replica (`klanker/src/klanker/artifactsync.py:1-8`, `:24-35`) | No index write-back | **Metadata replica is correct.** |
| Artifact/trace/harness payload bytes | Content-addressed files/objects | Digest references/metadata only | Fetch on demand, verify digest (`klanker/src/klanker/blobfetch.py:1-16`) | **Never embed bytes in datoms.** |
| Small machine-generated UI/control state | Store datoms | Canonical distributed state | Local files are caches/materializations, not source (`klanker/src/klanker/kernel/state.py:1-20`) | **Store-canonical. Best proven embedding.** |
| Notification portable prefs | User-plane store snapshot across devices | Canonical portable snapshot | Host JSON is local materialization; save hooks avoid echo (`klanker/src/klanker/notifsync.py:304-314`, `:445-454`) | **Store-canonical across devices, with narrow allowlist.** |
| Workspace notifications | Fleet truth effectively the op log once replicated | Sync projection | Host-local notification JSON materialized without re-firing hooks (`klanker/src/klanker/notifsync.py:619-638`) | **Accept as machine-state write-back exception; document it explicitly.** |
| Onboarding/persona face tiny records | Store | Canonical small structured state | Direct local reads | **Store-canonical is appropriate.** |
| New quick notes/tasks/events entered through store UI | Store | Canonical semi-structured record | markdown/ical/html are renderings | **Store-canonical, phased.** |
| Calendar events — target architecture | Store behind a CalDAV-compatible edge | Canonical events | ICS/CalDAV representation is projection (`klanker/docs/plans/klanker-plugin-architecture.md:636-648`) | **Store-canonical only after the calendar gates in §4.** |
| Calendar events — existing external CalDAV deployments | External CalDAV server | Client/cache/import at most | Updates through server with etags (`agents-calendar/AGENTS.md:49-60`) | **Do not claim store canonical yet.** |
| Secrets, keys, host-local policy, tokens | Host vault/files | None | Never sync (`klanker/docs/ARCHITECTURE.md:90-121`; `agents-store/src/agents_store/ingest.py:59-62`) | **Hard no.** |

Implementation rule derived from the lanes: when a mutable object is multi-field and logically atomic, replicate it as **one whole-object JSON blob per transaction** (`inbox:task`, `artifact:row`, `state:value`) rather than independent per-field attrs. This is deliberate protection against `v_current` interleaving (`klanker/src/klanker/store_domains.py:115-123`, `:159-164`).

---

## 4. Go / no-go / phased recommendation per candidate

| Candidate | Recommendation | Rationale | Gates before expansion |
|---|---|---|---|
| `synced-store` UI/control state | **Go — continue** | Already the cleanest store-native success (`klanker/src/klanker/kernel/state.py:1-20`) | Signed frames + write classes before sensitive control keys |
| records domain | **Phased go** | Real vertical slice in relay/UI, correct data class | Author identity on wire; edit/delete UX; schema version; ACL |
| calendar-as-store-native | **Phased go** | Real product decision and serious POC, not theater | Durable collections/metadata; sync-token semantics; auth; recurrence/interop test matrix; migration from external CalDAV; signed/authorized ops |
| pane/HTML rendering | **Go after simplification** | Real downstream consumer | Split pure render from durable materialization; remove per-preview tx writes or make them explicit |
| persona/inbox structured state | **Split: no-go for canonical inbox/persona files; go for tiny machine fields** | Hybrid is deliberate and field-level interleaving would be worse | Keep coarse blobs; clarify per-entity authority in UI/API |
| human-authored documents/files | **No-go for store-canonical** | Production lanes already settled files as write surface; merge problem unresolved (`agents-store/docs/tasks/BACKLOG.md:21-25`) | Revisit only after real base/ours/theirs or CRDT semantics exist |
| artifact/blob lane | **Go — current boundary is correct** | Metadata in op log, bytes content-addressed and lazy (`klanker/src/klanker/blobfetch.py:1-16`) | Signed metadata/authz; storage accounting |
| generalized mediator/derived attrs | **No-go / freeze** | No production consumer for `derive.generate`; hard merge semantics unresolved | Reopen only with a concrete consumer and transformation semantics beyond equality copying |
| wrapper codecs | **Keep selectively** | ical/jsoncal/markdown are useful boundary codecs | Treat as parsers/serializers, not universal semantic mediation |
| Plane-1 file bundle sync | **No-go; retire** | Explicitly deprecating; not imported by klanker production code | Remove after migration window or isolate as legacy CLI |

---

## 5. Production-seriousness ordered list

Effort sizes are scope sizes, not time estimates: **S** one focused module+tests, **M** cross-repo contract work, **L** multi-repo semantic/protocol migration, **XL** security/architecture redesign.

### 0. D1/D2 scrub/redelivery — done

Current code implements persistent scrub tombstones and redelivery reprocessing (`agents-store/src/agents_store/ingest.py:9-17`, `:174-183`; `agents-store/src/agents_store/scrub.py:9-29`). Do not reopen except for regression coverage.

### 1. Shared op-log spec + canonical serialization — M — blocking foundation

Extract the narrow contract listed in Q6. Without canonical bytes and a versioned envelope, signing will either be impossible or brittle; the signing card says canonical payload design is the real work (`klanker/challenges/oplog-frame-signing/entry.md:34-38`).

Include conformance vectors before changing transport behavior.

### 2. Key-bound identity + signed frames + privileged-op capabilities — XL — blocking security

Current frames are unsigned; hub compromise is total data control on spokes (`klanker/challenges/oplog-frame-signing/entry.md:15-22`). Pairing still relies on bearer-token identity while ed25519 keys are mostly labels (`klanker/challenges/pairing-challenge-response/entry.md:15-24`). Invites are bearer-like grants (`klanker/challenges/ws-invite-signed-grants/entry.md:15-22`).

Required shape:

- device/user DID binding at pairing;
- signed workspace grants;
- canonical op payload signatures;
- signer revocation;
- separate capability for `scrub` / fleet redaction;
- user-plane signatures bound to user DID, not workspace membership.

This is the point where the unimplemented scrub-fleet-key ruling must become concrete. Its current implementation is **unmeasured/absent in the inspected repos**.

### 3. Per-attr/lane write authorization — L — required for shared workspaces

Today the hub checks workspace membership and then ingests (`klanker/src/klanker/wssync.py:2133-2149`). Ingest checks attr type/syncability but not author authority (`agents-store/src/agents_store/ingest.py:36-41`). `ws_member` callers can use channel frames and workspace-scoped surfaces within their allowlist (`agents-relay/src/agents_relay/http_adapter.py:511-574`). Therefore a valid member/guest who can craft frames can write any registered attr the store accepts.

Design a write-class matrix in the attr manifest. Examples of classes, not final assignments:

- collaborative document attrs;
- owner/operator lifecycle attrs;
- execution-control attrs;
- user-private attrs;
- privileged scrub/redaction attrs.

Store wrapper grants cannot solve this because they are wrapper-certification machinery and are bypassed/not re-checked in the distributed path (`agents-store/src/agents_store/grant.py:45-58`; `agents-store/src/agents_store/ingest.py:39-41`).

### 4. Schema negotiation/versioning — M — required for mixed-version fleets

Local SQLite schema versioning is real and transactional (`agents-store/src/agents_store/db.py:99-111`). Wire schema negotiation is absent: a case-insensitive search for schema-version/manifest/negotiation terms in production `src` found only local `SCHEMA_VERSION`. The envelope carries only `v` and no attr manifest/generation (`agents-sync/src/agents_sync/opdist.py:10-20`).

The current failure mode is improved but still crude: unknown attrs become refusals, ack is withheld, and redelivery can heal after upgrade (`klanker/src/klanker/wssync.py:1402-1408`; `agents-store/src/agents_store/ingest.py:174-183`). Production needs an explicit manifest version, compatibility result, and operator-visible "peer too old/new" state instead of an unexplained sync stall.

### 5. Honest bounded full-history first; snapshot/compaction later — S/M now, L if triggered

The schema has `floor_tx` metadata and `ops_since` raises `ResyncRequired` below it (`agents-store/src/agents_store/schema.sql:75-79`; `agents-store/src/agents_store/ingest.py:391-434`). But inspection found no producer that advances `floor_tx`; only the reader exists. Worse, the current resync response resets the peer cursor to zero (`klanker/src/klanker/wssync.py:906-919`), which cannot solve a nonzero floor because zero is still below the floor. There is no snapshot protocol.

Therefore compaction is currently impossible to enable safely.

Recommended ruling:

- **v1 production contract: bounded full-history.**
- Keep large bytes out of the log, as already done (`klanker/docs/ARCHITECTURE.md:331-346`).
- Enforce and monitor per-domain size limits; ufiles already default to 1 MiB (`klanker/src/klanker/ufilesync.py:99-102`) and artifact rows to 16 KiB (`klanker/src/klanker/artifactsync.py:24-35`).
- Measure db size, op count, new-peer catch-up cost, and high-churn attrs before building compaction.
- Either implement snapshot+floor as one coherent feature or remove/neutralize the dead floor path to avoid false confidence.

### 6. Delete-semantics taxonomy — M

Do not force one physical mechanism. Unify vocabulary, auth, and invariants instead.

Current meanings diverge:

- datom retraction (`added=0`) is causal soft removal from `v_current` (`agents-store/src/agents_store/schema.sql:31-64`);
- domain attrs such as `inbox:deleted`, `ufile:deleted`, `state:deleted`, `persona:deleted` have different lifecycle semantics (`klanker/src/klanker/store_domains.py:29-37`, `:115-123`, `:125-141`, `:143-157`);
- `persona:deleted` is called a "hard-delete tombstone" even though it is only a boolean attr (`klanker/src/klanker/store_domains.py:29-37`);
- physical scrub is the only true row deletion and is privileged operator tooling (`agents-store/src/agents_store/scrub.py:1-29`);
- calendar DELETE is surface-scoped retire, not entity deletion (`agents-store/plugins/radicale_agents_store/radicale_agents_store/storage.py:335-357`).

Required taxonomy:

1. **retract** — remove one fact/value from current view;
2. **retire** — remove entity/surface from a projection;
3. **tombstone** — domain lifecycle delete, restorable or not by explicit contract;
4. **scrub** — privileged physical redaction, non-restorable pre-cutoff.

Then encode allowed authors and restore behavior per class.

### 7. End-to-end encryption / untrusted hub — XL — required only if that threat model is accepted

The hub currently sees all ws/user ops in plaintext; the encryption card correctly says signing gives integrity but not confidentiality (`klanker/challenges/e2e-oplog-encryption/entry.md:15-22`). It also correctly calls this the most invasive slot because relay frames, schema, projections, tombstones, and hub-side plaintext assumptions all move (`klanker/challenges/e2e-oplog-encryption/entry.md:35-47`).

This should not block the store/spec work, but it does block claiming an untrusted-hub architecture.

### 8. Operational observability and conformance gates — M

Needed once the above lands:

- per-peer cursor lag and refusal counters;
- schema manifest mismatch surfacing;
- scrub audit inspection;
- interop golden-vector tests in store, sync, klanker, relay;
- db size/churn metrics;
- upgrade/downgrade drills.

Unmeasured today: no production DB sizes, op rates, or mixed-version fleet inventory were inspected.

---

## Unmeasured / explicitly not verified

- No test suite was run in any repo during this analysis.
- No production `store.db` size, churn, catch-up time, or memory footprint was measured.
- Radicale recurrence expansion, sync-token behavior, and real client edge cases beyond the documented acceptance matrix are **unmeasured**.
- The claimed 2026-12-12 scrub-fleet-key ruling is accepted as maintainer context, but no implementation or design text was found in the four repos.
- Whether `relay@` session tombstones fail to drain upstream in real deployments is **unmeasured**; the actor-convention inconsistency is verified, the operational impact is not.
- The board/issues SQLite shape noticed in earlier exploration was not re-verified and is not used as evidence here.

---

## Final ruling

Keep the layers. **The problem is not that store and sync duplicate each other; the problem is that the op contract, actor grammar, schema manifest, and write authority are implicit while klanker/relay duplicate projection-side helpers.** Build `agents-oplog-spec`, use it to implement signed/capability-checked frames, keep human files canonical, expand store-canonical state only where machine-generated small structured data already proves the model, and treat calendar as the first serious phased store-native product candidate — not as a done deal.

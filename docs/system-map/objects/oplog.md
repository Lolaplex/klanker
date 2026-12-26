---
kind: object
name: oplog
repos: [klanker, agents-store, agents-sync, agents-wire]
anchors:
  - klanker:src/klanker/store_pool.py:SnapshotCache
  - agents-store:src/agents_store/db.py:connect
  - agents-store:src/agents_store/ingest.py:ingest
  - agents-store:src/agents_store/ingest.py:ops_since
  - agents-store:src/agents_store/hlc.py:_fmt
  - agents-sync:src/agents_sync/opdist.py:pack_ops
  - agents-sync:src/agents_sync/opdist.py:PeerBook
  - agents-sync:src/agents_sync/oplog_auth.py:sign_oplog_envelope
  - agents-sync:src/agents_sync/e2e_plane.py:seal_frame
---
# Op Log

The op log is the durable replication fact layer: one SQLite WAL `store.db` per workspace or user plane. Raw database files never sync; signed operation envelopes move instead.

## Source of Truth

- `datom` rows are append-only `{e, a, v, added}` assertions/retractions. There is no UPDATE or DELETE; current state is the `v_current` view keyed by `ord`.
- HLC `ord` has the shape `<13-digit-ms>.<5-digit-counter>.<node>`, giving one lexicographically sortable total order across hosts with drift clamping.
- Transaction dedupe identity is `(origin_actor, origin_seq)`. Re-broadcast preserves the true origin, so echo and redelivery collapse rather than replaying.
- `ops_since(cursor)` is the shippable tail; `cursor()` is the local resume marker. `PeerBook` persists per-peer cursor/acked state and advances delivery only on ack.
- `store_pool.SnapshotCache` is a read-side optimization: persistent query-only WAL handles plus `PRAGMA data_version`/file fingerprints, never a second truth.

## Writers & Readers

- Local projections and turn-side writes ingest datoms through agents-store. Remote envelopes enter only through `ingest`, which schema-checks attrs and records refusals.
- `pack_ops` serializes tails into v1 envelopes; sync workers drain, receive, and ack them through agents-sync.
- `sign_oplog_envelope` signs workspace scope with the host device key and user scope with the user key; receivers verify before ingest.
- Optional E2E sealing wraps frames in AES-GCM using host-only plane keys, leaving only routing metadata clear to the hub.

## Invariants

- Unknown attrs and `local:`/`secret:`/`vault:`/`host:` prefixes never cross or apply; refusal rows are the audit trail.
- Far-future or malformed HLC values refuse the whole op. Card-one conflicts resolve deterministically by `ord`.
- Ack is not a transport nicety: it is the cursor-advance gate. Loss means redelivery.
- Scrub is the exceptional physical redaction path and propagates as a privileged tombstoned op, never as an ordinary edit.
- E2E enablement has no plaintext downgrade path for that plane.

## What Breaks If Changed

Syncing raw `.db`/WAL files corrupts independent append-only histories. Weakening dedupe causes echo storms and duplicate facts. Letting the hub inspect or rewrite plaintext semantics breaks the end-to-end trust boundary. Treating the read cache as authoritative can serve torn rows after concurrent writes.

Next: [signed snapshot](snapshot.md), [blob lane](blob.md), [cold bootstrap](../processes/cold-bootstrap.md).

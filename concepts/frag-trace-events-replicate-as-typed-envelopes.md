---
type: belief
id: frag-trace-events-replicate-as-typed-envelopes
provenance: multi-user chat architecture W5 — first-party chat traces had no wire path; msgsync datoms were the only cross-host chat record and were quietly canonical
ts: 2026-11-29
---

Belief: first-party trace events replicate on the same ack-gated peer
link as store ops, but as their own typed v2 `op="events"` leg — the
spoke drains syncable rows from `traces/*.jsonl` per-file offsets, the
hub fan-out mirrors the op path, and receivers restore them through
`agents_traces.replication` so lineage stays `first_party` and only
`transport` becomes `replicated`.

`msgsync.py`'s `msg:*`/`session:*`/`frame:*` datoms are demoted to a
derived read/index projection: queryable, regenerable, never the
canonical record. The durable chat history is the trace log itself;
dropping the store overlay loses nothing that cannot be rebuilt.

Send state is crash-safe the same way ops are: a pending batch is
staged before send, file offsets and the next seq commit only when the
peer's `kind="event"` ack arrives, and a partial receiver refusal
redelivers while applied event keys dedupe locally.

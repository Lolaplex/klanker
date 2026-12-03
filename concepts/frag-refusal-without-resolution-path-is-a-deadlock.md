---
type: concept
id: frag-refusal-without-resolution-path-is-a-deadlock
provenance: W15-04 strict review - the spoke collision guard refused every announce for any local-policy id, deadlocking fresh default joins, post-revoke re-shares, and synced flips with no resolution path
ts: 2026-12-02
---

Belief: a guard that refuses a merge must distinguish independent user
data from stock shells, and every refusal must persist a resolution path
— otherwise the guard is a deadlock, not a safety property.

Measured in review of klanker#186: the original spoke collision guard
refused any ws:announce for an id whose local workspace had
sync_policy "local". But every fresh host starts with an empty stock
"default" workspace at local policy, so guest joins were refused. A
ws:revoke freezes to exactly that same shape (local + empty member set),
so re-sharing a revoked workspace was refused. And because the hub
fire-once fingerprint had already marked the frame sent, no second
announce ever arrived — the refusal was permanent even after the user
explicitly opted in.

The ruling: adoption safety is an oracle over independent data
(traces/sessions/custom memory/personas/store datoms), not over policy
strings. Stock empty workspaces, explicit join grants, and same-owner
post-revoke re-shares adopt cleanly. A genuine collision persists the
full desired frame durably and emits a surfaced event; explicit adopt or
flipping the workspace to synced applies the stored frame locally
without waiting for the hub — because the hub, having fire-once marked
its announce, will never send it again.

The symmetric echo lesson: a desired-state hub must not echo an
unwidened frame back to its sender. The echo carries a fresh sequence
number, so in-flight older states revert newer ones on rapid edits.
Echo only when the hub changed the shared truth (member widening);
otherwise advance the sender's fingerprint silently.

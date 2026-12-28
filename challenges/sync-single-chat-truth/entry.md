---
name: sync-single-chat-truth
area: wire
needs: []
accept: a measured relay/web roundtrip proves chat rows derive from one canonical event_id-keyed datom truth with no union_events or dual op=events/datom lane divergence, plus explicit per-workspace sync cursor/health visibility in UI
surface: web
status: open
evidence: D
provenance: klanker@0529535
---

# sync-single-chat-truth

Phase 2 follow-up, pinned at `klanker@0529535`: collapse the remaining multi-lane
chat projection (`union_events` plus dual `op=events`/datom lanes) into one
canonical `event_id`-keyed datom truth, and expose per-workspace sync cursor and
health explicitly in the UI. The existence and exact residue of those lanes is
not re-measured in this entry; current state is design/unmeasured (`evidence: D`).

## Acceptance

The oracle must be able to say no. Measure a write/sync/reload roundtrip across a
workspace: the same `event_id` produces exactly one chat row on every client,
disconnect/reconnect does not duplicate or reorder it, and deleting/tombstoning
the datom removes the projected row through the same canonical path. Static wire
evidence must show `union_events` and the duplicate `op=events` compatibility
lane removed or explicitly dead-ended, while the UI exposes the workspace sync
cursor/health used to diagnose the roundtrip. Self-report without artifacts is
not evidence.

## Notes

- This entry is intentionally narrower than the Jarvis continuum UX: canonical
  chat truth first, richer thread routing second if ordering becomes necessary.
- Compatibility migration must be explicit; legacy frames may be ingested only
  through a documented one-way adapter, never kept as a second live truth.
- Cursor/health visibility belongs in the workspace/device sync UX and must not
  become another hidden diagnostics-only surface.

Progress: plain chat messages no longer use the event lane (klanker#383), every chat has one owner (klanker#384). Left: the copy of all chats in the user store, `union_events`, and the health display.
Measured: the takeover scenario of `scripts/gate-two-host.py` moves a chat between two real servers, with and without contact.
Measured between a real desktop computer and a real server: takeover in both directions, prompts typed at either side, live answer and stop across devices, one device offline and back. Chats arrive after about one second.

Order: an older computer may still send the old event frames. The hub keeps taking them in one way (written into the chat rows, never read as a second source) until every paired computer runs a version without them. Only then the lane is deleted. The old copy in the user store stays until then too.

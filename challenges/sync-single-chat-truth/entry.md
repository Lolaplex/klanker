---
name: sync-single-chat-truth
area: wire
needs: []
accept: every chat message has one row by its event_id on every client; after disconnect and reconnect nothing is doubled or reordered; the user store keeps no second copy of the chats once every paired computer runs a version without it
surface: web
status: open
evidence: D
provenance: klanker@0529535
---

# sync-single-chat-truth

A message is recorded once, in the trace of the computer where it was written. The chat rows of the workspace are derived from it and are what syncs; a chat shows the own trace plus the rows it lacks. What is left is an old copy of all chats in the user store, about three quarters of its size, still written for computers that run an older version.

## Acceptance

Write, sync and reload a chat across two hosts: the same `event_id` gives one row on each, a disconnect does not double or reorder it, and a deleted chat stays deleted. Then no new `chat_msg` rows appear in the user store, and the old ones are gone.

## Notes

Progress: plain chat messages no longer use the event lane (klanker#383), every chat has one owner (klanker#384). The sync state is shown under devices. `op=events` and `union_events` only carry tool steps and make no second message lane, so they stay.
Measured: the takeover scenario of `scripts/gate-two-host.py` moves a chat between two real servers, with and without contact.
Measured between a real desktop computer and a real server: takeover in both directions, prompts typed at either side, live answer and stop across devices, one device offline and back. Chats arrive after about one second.

Compared for the busiest workspace: of 4,015 messages in the old copy, 16 real ones are in no workspace. They belong to three chats that no host has and that carry no deletion mark. They are not restored, since they may have been deleted before such marks existed; a computer that still has them sends them by itself.

Order: when every paired computer runs a version without the old copy, stop writing it, then remove it.

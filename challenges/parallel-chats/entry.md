---
name: parallel-chats
area: session
needs: []
accept: one person has two chats of one workspace answering at the same time, and neither is refused
surface: any
status: open
evidence: M
provenance: remote_dispatch.py: _lease_session_key returns uidlease:<uid>
---

# parallel-chats

One person can run one turn per workspace. A second chat gets 409 `lease_held` while the first still answers. That was on purpose, but it does not fit one lead per topic and coding in several chats.

Measured: two chats of one owner, 1.5 s apart, on one computer. The first answered, the second was refused.

## Acceptance

Two chats at once on one computer and on two. One chat still never runs twice.

## Notes

Done: the lease belongs to the chat. Memory files and the store are locked where they are written, and chats bound to a repository have a work folder of their own, so nothing relied on the wider lock. A second limit was found on the way: from the third turn on a turn waited for a free warm worker. Now only the resting workers are limited.

Measured: `scripts/gate-two-host.py --scenario bind-switch`, while one chat waits for an approval a second one answers on the same and on another computer (evidence). Open: the same on the real devices, after the server runs this version.

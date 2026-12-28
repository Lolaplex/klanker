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

The key would become the chat. Check first what relied on the wider lock: memory writes, the shared work folder, the cost of several turns at once.

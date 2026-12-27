---
name: portable-actor-identity
area: brain
needs: []
accept: the same person writing on two channels at two hosts resolves to one member, and no synced session refers to an id that exists on one host only
surface: any
status: open
evidence: V
provenance: board agents-harness#48, #49; agents-workspace has upsert_known_as, no adapter calls it
---

# portable-actor-identity

Sessions store a user id minted on one host. On another host it means nothing. `members.json` was built to merge these, but no channel adapter writes to it.

## Acceptance

Two hosts, one person on Telegram and web.

## Notes

Related: delegate runs create alias users of their own.

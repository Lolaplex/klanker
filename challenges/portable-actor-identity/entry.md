---
name: portable-actor-identity
area: brain
needs: []
accept: the same person writing on two channels at two hosts resolves to one member, and no synced session refers to an id that exists on one host only
surface: any
status: landed
evidence: M
provenance: board agents-harness#48, #49; agents-workspace has upsert_known_as, no adapter calls it
---

# portable-actor-identity

Sessions store a user id minted on one host. On another host it means nothing. `members.json` was built to merge these, but no channel adapter writes to it.

## Acceptance

Two hosts, one person on Telegram and web.

## Notes

Related: delegate runs create alias users of their own.

Measured on a real host: the allowed Telegram sender is another user id than the owner, so memory and profile differ. Direction: a private chat with an allowed sender is the owner; other accounts are linked once through `known_as` in the member registry. `users.json` only maps a handle to that id, it is no second place to link people.

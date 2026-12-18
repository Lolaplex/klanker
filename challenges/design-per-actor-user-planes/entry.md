---
name: design-per-actor-user-planes
area: docs
needs: []
accept: docs/design/per-actor-user-planes.md landed + maintainer review
surface: any
status: landed
evidence: D
provenance: maintainer architecture vision 2026-12-11 — three-plane memory model
---

# design-per-actor-user-planes

DESIGN CARD — architecture document first, no implementation.
The maintainer's target model (stated 2026-12-11, corrected framing):

> User memory is user-wide, not machine-wide: it syncs across all of
> THAT user's devices. Workspace memory is workspace-wide: it syncs
> to every member's devices through normal workspace sync. When I
> start a turn — anywhere, even in a shared workspace — MY user
> memory applies. When cypoe starts a turn, HIS applies. Neither
> memory ever needs to cross into the other person's trust domain.

## Why there is no locality paradox (maintainer's argument, accepted)

The earlier concern — "cypoe's memory can't be on felix's hub" — only
exists if turns must execute where the memory physically isn't.
Dissolved by two facts: (a) the actor is online when acting (a turn
is an online act), so their memory is always reachable on their own
devices; (b) routing can place execution on the actor's device, or
the actor's device can provide the memory at turn time. Control may
travel freely (remote_dispatch/session:host already do this);
execution locality is a routing property, not a usability limit.
Starting/watching runs from other devices is unaffected — steering
travels, memory doesn't.

## What the design must pin down

1. **Actor threading:** how a turn knows WHICH user is acting —
   member/known_as identity exists in workspaces; relay knows device
   identity; the chain from API/chat surface → turn env needs an
   explicit actor contract. Today turns are effectively owner-or-nobody.
2. **Execution routing rules:** when a member acts in a shared ws,
   does the turn (a) execute on the member's device by default, (b)
   fall back to owner-planeless execution when the member is offline,
   (c) ever run on the hub with wire-injected memory? Each has
   privacy/latency/availability tradeoffs. The wire-injection variant
   means memory plaintext enters the executing host's turn context —
   visible in ws-shared traces. Pin the consent/exposure semantics
   explicitly; document what the actor accepts when their memory
   enters a shared-workspace turn either way.
3. **Offline/failover semantics:** member offline + scheduled/ambient
   turns — what memory applies (answer is probably: none, and the
   turn declares its memory context explicitly).
4. **Ambient/hub-originated turns:** discord watchers, cron routines —
   no actor. Current zero-exception no-user-memory behavior stays?
   Almost certainly yes; state it.
5. **Multi-user-per-device:** relay web sessions, family/team machines
   — is actor-per-turn enough or are there ambient multi-user hosts?
6. **The read-side contract:** which memory a turn sees must be
   inspectable/auditable — the turn should carry a declared memory
   context (whose planes were read) for traces and debugging.

## Acceptance

`docs/design/per-actor-user-planes.md` covers all six points with a
recommended ruling each, names the implementation workstreams it
implies (incl. which existing pieces — session:host binding,
known_as, userplane env hardening — are reused), and gets maintainer
sign-off before execution cards.

## Notes

Independent of the sync-lane work — this is a turn-routing/context
architecture, not a replication one. It does interact with
`user-identity-convergence` (actor identity presumes converged fleet
identity) and with the privacy gates hardened in the user-plane QA
batch (zero-exception boundary is the floor this design builds above,
never contradicts).
EOF
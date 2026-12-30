---
type: belief
id: frag-credential-kind-is-only-knowable-at-redeem
provenance: user-plane QA batch — spoke-side sync_hosts backfill had no local evidence for whether a hub link carries owner-fleet or ws_member credentials
ts: 2026-12-11
---

A spoke cannot discover the role of its own channel credential after
the fact. The role lives in the *hub's* device registry — the spoke's
own registry has no row for itself, and `hubs.json` rows persist only
transport facts (url, device id, label). Any local ACL that keys on
credential kind — the user-plane sender ACL is the first, it will not
be the last — has no truthful post-hoc source.

The redeem response is the one moment the kind is exactly known:
a host pairing mints the owner-fleet device and never carries a
workspace grant (the retired ws-invite flow was the counterexample;
its rows are the legacy ones `share_end` retires at boot). That fact
must be persisted onto the link row at connect time (`owner_link`),
or it is gone forever.

Rulings:

- Never infer credential kind from ambient state (registry presence,
  ws membership, connected links). Inference directions differ per
  consumer and each wrong direction is a different leak or deadlock.
- Unmarked legacy rows are ambiguous, not owner. Excluding them costs
  one explicit repair or re-link; including them risks user-plane
  frames riding a guest credential — which the hub correctly 403s as a
  whole batch, taking that link's workspace sync down with it. Fail
  closed, surface the `klanker hub mark-owner <hub>`/re-link path,
  move on. The repair command is not inference: it is a deliberate
  operator assertion, and it must refuse rows already marked
  `owner_link: false`.
- The hub-side role re-check stays authoritative regardless; the
  spoke-side marker exists so a spoke never *offers* frames it has no
  business offering. Defense in depth is not redundancy when each
  layer fails differently.

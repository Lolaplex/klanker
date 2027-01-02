---
type: belief
id: frag-member-ids-are-channel-device-ids
provenance: klanker wshare dev- alias fix — zombie pending_revokes on the NAS hub
ts: 2026-12-10
---

`sync_hosts` stores canonical channel device ids — the `token_hex(6)`
a hub mints at pairing — and nothing else. The `dev-<id>` form is a
remote-mount alias minted in `agents-relay` channel.py for the
`/v1/remote/dev-<id>` proxy path; it is an address on a different
surface, not a member identity.

A prefixed entry is silently wrong in both directions: fan-out
publishes to a channel key that no connected device answers to
(dropped, then zombie `pending_revokes`), and inbound ACL checks
compare the bare connected id against the prefixed member — a member
that "exists" in the file is not a member on the wire.

Rulings:

- Canonicalize at the human boundary (`--to` strips `dev-`); the alias
  form is convenient to paste from remote pickers, so refusing it
  would be a loud-but-useless wall. The own-id guard then catches the
  aliased form for free.
- Do NOT normalize `sync_hosts` on read. The reconcile tick diffs
  stored-set vs emitted-set — a read-side canonicalization makes the
  two disagree forever and re-fires `ws:announce` every tick
  (oscillation measured in test_announce_fingerprint_stable). Storage
  must be written canonically, or not at all.
- A `dev-` member already stored is corrupt state: delete or rewrite
  it in the file, don't paper over it in the view.

Evolved 2027-01-02 (execution-fleet): the member id is the channel
*device* id of the CURRENT pairing, but it is not the execution-machine
identity. Three different spellings converge on one machine:

- the machine `host_id` (never a channel, never a member),
- historical pairing credentials still referenced in durable bindings
  (`session:host`, `execution.owner`, `default_host`),
- the currently eligible channel credential in `sync_hosts`.

A re-pairing replaces the channel credential, so the old spelling is
still in workspace files and session history. Klanker resolves these
spellings through the typed fleet projection (`klanker.fleet`):
`user_machine:credential_ids` is binding history, never an admission
list; wire host rows carry a canonical `device_id` plus a scoped
`aliases` field restricted to already-admitted or pre-bound spellings.
The rulings above still hold for the member identity itself: a
`dev-`-prefixed entry, an alias that was never admitted, and a
revoked credential are all corrupt or closed state — none of them are
papered over by the projection, they are closed per spelling while the
machine they belong to stays routable through its canonical channel.

---
name: a2a-persona-room
area: relay
needs: [room-conversation-context]
accept: an a2a exchange between two personas lands all turns in one shared ses_* bound to a stable conversation key, visible to both participants' context assembly
surface: relay
status: open
evidence: M
provenance: discord group-chat ruling 2026-11-23 — "same shape for rooms of multiple personas and a2a turns between personas (stable session)"
---

# a2a-persona-room

The durable-room contract (`frag-room-session-is-the-room`) is
transport-agnostic: any turn dispatcher that passes a stable
`conversation` key gets one shared `ses_*` for free via
`resolve(conversation=…)`. Relay's a2a surface is currently a
board-mailbox proxy (`handle_a2a_mail` → `mail_put`/`mail_get`) — no
turn threading, no conversation key, no shared session. Persona↔persona
exchanges therefore have no place where context accumulates across
messages, which is the same "response has no context of what was
written in that room" defect the Discord ruling fixed.

## Acceptance

Two personas exchange ≥2 a2a messages each direction through whatever
dispatch surface is chosen (relay a2a mail, an explicit
`/v1/turn` variant, or a persona room primitive). The yield asserts:

- a stable conversation key is minted/derived for the persona pair (or
  named room),
- all turns from both directions resolve to one `ses_*`,
- each persona's turn context contains the other persona's prior turns,
- projected msgs carry `msg:user_name` per sender.

Fails if turns mint separate sessions per direction or per message, or
if either side's context misses the other's msgs.

## Notes

- Design decision embedded in the challenge: is a2a-room a
  *conversation* on the existing turn path (mailbox message → turn →
  reply) or a first-class room primitive? Steelman: reuse the turn path
  with `conversation=a2a:<personaA>:<personaB>` — same machinery, zero
  new session semantics.
- `handle_a2a_mail` currently proxies board mailbox ops; adding turn
  dispatch there changes its "dumb proxy" character — worth deciding
  explicitly, per the maintainer's architecture concern.

Reopened 2026-12-29: `A2ARoomStore` is a tested library. The relay still handles a2a mail without a conversation key. Next: dispatch a2a turns through it.

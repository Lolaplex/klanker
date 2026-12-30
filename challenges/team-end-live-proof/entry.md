---
name: team-end-live-proof
area: brain
needs: []
accept: with a real model one team reaches the third check and sums up without a question and one failed team wakes the main chat by itself
surface: any
status: open
evidence: C
provenance: klanker@b8e9b3e
---

# team-end-live-proof

The lead of a team checks every 12 messages whether going on is worth it and
sums up after the third check (36). When a team started from the main chat
fails, the main chat gets a turn of its own. Both are covered by tests only.

Seen live with a real model on 2026-12-30: a team that ended by itself, a
check (set to 2 messages) after which the lead went on and then closed after
5, a result card without a model call, and a turn for a next step.

## Acceptance

Two runs in the running app with a real model. The stored chat decides:

1. A team with a small check value and a task that does not settle: exactly
   one `[team] Last word:` after the third check, no question to the person.
2. A team whose turn fails: a result card marked as failed, then one turn of
   the main chat.

## Notes

Code: `src/klanker/teams.py` (`next_step`), `src/klanker/chat_results.py`.

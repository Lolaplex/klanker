---
name: team-personal-agents
area: serve
needs: []
accept: a personal agent can be picked in the start sheet of a team and answers in that team chat
surface: web
status: open
evidence: C
provenance: klanker@b8e9b3e
---

# team-personal-agents

The sheet "New team chat" offers the agents of the workspace only. Personal
agents of the person are missing, so a team with one of them cannot be
started there.

## Acceptance

Pick a personal agent and one of the workspace, start, and see an answer of
both in the chat. Nothing about the personal agent may reach another person
who shares the workspace.

## Notes

The sheet gets its list from `App.tsx` (`tree.treePersonas`). Decide first
whether a personal agent is used in place or copied into the workspace; the
second one would share it.

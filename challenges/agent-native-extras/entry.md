---
name: agent-native-extras
area: relay
needs: []
accept: a turn led by an external agent shows its todo list, its slash commands and its usage in the same places where a built-in model shows them
surface: any
status: open
evidence: V
provenance: agents-relay acp.py: only message, thought and tool call updates are handled
---

# agent-native-extras

External agents over ACP send plans, available commands, mode changes and usage. The relay drops all of them. In a plain chat they are also not told the user's profile; only orchestrator turns get rules and role text.

## Acceptance

Record a session of two different agents, replay it against the relay and compare what arrives in the interface.

## Notes

One interface for all. An extra appears when the agent sends it, there is no second chat design.

Done: the todo list (one row that updates in place, visible in the chat) and the tokens of a turn, built from a recorded Devin session. Open: slash commands, mode changes, the cost (ACP only gives a total for the whole session), the profile in plain chats, and a second agent as proof.

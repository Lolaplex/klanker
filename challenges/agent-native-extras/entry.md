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

External agents over ACP send plans, available commands, mode changes and usage. The relay used to drop all of them.

## Acceptance

Record a session of two different agents, replay it against the relay and compare what arrives in the interface.

## Notes

One interface for all. An extra appears when the agent sends it, there is no second chat design.

Done, built from recorded Devin sessions: the todo list (one row that updates in place), tokens, the slash commands in the menu of the chat, the cost when the agent reports a session total, a refused model or setting as a failed step, and the user's profile in every chat of that user.

Left out on purpose: a mode the agent switches to by itself. The mode a person picked is set again before every turn, so there is one truth.

Open: a second agent as proof. It needs one that is installed and signed in.

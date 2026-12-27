---
name: agent-switch-mid-chat
area: relay
needs: []
accept: in one chat the model changes from built-in to external agent A to external agent B and back; each answer refers correctly to something said under the previous one
surface: any
status: landed
evidence: V
provenance: agents-relay acp.py run path: a new agent session starts without earlier messages
---

# agent-switch-mid-chat

The model switcher offers models and external agents in one list. A switch keeps the chat on screen, but an external agent that joins later knows nothing of what was said before, and one that returns misses what happened meanwhile. Klanker owns the history, so it can hand over the gap.

## Acceptance

Before a turn the relay compares the last message the agent session has seen with the chat and sends the missing part once: recent messages in full, older ones as a summary.

## Notes

This makes agents interchangeable, so no chat has to be locked to one agent. What the agent keeps for itself, such as files it has read or its own subagents, cannot move and is re-read.

Landed in agents-relay#163 (`acp.py`): each agent keeps its own session per chat and gets the messages it missed once before its next turn. Tested with fake agents (`TestAgentsTakeTurns`), not with two real ones yet.

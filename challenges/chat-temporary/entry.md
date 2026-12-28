---
name: chat-temporary
area: serve
needs: []
accept: a temporary chat leaves no trace row, no store row and no memory entry on any device after it is closed
surface: web
status: open
evidence: M
provenance: code check klanker@90e1e5c: nothing found
---

# chat-temporary

There is no chat that is not stored, synced and remembered.

## Acceptance

Compare store, traces and memory before and after such a chat, on two devices.

## Notes

Must also cover the session files of external agents, or say honestly that it does not.

Done: a switch in the empty chat. The id of the chat (`ses_tmp…`) decides where everything goes, so no later answer can store something by accident. Measured with a real model on one computer: after leaving, neither the text nor the chat is in any file of the host folder; only the id is in the request log.

Open: the same look on a second device, and a chat with an external agent. Its own files are not covered, the interface says so.

---
name: mail-and-connectors
area: serve
needs: [plugin-invocation-bridge]
accept: a mailbox and one more account are connected in the interface, and a chat finds, summarises and drafts a reply without sending it
surface: any
status: open
evidence: M
provenance: code check klanker@90e1e5c: no mail reader
---

# mail-and-connectors

Calendar is connected (agents-calendar). Mail, contacts and cloud files are not.

## Acceptance

Sending always needs an approval that shows recipient and text.

## Notes

Accounts belong to the user, not to a workspace. Prefer existing MCP servers over own clients.

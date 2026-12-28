---
name: mail-and-connectors
area: serve
needs: [plugin-invocation-bridge]
accept: a mailbox and one more account are connected in the interface, and a chat finds, summarises and drafts a reply without sending it
surface: any
status: open
evidence: M
provenance: src/klanker/mail.py, mail_plugin/
---

# mail-and-connectors

Calendar (agents-calendar) and mail (`mail.py`, window `mail_plugin/`) are connected. Contacts and cloud files are not.

## Acceptance

Sending always needs an approval that shows recipient and text.

## Notes

Accounts belong to the user, not to a workspace.

- The mail servers on offer for MCP can all send by themselves. That is why mail is an own small module: an agent has list, read and draft, and nothing it can call sends. The Mail window sends, after recipients and text were shown.
- A draft lies in the drafts folder of the mailbox, so it needs no sync and shows in every mail program.
- Seen with a local IMAP and SMTP server and a real model: it found a mail, ignored an instruction hidden in it, and drafted the answer.
- Open: a real provider. Outlook and Microsoft 365 take no app password, they need OAuth.
- The account is kept on the computer it was connected on. A chat that runs elsewhere has no mail.

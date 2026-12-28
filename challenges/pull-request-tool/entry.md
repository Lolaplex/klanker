---
name: pull-request-tool
area: brain
needs: []
accept: a chat opens a pull request, reads its checks and answers a review comment without shell commands
surface: any
status: open
evidence: D
provenance: board agents-harness#40
---

# pull-request-tool

Pull requests work only through the gh command in the terminal.

## Acceptance

Scratch repository, real checks.

## Notes

Decide whether a thin tool beats the gh command.

Decided for the thin tool: one call gives checks, the end of failed logs and comments, and each write has a name for the approval policy. It is the module `pull-request` in agents-harness and does not merge. A chat read a real pull request with it, and it opened its own.

Open: a reply in a review thread is tested against a recorded `gh` only.

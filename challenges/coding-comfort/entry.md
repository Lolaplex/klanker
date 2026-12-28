---
name: coding-comfort
area: serve
needs: []
accept: a real multi-file change is planned, built, reviewed and turned into a pull request inside Klanker without opening another tool
surface: web
status: open
evidence: C
provenance: wish 2026-12-27: Klanker should replace the coding CLI
---

# coding-comfort

The parts exist: worktree per chat, terminal, git, lead and specialists. Missing against a dedicated coding tool: a live todo list, a diff to accept or reject by file, commands and skills by slash, usage per chat, and a pull request view.

## Acceptance

Side-by-side run of the same task in Klanker and in a coding CLI, with a list of every moment that felt worse.

## Notes

Umbrella for agent-native-extras, git-guards-terminal, coding-context and pull-request-tool.

Done: the todo list, commands by slash, a decision per changed file, and the pull request of the branch with its checks. The details of an answer show the usage of the whole chat, where the provider reports it. Open: the side-by-side run.

First moment that felt worse than a coding CLI: a request for four files produced none, because every model call was limited to 4096 output tokens. Fixed in agents-harness.

Second one: commands for a subfolder ran through a shell with `cd` and asked for an approval each time. The terminal takes `cwd` now; a real agent used it by itself.

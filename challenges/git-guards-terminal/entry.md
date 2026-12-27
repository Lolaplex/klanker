---
name: git-guards-terminal
area: brain
needs: []
accept: a force push typed into the terminal tool is refused with the same message as in the git tool
surface: any
status: landed
evidence: D
provenance: board agents-harness#39
---

# git-guards-terminal

The guards for git apply to the git tool only. The same command in the terminal passes.

## Acceptance

Run the guard cases of the git tool through the terminal.

## Notes

Landed in agents-harness (`runner/shell_git.py`), see `evidence/`. It reads the command line. A script file or an alias that pushes is not seen, and neither are commands an external agent runs in its own shell.

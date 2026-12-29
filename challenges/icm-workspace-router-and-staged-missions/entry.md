---
name: icm-workspace-router-and-staged-missions
area: brain
needs: [icm-ecosystem-system-map]
accept: ".venv/bin/python -m pytest -q -W default tests/test_prompt.py tests/test_mission_router.py"
surface: daemon
status: open
evidence: M
provenance: klanker@3c5c5f1
---

# icm-workspace-router-and-staged-missions

Adopt the two highest-leverage ICM (Interpretable Context Methodology) primitives natively inside Klanker workspaces without overengineering spontaneous chats or replacing Klanker's real-time daemon runtime.

## Scope

1. **Router-First Workspace Context (`WORKSPACE.md`, ≤ 60 lines):**
   - Auto-maintained compact router card per workspace summarizing purpose, active missions, specialists, linked repos, and shelves (pointers only, never raw content dumps).
   - Turn prompt assembly injects `WORKSPACE.md` first and lets the agent pull deeper files/memory on demand (*"Prevent, don't compress"*), keeping routine turns leaner and sharper.
2. **Optional Staged File-Backed Missions (`01_…`, `02_…`, `CONTEXT.md`, `check.md`):**
   - Keep spontaneous 1-turn chats and ad-hoc missions unchanged.
   - Add an opt-in `staged` mission template where repeatable multi-step workflows (Research → Spec → Draft → Review) store human-editable stage outputs as plain markdown files inside the workspace (replicated via `ufilesync`).
   - Each stage defines a `CONTEXT.md` contract (`Inputs`, `Process`, `Outputs`, `Check`) and terminates at a deterministic check (script, small-model verifier, or existing `NeedsYou` human approval gate) writing `check.md` (`pass` / `fail: <reason>`).
   - Any Specialist or subagent entering a stage passes the ICM Walk Test cold in ≤ 3 file reads.

Reopened 2026-12-29: `render_workspace_router_card`, `sync_workspace_router_card`, and `scaffold_staged_topic` have zero non-test callers; `prompt.py` does not inject `WORKSPACE.md` first.

2026-12-29 status note: the unconnected `scaffold_staged_topic` and `trigger_stage_needs_you` helpers were removed; read-only staged-topic inspection remains.

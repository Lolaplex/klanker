---
kind: object
name: surface
repos: [klanker, agents-workspace, agents-memory]
anchors:
  - klanker:src/klanker/surface.py:SurfaceSpec
  - klanker:src/klanker/surface.py:read_surface
  - klanker:src/klanker/surface.py:validate_surface
  - klanker:src/klanker/surface.py:validate_write
  - klanker:src/klanker/config_sense.py:surface_report
  - klanker:src/klanker/router.py:render_workspace_router
  - klanker:src/klanker/router.py:router_prompt_block
  - klanker:src/klanker/surface.py:apply_patch
  - klanker:src/klanker/staged_topics.py:scaffold_staged_topic
  - klanker:src/klanker/staged_topics.py:inspect_staged_topics
  - klanker:src/klanker/staged_topics.py:trigger_stage_needs_you
---
# Workspace Surface

The surface is the declarative contract for which files and directories belong to a workspace (or user plane) root: required entries, size/count budgets, and boundary rules. `check_surface` validates a root against a `SurfaceSpec` and reports issues, warnings, and quarantined entries that fall outside the contract.

## Source of Truth

- `SurfaceSpec` in klanker defines the declarative shape: expected entries, limits, and what counts as out-of-bounds.
- `WORKSPACE_SURFACE` is the canonical spec for workspace roots; user-plane roots carry their own spec variant.
- `read_surface`/`validate_surface` produce the measured report: `ok`, `entry_count`, `error_count`, `warning_count`, `quarantined`, `issues`.
- `validate_write` is the pre-write gate: a write that violates the surface contract is refused before it lands.

## Writers & Readers

- `klanker surface check [--workspace ID] [--json]` reads the surface and prints validation results; exit code `0` on ok, `1` on failed.
- `Nucleus.sense()` folds `surface_report()` into the host topology summary, so every sense pass carries the workspace surface verdict.
- Sync and migration machinery read the surface contract to decide which files are part of the portable plane and which are host-local residue.

## Invariants

- Quarantined entries are never silently deleted or synced; they are reported, loudly.
- A contract mismatch is an error or warning in the report — never a client-side workaround that papers over the boundary.
- Surface validation is read-only; it never mutates the root it inspects.
- Missing or malformed surface files fail closed within the report, not open.

## Workspace Router

The Workspace Router is a computed, unsynced orientation block: a short (≤ 60 lines) digest of the workspace's live layout — personas, inbox, memory, sessions, artifacts — rendered on demand by `render_workspace_router` in `src/klanker/router.py`. It is never written into workspace files and never enters the op log or sync fan-out; it exists only inside prompts and cache keys.

- `router_prompt_block(ws)` is the one shared injection function. Both the full prompt path (`src/klanker/prompt.py` `build_system_prompt`) and the fast-turn path (`src/klanker/fast_turn.py` `_build_fast_system_prompt`) call it behind a fail-open guard: if rendering fails, the prompt ships without the block, never broken.
- `system_prompt_cache_key` folds in `router_enabled` and `router_hash` (`router_cache_fingerprint`), so any change in the computed router input invalidates the cached prompt instead of serving a stale map.
- Rollback: `KLANKER_ROUTER=0` disables injection entirely (`router_enabled()` false).
- Inspection: `klanker workspace router [--workspace ID] [--json]` prints the computed block or its JSON payload for a workspace without running a turn.

## Staged Topics

Staged topics are an opt-in, file-backed workflow layer under `topics/<topic_id>/<stage>/` inside the workspace root. Each stage carries `CONTEXT.md` (stage intent and inputs), `check.md` (the falsifying stage gate), and `out/` (stage outputs). Because everything is plain files inside the workspace, stages inherit surface validation, sync, and quarantine behavior for free — there is no second persistence channel.

- `scaffold_staged_topic` in `src/klanker/staged_topics.py` creates the topic skeleton; `inspect_staged_topics` reads the tree back into `TopicWorkflowSnapshot` objects (topic id, title, current stage, status, `needs_you` reason) without ever mutating it.
- Stage files evolve through atomic multi-file `apply_patch` in `src/klanker/surface.py`: a patch is validated as a whole and either lands completely or not at all — zero disk writes on any validation error. Omitted files are inherited unchanged from the prior state, and a file mapped to `None` is deleted.
- The `check.md` gate is the bridge into operator attention: a `fail: <reason>` verdict triggers `trigger_stage_needs_you`, which flips the topic into the `needs_you` blocker state with the fail reason attached. The blocker clears only when the stage's check transitions again.
- Router integration: `render_workspace_router` merges active staged topics with read-only store missions into the `Active topics:` block, deduplicated by `topic_id == mission_id`. Entries render as `- <title> [stage <stage> · <status>]`, or `- <title> [stage <stage> · needs_you: <reason>]` for blockers. Done topics are omitted, and because `router_cache_fingerprint` hashes the rendered router plus the surface tree, any `pending` → `pass`/`fail:` transition invalidates cached prompts immediately.

## What Breaks If Changed

Weakening the rules budget lets unbounded residue accumulate inside portable planes and bloats sync. Treating quarantine as deletion loses operator data. Letting writers bypass `validate_write` reintroduces boundary violations that the checker can only report after the fact. Dropping the surface from `sense` hides drift from the one probe operators actually run.

Next: [workspace](workspace.md), [user plane](user-plane.md).

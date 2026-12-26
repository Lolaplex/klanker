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

## What Breaks If Changed

Weakening the rules budget lets unbounded residue accumulate inside portable planes and bloats sync. Treating quarantine as deletion loses operator data. Letting writers bypass `validate_write` reintroduces boundary violations that the checker can only report after the fact. Dropping the surface from `sense` hides drift from the one probe operators actually run.

Next: [workspace](workspace.md), [user plane](user-plane.md).

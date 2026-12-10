"""Durable capability-decision audit trail for the abi/v1 kernel.

Follows the existing append-only JSONL audit convention used by
``<host>/session-gate.jsonl``: one JSON object per line, ``ts`` plus the
decision fields, opened and closed per append so a crash can never leave a
half-buffered record.

Scope rules:

- Workspace-scoped decisions (override pin/unpin, invoke denials, workspace
  plugin provides registration/collisions) append to
  ``<ws>/capability-audit.jsonl`` — a workspace-root file, so it is neither
  in a synced dir domain nor in the host run domain.
- Kernel-global decisions (host/core provider registration, global
  declaration collisions) append to ``<host>/capability-audit.jsonl``.

Audit integrity is fail-loud: a record that cannot be appended raises
``VerbError("internal")`` rather than letting a security-relevant decision
happen unrecorded.  Collision paths are the deliberate exception — the
refusal itself must not depend on the audit file, so a failed audit write is
attached to the collision error details instead of replacing it.
"""
from __future__ import annotations

import json
import threading
import time
from pathlib import Path
from typing import Any

from .errors import VerbError

AUDIT_FILENAME = "capability-audit.jsonl"


class CapabilityAuditLog:
    """Append-only JSONL record of capability graph decisions."""

    def __init__(self, host):
        self.host = host
        self._lock = threading.Lock()

    def path_for(self, workspace_id: str | None) -> Path:
        if workspace_id:
            workspace = self.host.workspace(workspace_id)
            return Path(workspace.dir) / AUDIT_FILENAME
        return Path(self.host.dir) / AUDIT_FILENAME

    def record(self, kind: str, *, workspace_id: str | None = None, **fields: Any) -> dict[str, Any]:
        """Append one decision row; raise ``internal`` on persistence failure."""
        row: dict[str, Any] = {"ts": int(time.time()), "kind": kind, **fields}
        if workspace_id is not None:
            row["workspace_id"] = workspace_id
        path = self.path_for(workspace_id)
        line = json.dumps(row, separators=(",", ":"), sort_keys=True) + "\n"
        with self._lock:
            try:
                path.parent.mkdir(parents=True, exist_ok=True)
                with open(path, "a", encoding="utf-8") as fh:
                    fh.write(line)
            except OSError as exc:
                raise VerbError(
                    "internal",
                    "capability audit record could not be persisted",
                    {"path": str(path), "kind": kind},
                ) from exc
        return row

    def read(self, workspace_id: str | None = None) -> list[dict[str, Any]]:
        """Read back the audit rows for a scope (test/review seam)."""
        path = self.path_for(workspace_id)
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except FileNotFoundError:
            return []
        except OSError as exc:
            raise VerbError("internal", "capability audit log is unreadable", {"path": str(path)}) from exc
        rows: list[dict[str, Any]] = []
        for line in lines:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
        return rows

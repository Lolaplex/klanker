"""abi/v1 projection of the existing agents-relay approval record store."""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from .errors import VerbError
from .events import deepcopy_json

APPROVAL_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")


class ApprovalStore:
    """Workspace-facing view over ``<host>/run/approvals``.

    The mutation path delegates to agents-relay's public ``record_decision``
    API so lock files, atomic writes, web/SSE resolution, notification
    resolution, and cross-device mirror hooks all keep their existing
    semantics.  Because that API resolves its directory from process
    environment rather than an explicit Host, the adapter fails closed when
    the explicit kernel host and ambient relay host differ; it does not
    implement a second inbox.
    """

    def __init__(self, host, relay_config=None):
        self.host = host
        self.relay_config = relay_config

    def _config(self):
        if self.relay_config is not None:
            return self.relay_config
        try:
            from agents_relay.config import RelayConfig
        except Exception as exc:
            raise VerbError(
                "missing_capability",
                "agents-relay approval config is not importable",
                {"surface": "approval.respond", "error": f"{type(exc).__name__}: {exc}"},
            ) from exc
        return RelayConfig.from_env()

    def _check_ambient_host_boundary(self) -> None:
        """Fail closed if relay's host-owned decision API would target another host.

        ``agents_relay.state.approval_dir`` deliberately ignores RelayConfig and
        resolves ``Host.from_env()``.  The kernel accepts an explicit Host for
        test/embedding isolation, so before using relay's public decision API we
        prove both host resolutions name the same approval directory.  Writing
        or mirroring a decision into a different host would be worse than
        reporting this surface unavailable.
        """
        try:
            from agents_workspace import Host

            ambient = Host.from_env()
            same = Path(ambient.run).resolve(strict=False) == Path(self.host.run).resolve(strict=False)
        except Exception as exc:
            raise VerbError(
                "missing_capability",
                "cannot resolve agents-relay host approval boundary",
                {"surface": "approval.respond", "error": f"{type(exc).__name__}: {exc}"},
            ) from exc
        if not same:
            raise VerbError(
                "missing_capability",
                "explicit kernel host differs from agents-relay ambient host; approval decision hooks would target the wrong host",
                {"surface": "approval.respond", "kernel_host": str(self.host.dir), "ambient_host": str(ambient.dir)},
            )

    @property
    def root(self) -> Path:
        return Path(self.host.run) / "approvals"

    def _path(self, approval_id: str) -> Path:
        if not APPROVAL_ID_RE.match(approval_id or ""):
            raise VerbError("invalid_request", "approval_id is invalid", {"approval_id": approval_id})
        return self.root / f"{approval_id}.json"

    @staticmethod
    def _read(path: Path) -> dict[str, Any] | None:
        try:
            from agents_relay.state import read_json
        except Exception as exc:
            raise VerbError(
                "missing_capability",
                "agents-relay approval store helpers are not importable",
                {"surface": "approval.store", "error": f"{type(exc).__name__}: {exc}"},
            ) from exc
        row = read_json(path)
        return row if isinstance(row, dict) else None

    @staticmethod
    def _project(record: dict[str, Any]) -> dict[str, Any]:
        request = record.get("request") if isinstance(record.get("request"), dict) else {}
        tool = str(request.get("tool") or "")
        kind = str(request.get("kind") or "").strip()
        if not kind:
            kind = "exec" if tool.startswith("mcp.terminal") else (tool or "unknown")
        legacy_status = str(record.get("status") or "pending")
        status = {
            "pending": "pending",
            "approved": "allowed",
            "denied": "denied",
            "timeout": "expired",
        }.get(legacy_status, legacy_status if legacy_status in {"pending", "allowed", "denied", "expired"} else "expired")
        summary = str(request.get("summary") or "").strip()
        if not summary:
            argv = request.get("argv")
            if isinstance(argv, list) and argv:
                summary = " ".join(str(item) for item in argv[:6])
            elif isinstance(request.get("command"), str):
                summary = str(request["command"])
            else:
                summary = tool or "approval request"
        detail = request.get("args") if isinstance(request.get("args"), dict) else deepcopy_json(request)
        row: dict[str, Any] = {
            "id": str(record.get("id") or ""),
            "kind": kind,
            "status": status,
            "summary": summary,
            "detail": detail,
        }
        workspace = str(record.get("workspace") or request.get("workspace") or "").strip()
        if workspace:
            row["workspace_id"] = workspace
        session = str(record.get("session") or request.get("session") or "").strip()
        if session:
            row["session_id"] = session
        requester = str(record.get("requester_id") or record.get("requester_provider") or "").strip()
        if requester:
            row["requested_by"] = requester
        if isinstance(record.get("created_at"), (int, float)):
            row["created_at"] = float(record["created_at"])
        return row

    def list(self, workspace_id: str) -> dict[str, Any]:
        rows: list[dict[str, Any]] = []
        root = self.root
        if root.is_dir():
            for path in sorted(root.glob("*.json")):
                record = self._read(path)
                if record is None:
                    continue
                projected = self._project(record)
                if projected.get("workspace_id") in {workspace_id, None} or "workspace_id" not in projected:
                    rows.append(projected)
        rows.sort(key=lambda row: row["id"])
        return {"approvals": rows}

    def get(self, approval_id: str) -> dict[str, Any]:
        path = self._path(approval_id)
        record = self._read(path)
        if record is None:
            raise VerbError("not_found", "approval not found", {"approval_id": approval_id})
        return {"approval": self._project(record)}

    def respond(self, approval_id: str, allow: bool, remember: bool, pattern: str | None, caller_id: str) -> dict[str, Any]:
        path = self._path(approval_id)
        record = self._read(path)
        if record is None:
            raise VerbError("not_found", "approval not found", {"approval_id": approval_id})
        if str(record.get("status") or "") != "pending":
            projected = self._project(record)
            raise VerbError(
                "conflict",
                "approval is already decided",
                {"approval_id": approval_id, "status": projected["status"]},
            )
        self._check_ambient_host_boundary()
        try:
            from agents_relay.approvals import record_decision
        except Exception as exc:
            raise VerbError(
                "missing_capability",
                "agents-relay approval decision API is not importable",
                {"surface": "approval.respond", "error": f"{type(exc).__name__}: {exc}"},
            ) from exc
        try:
            updated = record_decision(
                self._config(),
                approval_id,
                status="approved" if allow else "denied",
                note="approved" if allow else "denied",
                decided_by=caller_id,
                remember=bool(remember),
                allow_pattern=pattern or "",
            )
        except TimeoutError as exc:
            raise VerbError("timeout", "approval record lock timed out", {"approval_id": approval_id}) from exc
        if updated is None:
            # A concurrent decider won the race.  Re-read to distinguish that
            # conflict from deletion and return the stable abi/v1 shape.
            current = self._read(path)
            if current is None:
                raise VerbError("not_found", "approval not found", {"approval_id": approval_id})
            raise VerbError(
                "conflict",
                "approval is already decided",
                {"approval_id": approval_id, "status": self._project(current)["status"]},
            )
        return {
            "approval_id": approval_id,
            "status": "allowed" if allow else "denied",
            "remember": bool(remember),
            "pattern": pattern,
        }

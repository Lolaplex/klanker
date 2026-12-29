"""Opt-in staged topic workflows.

A staged topic is plain workspace-surface evidence under ``topics/``: a
small README, one context contract per stage, stage outputs, and an explicit
check verdict. This module only interprets that surface; it does not
import harness internals or invent a second orchestration substrate.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

from . import surface as _surface
from .surface import (
    WORKSPACE_SURFACE,
    quarantined_paths,
    read_surface,
    validate_surface,
)


@dataclass(frozen=True)
class StageSnapshot:
    stage: str
    has_context: bool
    check_status: str
    check_reason: str
    outputs: tuple[str, ...]
    context_path: str
    check_path: str


@dataclass(frozen=True)
class TopicWorkflowSnapshot:
    topic_id: str
    title: str
    stages: tuple[StageSnapshot, ...]
    current_stage: str
    status: str
    needs_you_reason: str


def _parse_check_md(content: str) -> tuple[str, str]:
    parser = getattr(_surface, "parse_check_md", None)
    if parser is not None:
        return parser(content)
    text = (content or "").strip()
    lowered = text.lower()
    if lowered == "pass":
        return "pass", ""
    if lowered.startswith("fail:"):
        return "fail", text.split(":", 1)[1].strip()
    if lowered == "fail":
        return "fail", ""
    return "invalid", "check.md must contain 'pass' or 'fail: <reason>'"


def _first_heading(markdown: str) -> str:
    for line in (markdown or "").splitlines():
        if line.startswith("# "):
            return line[2:].strip()
    return ""


def inspect_staged_topics(ws_dir: Path) -> list[TopicWorkflowSnapshot]:
    """Project staged-topic surface files into immutable workflow snapshots."""

    tree = read_surface(Path(ws_dir), WORKSPACE_SURFACE)
    issues = validate_surface(tree, WORKSPACE_SURFACE)
    quarantined = set(quarantined_paths(issues))

    topic_rows: dict[str, dict[str, Any]] = {}
    for key in sorted(tree.entries):
        entry = tree.entries[key]
        if entry.domain != "topics" or key in quarantined:
            continue
        parts = entry.rel.split("/")
        if not parts or not parts[0]:
            continue
        topic_id = parts[0]
        row = topic_rows.setdefault(
            topic_id, {"title": "", "stages": {}})
        if len(parts) == 2 and parts[1] == "README.md":
            row["title"] = _first_heading(entry.content)
            continue
        if len(parts) < 3:
            continue
        stage_name = parts[1]
        filename = parts[-1]
        stage = row["stages"].setdefault(stage_name, {
            "has_context": False,
            "check_status": "pending",
            "check_reason": "",
            "outputs": [],
            "context_path": "",
            "check_path": "",
        })
        if len(parts) == 3 and filename == "CONTEXT.md":
            stage["has_context"] = True
            stage["context_path"] = key
        elif len(parts) == 3 and filename == "check.md":
            status, reason = _parse_check_md(entry.content)
            stage["check_status"] = status
            stage["check_reason"] = reason
            stage["check_path"] = key
        elif len(parts) == 4 and parts[2] == "out" and filename.endswith(".md"):
            stage["outputs"].append(key)

    snapshots: list[TopicWorkflowSnapshot] = []
    for topic_id in sorted(topic_rows):
        row = topic_rows[topic_id]
        stages: list[StageSnapshot] = []
        for stage_name in sorted(row["stages"]):
            raw = row["stages"][stage_name]
            stages.append(StageSnapshot(
                stage=stage_name,
                has_context=bool(raw["has_context"]),
                check_status=str(raw["check_status"]),
                check_reason=str(raw["check_reason"]),
                outputs=tuple(sorted(raw["outputs"])),
                context_path=str(raw["context_path"]),
                check_path=str(raw["check_path"]),
            ))

        current_stage = ""
        if stages:
            unfinished = next(
                (stage for stage in stages if stage.check_status != "pass"), None)
            current_stage = unfinished.stage if unfinished else stages[-1].stage

        failed = next(
            (stage for stage in stages if stage.check_status == "fail"), None)
        invalid = next(
            (stage for stage in stages if stage.check_status == "invalid"), None)
        if failed is not None:
            status, needs_reason = "needs_you", failed.check_reason
        elif invalid is not None:
            status, needs_reason = "invalid", invalid.check_reason
        elif stages and all(stage.check_status == "pass" for stage in stages):
            status, needs_reason = "done", ""
        elif any(
            stage.check_status == "pass" or stage.outputs for stage in stages
        ):
            status, needs_reason = "running", ""
        else:
            status, needs_reason = "pending", ""

        snapshots.append(TopicWorkflowSnapshot(
            topic_id=topic_id,
            title=row["title"] or topic_id,
            stages=tuple(stages),
            current_stage=current_stage,
            status=status,
            needs_you_reason=needs_reason,
        ))
    return snapshots

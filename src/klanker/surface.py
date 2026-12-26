"""Workspace and user file-surface validation kernel.

The surface is the thin read/validate layer over synchronized file domains.
It deliberately treats generated projection files as replicated evidence,
not as write surfaces, so bad replicas can be quarantined without crashing
sync or prompt assembly.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any

from agents_memory.rules import budget_problems, parse_rules
from agents_workspace.fileoverlay import effective_entries, is_projection_part
from agents_workspace.linkguard import scan_blocked

from .ufilesync import (
    USER_FILE_DOMAINS,
    WORKSPACE_FILE_DOMAINS,
    UfileDomain,
    _spec_accepts,
)

_HARD_RULES_MAX_CHARS = 2000

_FORBIDDEN_FILENAMES = frozenset({
    "workspace.json",
    "store.db",
    "store.db-wal",
    "store.db-shm",
    "tick-state.json",
})
_RESERVED_SPECIALIST_IDS = frozenset({"main_client", "main_id"})
_WEAK_SKILL_DESCRIPTIONS = frozenset({"skill", "helper", "todo", "misc", "utility"})
_REQUIRED_CONTEXT_SECTIONS = ("inputs", "process", "outputs", "check")
_STAGE_DIR_RE = re.compile(r"^[0-9]{2}[a-z]?_[a-z0-9][a-z0-9_-]*$")


@dataclass(frozen=True)
class SurfaceSpec:
    name: str
    domains: tuple[UfileDomain, ...]
    block_user_privacy: bool = False


WORKSPACE_SURFACE = SurfaceSpec(
    "workspace", WORKSPACE_FILE_DOMAINS, block_user_privacy=True)
USER_SURFACE = SurfaceSpec(
    "user", USER_FILE_DOMAINS, block_user_privacy=False)


@dataclass(frozen=True)
class SurfaceEntry:
    domain: str
    rel: str
    path: Path
    content: str
    source: str
    sha256: str
    size: int


@dataclass(frozen=True)
class SurfaceTree:
    root: Path
    spec_name: str
    entries: dict[str, SurfaceEntry]
    blocked_links: list[str]


@dataclass(frozen=True)
class SurfaceIssue:
    code: str
    severity: str
    path: str
    message: str
    domain: str = ""
    source: str = ""

    def to_dict(self) -> dict[str, str]:
        return {
            "code": self.code,
            "severity": self.severity,
            "path": self.path,
            "message": self.message,
            "domain": self.domain,
            "source": self.source,
        }


def parse_skill_frontmatter(text: str) -> tuple[dict[str, str], str]:
    """Parse simple YAML-like ``---`` frontmatter without depending on PyYAML."""

    lines = (text or "").splitlines()
    if not lines or lines[0].strip() != "---":
        return {}, text
    end = -1
    for idx in range(1, len(lines)):
        if lines[idx].strip() == "---":
            end = idx
            break
    if end < 0:
        return {}, text

    meta: dict[str, str] = {}
    current_key = ""
    for raw in lines[1:end]:
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        if raw[:1].isspace() and current_key:
            continuation = raw.strip()
            if continuation:
                meta[current_key] = (
                    meta[current_key] + " " + continuation).strip()
            continue
        if ":" not in raw:
            current_key = ""
            continue
        key, value = raw.split(":", 1)
        key = key.strip()
        if not key:
            current_key = ""
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
            value = value[1:-1]
        meta[key] = value
        current_key = key
    body = "\n".join(lines[end + 1:])
    if text.endswith("\n") and body:
        body += "\n"
    return meta, body


def _issue(
    code: str,
    severity: str,
    path: str,
    message: str,
    *,
    domain: str = "",
    source: str = "",
) -> SurfaceIssue:
    return SurfaceIssue(
        code=code, severity=severity, path=path, message=message,
        domain=domain, source=source)


def _iter_walk_candidates(dom_root: Path):
    for dirpath, dirnames, filenames in os.walk(dom_root):
        base = Path(dirpath)
        for name in list(dirnames):
            yield base / name
        for name in filenames:
            yield base / name


def read_surface(root: Path, spec: SurfaceSpec) -> SurfaceTree:
    """Read the effective source+projection union for one surface."""

    root = Path(root)
    entries: dict[str, SurfaceEntry] = {}
    blocked_links: list[str] = []
    for dom in spec.domains:
        dom_root = root / dom.name
        if not dom_root.is_dir():
            continue
        if scan_blocked(dom_root, dom_root):
            blocked_links.append(dom.name)
            continue
        for candidate in _iter_walk_candidates(dom_root):
            try:
                if scan_blocked(candidate, dom_root):
                    rel = candidate.relative_to(dom_root).as_posix()
                    blocked_links.append(f"{dom.name}/{rel}")
            except (OSError, ValueError):
                continue

        try:
            effective = effective_entries(dom_root)
        except OSError:
            effective = {}
        for rel, eff in sorted(effective.items()):
            if not _spec_accepts(dom, rel):
                continue
            key = f"{dom.name}/{rel}"
            try:
                if scan_blocked(eff.path, dom_root):
                    blocked_links.append(key)
                    continue
                raw = eff.path.read_bytes()
            except OSError:
                continue
            text = raw.decode("utf-8", errors="replace")
            entries[key] = SurfaceEntry(
                domain=dom.name,
                rel=rel,
                path=eff.path,
                content=text,
                source=eff.origin,
                sha256=hashlib.sha256(raw).hexdigest(),
                size=len(raw),
            )
    return SurfaceTree(
        root=root,
        spec_name=spec.name,
        entries=entries,
        blocked_links=sorted(set(blocked_links)),
    )


def _render_memory_rules(rules: list[str]) -> str:
    return "\n".join(
        ["<memory_rules>"]
        + [f"- {rule}" for rule in rules]
        + ["</memory_rules>"])


def _json_object(content: str) -> tuple[dict[str, Any] | None, str]:
    try:
        data = json.loads(content)
    except json.JSONDecodeError as exc:
        return None, str(exc)
    if not isinstance(data, dict):
        return None, "top-level JSON value must be an object"
    return data, ""


def parse_check_md(text: str) -> tuple[str, str]:
    """Parse the staged-topic check oracle file."""

    line = ""
    for raw in (text or "").splitlines():
        line = raw.strip()
        if line:
            break
    if not line:
        return "invalid", "check.md is empty"
    lowered = line.lower()
    if lowered == "pass":
        return "pass", ""
    if lowered.startswith("fail:"):
        reason = line[5:].strip()
        if reason:
            return "fail", reason
        return "invalid", "fail: requires a non-empty reason"
    return "invalid", "check.md must be 'pass' or 'fail: <reason>'"


def _missing_context_sections(text: str) -> list[str]:
    found: set[str] = set()
    for raw in (text or "").splitlines():
        match = re.match(r"^#{1,6}\s+(.+?)\s*#*$", raw)
        if match:
            found.add(match.group(1).strip().rstrip(":").lower())
    return [section for section in _REQUIRED_CONTEXT_SECTIONS if section not in found]


def _validate_entry(
    domain: str,
    sub_rel: str,
    content: str,
    *,
    source: str,
    spec: SurfaceSpec,
) -> list[SurfaceIssue]:
    del spec  # Domain shapes are already enforced by validate_write/_spec_accepts.
    path = f"{domain}/{sub_rel}"
    issues: list[SurfaceIssue] = []

    if domain == "skills":
        parts = PurePosixPath(sub_rel).parts
        if len(parts) == 2 and parts[1] == "SKILL.md":
            skill_dir = parts[0]
            meta, _body = parse_skill_frontmatter(content)
            name = str(meta.get("name") or "").strip()
            description = str(meta.get("description") or "").strip()
            if not name:
                issues.append(_issue(
                    "skill_missing_name", "error", path,
                    "skill frontmatter requires a non-empty name",
                    domain=domain, source=source))
            elif name != skill_dir:
                issues.append(_issue(
                    "skill_name_mismatch", "error", path,
                    f"skill name {name!r} does not match directory {skill_dir!r}",
                    domain=domain, source=source))
            if not description:
                issues.append(_issue(
                    "skill_missing_description", "error", path,
                    "skill frontmatter requires a non-empty description",
                    domain=domain, source=source))
            elif len(description) < 20 or description.lower() in (
                    _WEAK_SKILL_DESCRIPTIONS | {skill_dir.lower()}):
                issues.append(_issue(
                    "skill_description_weak", "warning", path,
                    "skill description is too short or generic to guide selection",
                    domain=domain, source=source))

    elif domain == "specialists" and PurePosixPath(sub_rel).suffix.lower() == ".json":
        data, error = _json_object(content)
        if data is None:
            issues.append(_issue(
                "invalid_json", "error", path,
                f"specialist manifest is not a JSON object: {error}",
                domain=domain, source=source))
        else:
            if data.get("role") != "specialist":
                issues.append(_issue(
                    "specialist_invalid_role", "error", path,
                    "specialist manifest role must be 'specialist'",
                    domain=domain, source=source))
            stem = PurePosixPath(sub_rel).stem.strip()
            ident = str(data.get("id") or "").strip()
            if stem in _RESERVED_SPECIALIST_IDS or ident in _RESERVED_SPECIALIST_IDS:
                issues.append(_issue(
                    "specialist_reserved_id", "error", path,
                    "specialist id reserves the main client identity",
                    domain=domain, source=source))

    elif domain == "schedules" and PurePosixPath(sub_rel).suffix.lower() == ".json":
        if PurePosixPath(sub_rel).name == "tick-state.json":
            issues.append(_issue(
                "forbidden_surface_path", "error", path,
                "schedule runtime state is host-local and forbidden",
                domain=domain, source=source))
        else:
            data, error = _json_object(content)
            if data is None:
                issues.append(_issue(
                    "invalid_json", "error", path,
                    f"schedule manifest is not a JSON object: {error}",
                    domain=domain, source=source))

    elif domain == "rules" and PurePosixPath(sub_rel).suffix.lower() == ".md":
        parsed = parse_rules(content)
        for problem in budget_problems(parsed):
            issues.append(_issue(
                "rules_budget_exceeded", "error", path,
                f"rules budget exceeded: {problem}",
                domain=domain, source=source))
        merged = _render_memory_rules(parsed)
        if len(merged) > _HARD_RULES_MAX_CHARS:
            issues.append(_issue(
                "rules_silent_truncation", "warning", path,
                "rendered memory rules exceed the hard fast-turn truncation budget",
                domain=domain, source=source))

    elif domain == "topics":
        parts = PurePosixPath(sub_rel).parts
        if len(parts) < 2:
            issues.append(_issue(
                "topic_invalid_path", "error", path,
                "topic files must live under topics/<topic_id>/...",
                domain=domain, source=source))
        elif len(parts) >= 3:
            if not _STAGE_DIR_RE.match(parts[1]):
                issues.append(_issue(
                    "topic_invalid_stage_name", "error", path,
                    f"stage directory {parts[1]!r} must match NN_name",
                    domain=domain, source=source))
            if len(parts) == 3 and parts[2] == "CONTEXT.md":
                missing = _missing_context_sections(content)
                if missing:
                    issues.append(_issue(
                        "topic_context_missing_sections", "error", path,
                        f"CONTEXT.md missing required sections: {', '.join(missing)}",
                        domain=domain, source=source))
            if len(parts) == 3 and parts[2] == "check.md":
                status, detail = parse_check_md(content)
                if status == "invalid":
                    issues.append(_issue(
                        "topic_check_invalid", "error", path,
                        detail,
                        domain=domain, source=source))
    return issues


def _path_error(rel: str) -> bool:
    raw = str(rel or "")
    if not raw or "\x00" in raw or raw.startswith("/"):
        return True
    win = PureWindowsPath(raw)
    if win.drive or win.is_absolute():
        return True
    if "\\" in raw:
        return True
    return ".." in PurePosixPath(raw).parts


def _validate_path(rel: str, spec: SurfaceSpec) -> list[SurfaceIssue]:
    """Validate path, domain, and privacy boundaries independent of content."""

    raw = str(rel or "")
    if _path_error(raw):
        return [_issue(
            "path_escape", "error", raw,
            "path must be a relative posix surface path without escapes")]
    posix = PurePosixPath(raw)
    parts = posix.parts
    normalized = posix.as_posix()
    if any(is_projection_part(part) for part in parts):
        return [_issue(
            "projection_write_denied", "error", normalized,
            "generated projection entries are read-only replicas")]

    top = parts[0] if parts else ""
    filename = posix.name.lower()
    if top == "modules" or filename in _FORBIDDEN_FILENAMES:
        return [_issue(
            "forbidden_surface_path", "error", normalized,
            "path is outside the synchronized file surface")]
    if spec.block_user_privacy and (
            filename == "user.md" or top.lower() == "user"):
        return [_issue(
            "privacy_wall_violation", "error", normalized,
            "workspace surface must not write user-private memory")]

    domains = {dom.name: dom for dom in spec.domains}
    dom = domains.get(top)
    if dom is None or len(parts) < 2:
        return [_issue(
            "unsupported_domain_path", "error", normalized,
            f"path is not inside a supported {spec.name} surface domain")]
    sub_rel = PurePosixPath(*parts[1:]).as_posix()
    if not _spec_accepts(dom, sub_rel):
        return [_issue(
            "unsupported_domain_path", "error", normalized,
            "path shape is not accepted by its surface domain")]
    return []


def validate_write(rel: str, content: str, spec: SurfaceSpec) -> list[SurfaceIssue]:
    """Validate one proposed surface write before bytes are accepted."""

    path_issues = _validate_path(rel, spec)
    if path_issues:
        return path_issues
    posix = PurePosixPath(str(rel or ""))
    top = posix.parts[0]
    sub_rel = PurePosixPath(*posix.parts[1:]).as_posix()
    return _validate_entry(top, sub_rel, content, source="local", spec=spec)


def validate_surface(tree: SurfaceTree, spec: SurfaceSpec) -> list[SurfaceIssue]:
    """Validate every effective entry while preserving replica provenance."""

    issues: list[SurfaceIssue] = []
    for path in tree.blocked_links:
        issues.append(_issue(
            "blocked_link", "error", path,
            "file surface contains a symlink or reparse-point escape"))
    for key, entry in sorted(tree.entries.items()):
        del key
        issues.extend(_validate_entry(
            entry.domain, entry.rel, entry.content,
            source=entry.source, spec=spec))

    rule_entries = [
        entry for entry in tree.entries.values()
        if entry.domain == "rules"
        and PurePosixPath(entry.rel).suffix.lower() == ".md"]
    if len(rule_entries) > 1:
        all_rules: list[str] = []
        for entry in sorted(rule_entries, key=lambda item: item.rel):
            all_rules.extend(parse_rules(entry.content))
        aggregate_path = "rules"
        for problem in budget_problems(all_rules):
            issues.append(_issue(
                "rules_budget_exceeded", "error", aggregate_path,
                f"aggregate rules budget exceeded: {problem}", domain="rules"))
        if len(_render_memory_rules(all_rules)) > _HARD_RULES_MAX_CHARS:
            issues.append(_issue(
                "rules_silent_truncation", "warning", aggregate_path,
                "aggregate rendered memory rules exceed the hard fast-turn truncation budget",
                domain="rules"))
    return issues


def surface_hash(tree: SurfaceTree) -> str:
    """Stable hash over canonical entry names and per-entry content hashes."""

    digest = hashlib.sha256()
    for key, entry in sorted(tree.entries.items()):
        digest.update(key.encode("utf-8"))
        digest.update(b"\0")
        digest.update(entry.sha256.encode("ascii"))
        digest.update(b"\n")
    return digest.hexdigest()


@dataclass(frozen=True)
class PatchResult:
    ok: bool
    applied: tuple[str, ...]
    deleted: tuple[str, ...]
    issues: tuple[SurfaceIssue, ...]
    hash_before: str
    hash_after: str


def _dedupe_issues(issues: list[SurfaceIssue]) -> list[SurfaceIssue]:
    seen: set[tuple[str, str, str, str]] = set()
    unique: list[SurfaceIssue] = []
    for issue in issues:
        key = (issue.code, issue.severity, issue.path, issue.message)
        if key in seen:
            continue
        seen.add(key)
        unique.append(issue)
    return unique


def apply_patch(
    root: Path,
    spec: SurfaceSpec,
    changes: Mapping[str, str | None],
    *,
    dry_run: bool = False,
) -> PatchResult:
    """Validate and apply a multi-file surface patch as one all-or-nothing gate."""

    root = Path(root)
    tree = read_surface(root, spec)
    hash_before = surface_hash(tree)
    entries = dict(tree.entries)
    issues: list[SurfaceIssue] = []
    writes: dict[str, str] = {}
    deletes: list[str] = []

    for raw_rel, value in sorted(changes.items()):
        if value is None:
            path_issues = _validate_path(raw_rel, spec)
            if path_issues:
                issues.extend(path_issues)
                continue
            norm = PurePosixPath(raw_rel).as_posix()
            entries.pop(norm, None)
            deletes.append(norm)
            continue

        entry_issues = validate_write(raw_rel, value, spec)
        issues.extend(entry_issues)
        if any(issue.severity == "error" for issue in entry_issues):
            continue
        norm = PurePosixPath(raw_rel).as_posix()
        dom_name, sub_rel = norm.split("/", 1)
        raw_bytes = value.encode("utf-8")
        entries[norm] = SurfaceEntry(
            domain=dom_name,
            rel=sub_rel,
            path=root / norm,
            content=value,
            source="local",
            sha256=hashlib.sha256(raw_bytes).hexdigest(),
            size=len(raw_bytes),
        )
        writes[norm] = value

    virtual_tree = SurfaceTree(
        root=root,
        spec_name=spec.name,
        entries=entries,
        blocked_links=list(tree.blocked_links),
    )
    issues.extend(validate_surface(virtual_tree, spec))
    all_issues = _dedupe_issues(issues)

    if any(issue.severity == "error" for issue in all_issues):
        return PatchResult(
            ok=False,
            applied=(),
            deleted=(),
            issues=tuple(all_issues),
            hash_before=hash_before,
            hash_after=hash_before,
        )

    hash_after = surface_hash(virtual_tree)
    if not dry_run:
        for norm, text in sorted(writes.items()):
            target = root / norm
            target.parent.mkdir(parents=True, exist_ok=True)
            temp_name = ""
            try:
                with tempfile.NamedTemporaryFile(
                        mode="w", encoding="utf-8", dir=target.parent, delete=False) as handle:
                    temp_name = handle.name
                    handle.write(text)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(temp_name, target)
            finally:
                if temp_name and os.path.exists(temp_name):
                    os.unlink(temp_name)
        for norm in sorted(deletes):
            (root / norm).unlink(missing_ok=True)

    return PatchResult(
        ok=True,
        applied=tuple(sorted(writes)),
        deleted=tuple(sorted(deletes)),
        issues=tuple(all_issues),
        hash_before=hash_before,
        hash_after=hash_after,
    )


def quarantined_paths(issues: list[SurfaceIssue]) -> list[str]:
    return sorted({issue.path for issue in issues if issue.severity == "error"})


def check_surface(
    root: Path,
    spec: SurfaceSpec = WORKSPACE_SURFACE,
) -> dict[str, Any]:
    tree = read_surface(root, spec)
    issues = validate_surface(tree, spec)
    errors = sum(1 for issue in issues if issue.severity == "error")
    warnings = sum(1 for issue in issues if issue.severity == "warning")
    return {
        "ok": errors == 0,
        "surface": spec.name,
        "root": str(Path(root)),
        "hash": surface_hash(tree),
        "entry_count": len(tree.entries),
        "error_count": errors,
        "warning_count": warnings,
        "quarantined": quarantined_paths(issues),
        "issues": [issue.to_dict() for issue in issues],
    }

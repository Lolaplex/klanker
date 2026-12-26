from __future__ import annotations

import hashlib
import json
import os
import time
from pathlib import Path

import pytest

from agents_memory import rules as memory_rules
from klanker.surface import (
    USER_SURFACE,
    WORKSPACE_SURFACE,
    _HARD_RULES_MAX_CHARS,
    apply_patch,
    check_surface,
    parse_check_md,
    parse_skill_frontmatter,
    quarantined_paths,
    read_surface,
    surface_hash,
    validate_surface,
    validate_write,
)
from klanker.ufilesync import USER_FILE_DOMAINS, WORKSPACE_FILE_DOMAINS, _scan_domain_files


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def good_skill(name: str = "alpha", description: str = "A sufficiently useful skill description") -> str:
    return f"---\nname: {name}\ndescription: {description}\n---\n\nBody\n"


def test_surface_specs_match_ufile_domains():
    assert WORKSPACE_SURFACE.name == "workspace"
    assert WORKSPACE_SURFACE.domains == WORKSPACE_FILE_DOMAINS
    assert WORKSPACE_SURFACE.block_user_privacy is True
    assert USER_SURFACE.name == "user"
    assert USER_SURFACE.domains == USER_FILE_DOMAINS
    assert USER_SURFACE.block_user_privacy is False


def test_clean_workspace_ok_and_hash_stable(tmp_path):
    write(tmp_path / "skills" / "alpha" / "SKILL.md", good_skill())
    write(tmp_path / "rules" / "HARD.md", "- Keep it simple\n")
    write(tmp_path / "schedules" / "backup.json", json.dumps({"name": "backup"}))

    first = check_surface(tmp_path, WORKSPACE_SURFACE)
    second = check_surface(tmp_path, WORKSPACE_SURFACE)
    tree = read_surface(tmp_path, WORKSPACE_SURFACE)

    assert first["ok"] is True
    assert first["error_count"] == 0
    assert first["hash"] == second["hash"] == surface_hash(tree)
    assert len(first["hash"]) == 64
    assert first["entry_count"] == 3
    assert first["quarantined"] == []


def test_parse_skill_frontmatter_quotes_and_continuation():
    meta, body = parse_skill_frontmatter(
        '---\nname: "quoted-name"\ndescription: first\n  folded continuation\n---\nbody\n')
    assert meta == {"name": "quoted-name", "description": "first folded continuation"}
    assert body == "body\n"
    assert parse_skill_frontmatter("plain") == ({}, "plain")


def codes(issues):
    return {issue.code for issue in issues}


@pytest.mark.parametrize(
    ("content", "expected"),
    [
        (good_skill(), set()),
        ("---\ndescription: A sufficiently useful skill description\n---\n", {"skill_missing_name"}),
        (good_skill(name="other"), {"skill_name_mismatch"}),
        ("---\nname: alpha\n---\n", {"skill_missing_description"}),
    ],
)
def test_skill_validation_required_frontmatter(tmp_path, content, expected):
    write(tmp_path / "skills" / "alpha" / "SKILL.md", content)
    tree = read_surface(tmp_path, WORKSPACE_SURFACE)
    issues = validate_surface(tree, WORKSPACE_SURFACE)
    assert expected <= codes(issues)
    if not expected:
        assert not [issue for issue in issues if issue.severity == "error"]


@pytest.mark.parametrize("description", ["short", "skill", "alpha"])
def test_skill_weak_description_is_warning(tmp_path, description):
    write(tmp_path / "skills" / "alpha" / "SKILL.md", good_skill(description=description))
    issues = validate_surface(read_surface(tmp_path, WORKSPACE_SURFACE), WORKSPACE_SURFACE)
    weak = [issue for issue in issues if issue.code == "skill_description_weak"]
    assert len(weak) == 1
    assert weak[0].severity == "warning"


def test_user_surface_specialist_validation(tmp_path):
    write(tmp_path / "specialists" / "reviewer.json", json.dumps({"role": "specialist", "id": "reviewer"}))
    assert validate_surface(read_surface(tmp_path, USER_SURFACE), USER_SURFACE) == []

    write(tmp_path / "specialists" / "reviewer.json", json.dumps({"role": "assistant", "id": "reviewer"}))
    assert "specialist_invalid_role" in codes(validate_surface(read_surface(tmp_path, USER_SURFACE), USER_SURFACE))

    write(tmp_path / "specialists" / "reviewer.json", json.dumps({"role": "specialist", "id": "main_client"}))
    assert "specialist_reserved_id" in codes(validate_surface(read_surface(tmp_path, USER_SURFACE), USER_SURFACE))

    write(tmp_path / "specialists" / "main_id.json", json.dumps({"role": "specialist", "id": "other"}))
    assert "specialist_reserved_id" in codes(validate_surface(read_surface(tmp_path, USER_SURFACE), USER_SURFACE))

    write(tmp_path / "specialists" / "reviewer.json", "{not json")
    assert "invalid_json" in codes(validate_surface(read_surface(tmp_path, USER_SURFACE), USER_SURFACE))


def test_schedule_validation(tmp_path):
    write(tmp_path / "schedules" / "routine.json", json.dumps({"prompt": "hello"}))
    assert validate_surface(read_surface(tmp_path, WORKSPACE_SURFACE), WORKSPACE_SURFACE) == []

    write(tmp_path / "schedules" / "routine.json", "{bad")
    assert "invalid_json" in codes(validate_surface(read_surface(tmp_path, WORKSPACE_SURFACE), WORKSPACE_SURFACE))

    issues = validate_write("schedules/tick-state.json", "{}", WORKSPACE_SURFACE)
    assert [issue.code for issue in issues] == ["forbidden_surface_path"]


def test_rules_budget_validation_uses_agents_memory_budget(tmp_path, monkeypatch):
    monkeypatch.setenv(memory_rules.ENV_MAX_LINES, "2")
    write(tmp_path / "rules" / "HARD.md", "one\ntwo\nthree\n")
    issues = validate_surface(read_surface(tmp_path, WORKSPACE_SURFACE), WORKSPACE_SURFACE)
    assert any(issue.code == "rules_budget_exceeded" for issue in issues)

    monkeypatch.setenv(memory_rules.ENV_MAX_LINES, "100")
    monkeypatch.setenv(memory_rules.ENV_MAX_CHARS, "10")
    issues = validate_surface(read_surface(tmp_path, WORKSPACE_SURFACE), WORKSPACE_SURFACE)
    assert any(issue.code == "rules_budget_exceeded" for issue in issues)


def test_rules_silent_truncation_warning(tmp_path):
    line = "x" * (_HARD_RULES_MAX_CHARS - 30)
    write(tmp_path / "rules" / "HARD.md", line + "\n")
    issues = validate_surface(read_surface(tmp_path, WORKSPACE_SURFACE), WORKSPACE_SURFACE)
    warnings = [issue for issue in issues if issue.code == "rules_silent_truncation"]
    assert warnings
    assert all(issue.severity == "warning" for issue in warnings)


@pytest.mark.parametrize(
    ("path", "code"),
    [
        ("../etc/passwd", "path_escape"),
        ("/etc/passwd", "path_escape"),
        ("C:/etc/passwd", "path_escape"),
        ("skills\\alpha\\SKILL.md", "path_escape"),
        ("skills/projection/alpha/SKILL.md", "projection_write_denied"),
        ("modules/foo.py", "forbidden_surface_path"),
        ("workspace.json", "forbidden_surface_path"),
        ("rules/store.db", "forbidden_surface_path"),
        ("USER.md", "privacy_wall_violation"),
        ("user/notes.md", "privacy_wall_violation"),
    ],
)
def test_hard_write_boundaries(path, code):
    issues = validate_write(path, "x", WORKSPACE_SURFACE)
    assert issues
    assert issues[0].code == code


def test_write_validation_accepts_supported_domain_shape():
    assert validate_write("skills/alpha/SKILL.md", good_skill(), WORKSPACE_SURFACE) == []
    assert validate_write("rules/HARD.md", "- one\n", WORKSPACE_SURFACE) == []
    assert validate_write("schedules/job.json", "{}", WORKSPACE_SURFACE) == []
    assert validate_write("persona-templates/example.md", "x", WORKSPACE_SURFACE)[0].code == "unsupported_domain_path"


def manifest_for(root: Path, domain: str, rel: str, payload: str) -> None:
    data = payload.encode("utf-8")
    now_ms = int(time.time() * 1000)
    manifest = {
        "version": 1,
        "files": {
            rel: {
                "ord": "1:test",
                "ms": now_ms,
                "deleted": False,
                "host": "peer.test",
                "sha256": hashlib.sha256(data).hexdigest(),
                "size": len(data),
                "mtime_ms": now_ms,
                "encoding": "utf-8",
            }
        },
    }
    write(root / domain / "projection" / "index.json", json.dumps(manifest))
    write(root / domain / "projection" / rel, payload)


def test_replicated_invalid_projection_skill_quarantined_without_crash(tmp_path):
    rel = "bad/SKILL.md"
    payload = "---\nname: mismatch\ndescription: short\n---\n"
    manifest_for(tmp_path, "skills", rel, payload)

    tree = read_surface(tmp_path, WORKSPACE_SURFACE)
    key = "skills/bad/SKILL.md"
    assert key in tree.entries
    assert tree.entries[key].source == "projection"

    issues = validate_surface(tree, WORKSPACE_SURFACE)
    assert "skill_name_mismatch" in codes(issues)
    assert "skill_description_weak" in codes(issues)
    replica_issues = [issue for issue in issues if issue.path == key]
    assert replica_issues
    assert all(issue.source == "projection" for issue in replica_issues)
    assert key in quarantined_paths(issues)

    result = check_surface(tmp_path, WORKSPACE_SURFACE)
    assert result["ok"] is False
    assert key in result["quarantined"]


@pytest.mark.skipif(not hasattr(os, "symlink"), reason="symlinks unavailable")
def test_blocked_symlink_is_error_not_content(tmp_path):
    outside = tmp_path / "outside.txt"
    write(outside, "secret")
    skills = tmp_path / "skills"
    skills.mkdir()
    try:
        os.symlink(outside, skills / "linked.md")
    except (OSError, NotImplementedError):
        pytest.skip("symlink creation unavailable")

    tree = read_surface(tmp_path, WORKSPACE_SURFACE)
    assert "skills/linked.md" in tree.blocked_links
    assert "skills/linked.md" not in tree.entries
    issues = validate_surface(tree, WORKSPACE_SURFACE)
    assert any(issue.code == "blocked_link" and issue.severity == "error" for issue in issues)


def topic_context() -> str:
    return "## Inputs\n\nx\n\n## Process\n\nx\n\n## Outputs\n\nx\n\n## Check\n\nx\n"


def topics_spec():
    return next(dom for dom in WORKSPACE_FILE_DOMAINS if dom.name == "topics")


def test_topics_domain_is_workspace_only_and_md_depth_limited(tmp_path):
    spec = topics_spec()
    assert spec.suffixes == (".md",)
    assert spec.max_depth == 3
    assert all(dom.name != "topics" for dom in USER_FILE_DOMAINS)

    accepted = tmp_path / "topics" / "alpha" / "01_capture" / "nested" / "note.md"
    too_deep = tmp_path / "topics" / "alpha" / "01_capture" / "nested" / "deeper" / "note.md"
    write(accepted, "accepted")
    write(too_deep, "too deep")
    scanned = {
        path.relative_to(tmp_path / "topics").as_posix()
        for path in _scan_domain_files(tmp_path / "topics", spec)
    }
    assert "alpha/01_capture/nested/note.md" in scanned
    assert "alpha/01_capture/nested/deeper/note.md" not in scanned

    valid_path = "topics/alpha/01_capture/nested/note.md"
    assert not [
        issue for issue in validate_write(valid_path, "plain", WORKSPACE_SURFACE)
        if issue.code == "unsupported_domain_path"
    ]
    assert validate_write(
        "topics/alpha/01_capture/nested/deeper/note.md", "plain", WORKSPACE_SURFACE
    )[0].code == "unsupported_domain_path"
    assert validate_write(
        "topics/alpha/01_capture/note.txt", "plain", WORKSPACE_SURFACE
    )[0].code == "unsupported_domain_path"


def test_topic_context_required_sections_pass_and_fail(tmp_path):
    rel = "topics/alpha/01_capture/CONTEXT.md"
    write(tmp_path / rel, topic_context())
    assert not [
        issue for issue in validate_surface(read_surface(tmp_path, WORKSPACE_SURFACE), WORKSPACE_SURFACE)
        if issue.code == "topic_context_missing_sections"
    ]

    write(tmp_path / rel, "## Inputs\n\n## Process\n")
    issues = validate_surface(read_surface(tmp_path, WORKSPACE_SURFACE), WORKSPACE_SURFACE)
    missing = [issue for issue in issues if issue.code == "topic_context_missing_sections"]
    assert len(missing) == 1
    assert "outputs" in missing[0].message
    assert "check" in missing[0].message

    write(tmp_path / rel, "## Inputs:\n\n## Process ##\n\n## Outputs\n\n## Check\n")
    assert not [
        issue for issue in validate_surface(read_surface(tmp_path, WORKSPACE_SURFACE), WORKSPACE_SURFACE)
        if issue.code == "topic_context_missing_sections"
    ]


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("pass\n", ("pass", "")),
        ("\n  PASS  \n", ("pass", "")),
        ("fail: oracle mismatch\n", ("fail", "oracle mismatch")),
        ("FAIL:   oracle mismatch  \n", ("fail", "oracle mismatch")),
        ("", ("invalid", "check.md is empty")),
        ("fail:\n", ("invalid", "fail: requires a non-empty reason")),
        ("unknown\n", ("invalid", "check.md must be 'pass' or 'fail: <reason>'")),
    ],
)
def test_parse_check_md_formats(text, expected):
    assert parse_check_md(text) == expected


def test_topic_check_validation_and_stage_names(tmp_path):
    rel = "topics/alpha/01_capture/check.md"
    write(tmp_path / rel, "pass\n")
    assert not [
        issue for issue in validate_surface(read_surface(tmp_path, WORKSPACE_SURFACE), WORKSPACE_SURFACE)
        if issue.code == "topic_check_invalid"
    ]

    write(tmp_path / rel, "fail: measured mismatch\n")
    assert not [
        issue for issue in validate_surface(read_surface(tmp_path, WORKSPACE_SURFACE), WORKSPACE_SURFACE)
        if issue.code == "topic_check_invalid"
    ]

    write(tmp_path / rel, "sometimes\n")
    assert "topic_check_invalid" in codes(
        validate_surface(read_surface(tmp_path, WORKSPACE_SURFACE), WORKSPACE_SURFACE))

    write(tmp_path / "topics" / "alpha" / "badstage" / "check.md", "pass\n")
    assert "topic_invalid_stage_name" in codes(
        validate_surface(read_surface(tmp_path, WORKSPACE_SURFACE), WORKSPACE_SURFACE))

    write(tmp_path / "topics" / "root.md", "pass\n")
    assert "topic_invalid_path" in codes(
        validate_surface(read_surface(tmp_path, WORKSPACE_SURFACE), WORKSPACE_SURFACE))


def test_apply_patch_omitted_entries_are_inherited(tmp_path):
    write(tmp_path / "skills" / "alpha" / "SKILL.md", good_skill())
    before = read_surface(tmp_path, WORKSPACE_SURFACE)
    assert "skills/alpha/SKILL.md" in before.entries

    result = apply_patch(
        tmp_path,
        WORKSPACE_SURFACE,
        {"topics/alpha/01_capture/CONTEXT.md": topic_context()},
    )

    assert result.ok is True
    assert result.applied == ("topics/alpha/01_capture/CONTEXT.md",)
    assert (tmp_path / "skills" / "alpha" / "SKILL.md").read_text(encoding="utf-8") == good_skill()
    after = read_surface(tmp_path, WORKSPACE_SURFACE)
    assert "skills/alpha/SKILL.md" in after.entries
    assert result.hash_after == surface_hash(after)
    assert result.hash_before != result.hash_after


def test_apply_patch_none_deletes_file(tmp_path):
    write(tmp_path / "rules" / "HARD.md", "- one\n")
    assert (tmp_path / "rules" / "HARD.md").exists()

    result = apply_patch(tmp_path, WORKSPACE_SURFACE, {"rules/HARD.md": None})

    assert result.ok is True
    assert result.deleted == ("rules/HARD.md",)
    assert not (tmp_path / "rules" / "HARD.md").exists()
    assert "rules/HARD.md" not in read_surface(tmp_path, WORKSPACE_SURFACE).entries


def test_apply_patch_dry_run_writes_nothing(tmp_path):
    result = apply_patch(
        tmp_path,
        WORKSPACE_SURFACE,
        {"topics/alpha/01_capture/CONTEXT.md": topic_context()},
        dry_run=True,
    )

    assert result.ok is True
    assert result.applied == ("topics/alpha/01_capture/CONTEXT.md",)
    assert result.hash_before != result.hash_after
    assert not (tmp_path / "topics" / "alpha" / "01_capture" / "CONTEXT.md").exists()


def test_apply_patch_privacy_wall_rejection_writes_nothing(tmp_path):
    result = apply_patch(tmp_path, WORKSPACE_SURFACE, {"user/notes.md": "private"})

    assert result.ok is False
    assert "privacy_wall_violation" in codes(result.issues)
    assert result.applied == ()
    assert result.hash_after == result.hash_before
    assert not (tmp_path / "user").exists()


def test_apply_patch_invalid_file_rolls_back_entire_batch(tmp_path):
    valid_rel = "topics/alpha/01_capture/CONTEXT.md"
    invalid_rel = "topics/alpha/01_capture/check.md"
    result = apply_patch(
        tmp_path,
        WORKSPACE_SURFACE,
        {
            valid_rel: topic_context(),
            invalid_rel: "not-a-valid-check\n",
        },
    )

    assert result.ok is False
    assert "topic_check_invalid" in codes(result.issues)
    assert result.applied == ()
    assert result.deleted == ()
    assert result.hash_after == result.hash_before
    assert not (tmp_path / valid_rel).exists()
    assert not (tmp_path / invalid_rel).exists()

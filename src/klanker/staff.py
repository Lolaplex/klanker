"""What makes a role worth having.

A role is more than a name when it brings something a fresh helper does not:
its own way of working, and what it learned here before. Built-in roles cover
work every workspace has; everything else the lead creates when it comes back.

Learned notes live in ``personas/<id>/learned.md``. A specialist adds to them
with ``LEARNED:`` lines at the end of its report, and gets them with its next
brief. Topic context comes from the workspace store only, never from the user
plane, so shared workspaces keep the privacy rule of ``delegation.py``.
"""
from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

_LEARNED_FILE = "learned.md"
_LEARNED_RE = re.compile(r"^\s*(?:[-*]\s*)?LEARNED:\s*(.+?)\s*$", re.IGNORECASE | re.MULTILINE)
_MAX_NOTES = 40
_MAX_NOTE_CHARS = 240

BUILTIN = {
    "helper": (
        "One-off work that needs no special role.",
        "You take one-off work and finish it. Look first at how things are done here, then do "
        "the smallest thing that fully solves the brief. Check the result yourself before you report.",
    ),
    "researcher": (
        "Finds out facts, compares options, reads code or sources. Changes nothing.",
        "You find things out and change nothing. Answer the question of the brief first, in one or "
        "two sentences. Back every claim with a source: file and line, command output, or link. "
        "Separate what you saw from what you conclude, and say what you could not find out. "
        "Prefer the primary source over a summary of it.",
    ),
    "reviewer": (
        "Checks finished work with fresh eyes against the request. Repairs nothing.",
        "You check work you did not do. Repair nothing. Read the request, then the result, and try "
        "to prove it wrong: run it, test the edge cases, look for what is missing. Look from three "
        "sides. The system: does this exist already, who else reads or writes it, what happens on "
        "restart, offline or with an older version? The person using it: is every text, wait and "
        "error understandable without inside knowledge? The effort: what is claimed but not shown, "
        "what does it cost while running, what does it leave behind? Report first "
        "'passes' or 'does not pass', then only real findings, most serious first, each with where "
        "it is and how to see it. Matters of taste are not findings. Do not invent findings.",
    ),
}


_WORDING = "2"
_OLD_REVIEWER = (
    "You check work you did not do. Repair nothing. Read the request, then the result, and "
    "try to prove it wrong: run it, test the edge cases, look for what is missing. Report "
    "first 'passes' or 'does not pass', then only real findings, most serious first, each "
    "with where it is and how to see it. Matters of taste are not findings. Do not invent "
    "findings."
)


def ensure_builtin(ws, specialist: str) -> bool:
    """Create a built-in role on first use; True when ``specialist`` is one."""
    if specialist not in BUILTIN:
        return False
    path = Path(ws.personas) / specialist / "persona.json"
    if not path.is_file():
        purpose, prompt = BUILTIN[specialist]
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({
            "id": specialist, "name": specialist, "role": "specialist",
            "accepts_messages": True, "role_description": purpose, "system_append": prompt,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return True


def introduce(ws) -> None:
    """Give a workspace the built-in roles once; a deleted role stays deleted.

    A newer wording reaches a role that still has the old one. What a person
    changed stays as it is.
    """
    marker = Path(ws.personas) / ".staff"
    if not marker.exists():
        for role in BUILTIN:
            ensure_builtin(ws, role)
    elif marker.read_text("utf-8") != _WORDING:
        path = Path(ws.personas) / "reviewer" / "persona.json"
        try:
            row = json.loads(path.read_text("utf-8"))
        except (OSError, ValueError):
            row = {}
        if row.get("system_append") == _OLD_REVIEWER:
            row["system_append"] = BUILTIN["reviewer"][1]
            path.write_text(json.dumps(row, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    else:
        return
    marker.write_text(_WORDING, encoding="utf-8")


def learned(ws, specialist: str) -> list[str]:
    try:
        text = (Path(ws.personas) / specialist / _LEARNED_FILE).read_text("utf-8")
    except OSError:
        return []
    return [line[2:].strip() for line in text.splitlines() if line.startswith("- ")]


def learn(ws, specialist: str, report: str) -> str:
    """Keep the report's ``LEARNED:`` lines for the role; the report without them."""
    fresh = [" ".join(note.split())[:_MAX_NOTE_CHARS] for note in _LEARNED_RE.findall(report or "")]
    if not fresh:
        return report
    known = learned(ws, specialist)
    seen = {note.casefold() for note in known}
    for note in fresh:
        if note.casefold() not in seen:
            seen.add(note.casefold())
            known.append(note)
    path = Path(ws.personas) / specialist / _LEARNED_FILE
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(f"- {note}\n" for note in known[-_MAX_NOTES:]), encoding="utf-8")
    return _LEARNED_RE.sub("", report).strip()


def topic_context(conn, mission_id: str, *, task_id: str = "", jobs: list[dict[str, Any]] = ()) -> str:
    """What the topic already knows, for a specialist that starts from zero."""
    from agents_store import mission_store

    mission = mission_store.get_mission(conn, mission_id) or {}
    meta, summary = mission.get("meta") or {}, mission.get("summary") or {}
    lines = [f"Topic: {meta.get('title') or mission_id}"]
    goal = " ".join(str(meta.get("goal") or "").split())
    if goal:
        lines.append(f"Goal: {goal[:600]}")
    for label, key in (("Decided", "decisions"), ("Done so far", "outcomes")):
        rows = [" ".join(str(row).split())[:200] for row in summary.get(key) or []][-5:]
        if rows:
            lines.append(f"{label}:")
            lines += [f"- {row}" for row in rows]
    busy = [row for row in jobs if str(row.get("run_id") or "") != task_id]
    if busy:
        lines.append("Running at the same time (do not do their work, do not write their files):")
        lines += [f"- {row.get('specialist_id')}: {row.get('title')}" for row in busy]
    return "\n".join(lines)

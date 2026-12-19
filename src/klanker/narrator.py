"""Narrator — session observability role (klanker#182).

A read-only observer across sessions: explicitly NOT a persona, NOT a
mutating agent.  Consumes trace/message events and synthesizes a
chronological "book of sessions" digest.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Iterable


@dataclass
class NarrationEntry:
    """One chronological narration row."""

    seq: int
    ts: float
    session: str
    kind: str
    summary: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "seq": self.seq,
            "ts": self.ts,
            "session": self.session,
            "kind": self.kind,
            "summary": self.summary,
        }


@dataclass
class SessionBook:
    """The 'book of sessions' — per-session chapters in chronological order."""

    chapters: list[dict[str, Any]] = field(default_factory=list)
    total_events: int = 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "chapters": self.chapters,
            "total_events": self.total_events,
            "sessions": len(self.chapters),
        }


def _event_summary(event: dict[str, Any]) -> str:
    kind = str(event.get("kind") or event.get("type") or "event")
    text = str(event.get("text") or event.get("summary") or event.get("message") or "")
    if len(text) > 140:
        text = text[:137] + "..."
    return f"{kind}: {text}" if text else kind


class SessionNarrator:
    """Read-only session observer.  Never mutates, never acts as a persona."""

    role = "observer"
    can_mutate = False

    def narrate_events(self, events: Iterable[dict[str, Any]]) -> list[NarrationEntry]:
        """Fold raw session events into chronological narration entries.

        Input order is never trusted — entries are sorted by (ts, seq).
        """
        rows: list[NarrationEntry] = []
        for seq, event in enumerate(events):
            rows.append(NarrationEntry(
                seq=seq,
                ts=float(event.get("ts") or event.get("time") or 0.0),
                session=str(event.get("session") or ""),
                kind=str(event.get("kind") or event.get("type") or "event"),
                summary=_event_summary(event),
            ))
        rows.sort(key=lambda r: (r.ts, r.seq))
        return rows

    def build_session_book(self, sessions: dict[str, list[dict[str, Any]]]) -> SessionBook:
        """Build the chronological book of sessions digest.

        ``sessions`` maps session id -> event list.  Chapters are ordered by
        each session's first event timestamp; entries inside a chapter are
        chronological.  Sessions with no events are honest empty chapters.
        """
        chapters: list[dict[str, Any]] = []
        total = 0
        for session_id, events in sessions.items():
            entries = self.narrate_events(events)
            total += len(entries)
            chapters.append({
                "session": session_id,
                "started_at": entries[0].ts if entries else None,
                "events": len(entries),
                "entries": [e.to_dict() for e in entries],
            })
        chapters.sort(key=lambda c: (c["started_at"] is None, c["started_at"] or 0.0, c["session"]))
        return SessionBook(chapters=chapters, total_events=total)

    # Mutation surface is structurally absent — these exist only to fail loud.
    def __setattr__(self, name: str, value: Any) -> None:
        if name in ("role", "can_mutate"):
            raise AttributeError("SessionNarrator is a read-only observer")
        super().__setattr__(name, value)

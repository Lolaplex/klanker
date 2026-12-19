"""Parallel multi-agent canvas ("Jets") + Pin-on-Anything (klanker#369).

`.klcanvas` is a plain-text Git-diffable canvas export format.  Jets are
isolated parallel branches spawned from one parent card, executed
concurrently; pins are structured contextual anchors on any card node.
"""
from __future__ import annotations

import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, Callable, Literal


@dataclass
class CanvasCard:
    card_id: str
    title: str
    content: str
    kind: str = "note"
    x: float = 0.0
    y: float = 0.0
    pins: list["PinAnchor"] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "card_id": self.card_id,
            "title": self.title,
            "content": self.content,
            "kind": self.kind,
            "x": self.x,
            "y": self.y,
            "pins": [p.to_dict() for p in self.pins],
        }


@dataclass
class PinAnchor:
    node_id: str
    kind: Literal["selector", "bbox", "span", "timestamp"]
    target: str
    comment: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "node_id": self.node_id,
            "kind": self.kind,
            "target": self.target,
            "comment": self.comment,
        }


@dataclass
class JetBranch:
    jet_id: str
    parent_card_id: str
    prompt: str
    status: str = "pending"  # pending | running | done | failed
    content: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "jet_id": self.jet_id,
            "parent_card_id": self.parent_card_id,
            "prompt": self.prompt,
            "status": self.status,
            "content": self.content,
        }


def spawn_jets(
    parent_card: CanvasCard,
    directions: list[str],
    *,
    runner_fn: Callable[[str], str] | None = None,
    max_workers: int | None = None,
) -> list[JetBranch]:
    """Spawn N isolated jet branches concurrently from one parent card.

    ``runner_fn`` executes one direction prompt and returns result content;
    the default runner is an honest local echo marker (no LLM wired).  Each
    branch is independent — a failure in one never cancels the others.
    """
    if runner_fn is None:
        def runner_fn(prompt: str) -> str:  # type: ignore[no-redef]
            return f"[unwired jet runner] {prompt}"

    branches = [
        JetBranch(
            jet_id=f"jet_{uuid.uuid4().hex[:12]}",
            parent_card_id=parent_card.card_id,
            prompt=direction,
            status="pending",
        )
        for direction in directions
    ]

    def _run(branch: JetBranch) -> JetBranch:
        branch.status = "running"
        try:
            branch.content = runner_fn(branch.prompt)
            branch.status = "done"
        except Exception as exc:  # noqa: BLE001 - isolation is the point
            branch.content = f"error: {exc}"
            branch.status = "failed"
        return branch

    workers = max_workers or min(8, max(1, len(branches)))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        return list(pool.map(_run, branches))


def build_pin_agent_payload(pin: PinAnchor, card: CanvasCard) -> dict[str, Any]:
    """Structured prompt payload for an agent turn scoped to a pin anchor."""
    return {
        "type": "pin_context",
        "pin": pin.to_dict(),
        "card": {
            "card_id": card.card_id,
            "title": card.title,
            "kind": card.kind,
        },
        "prompt": (
            f"Pin on card '{card.title}' ({pin.kind}: {pin.target}).\n"
            f"Comment: {pin.comment}\n"
            f"Address the pinned context precisely; do not drift to the whole card."
        ),
    }


# -- .klcanvas plain-text export/import ------------------------------------------

def _esc(text: str) -> str:
    return text.replace("\\", "\\\\").replace("\n", "\\n").replace("|", "\\p")


def _unesc(text: str) -> str:
    out: list[str] = []
    i = 0
    while i < len(text):
        ch = text[i]
        if ch == "\\" and i + 1 < len(text):
            nxt = text[i + 1]
            if nxt == "n":
                out.append("\n")
            elif nxt == "p":
                out.append("|")
            elif ch == "\\" and nxt == "\\":
                out.append("\\")
            else:
                out.append(ch)
                out.append(nxt)
            i += 2
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def export_klcanvas(cards: list[CanvasCard], jets: list[JetBranch] | None = None) -> str:
    """Deterministic plain-text canvas export — one entity per line, Git-diffable."""
    lines = ["klcanvas v1"]
    for card in sorted(cards, key=lambda c: c.card_id):
        lines.append(
            f"card {card.card_id} | kind={card.kind} | x={card.x} | y={card.y}"
            f" | title={_esc(card.title)} | content={_esc(card.content)}"
        )
        for pin in card.pins:
            lines.append(
                f"  pin {pin.node_id} | kind={pin.kind} | target={_esc(pin.target)}"
                f" | comment={_esc(pin.comment)}"
            )
    for jet in sorted(jets or [], key=lambda j: j.jet_id):
        lines.append(
            f"jet {jet.jet_id} | parent={jet.parent_card_id} | status={jet.status}"
            f" | prompt={_esc(jet.prompt)} | content={_esc(jet.content)}"
        )
    return "\n".join(lines) + "\n"


def import_klcanvas(text: str) -> tuple[list[CanvasCard], list[JetBranch]]:
    """Parse a `.klcanvas` export back into cards + jets. Loud on malformed input."""
    lines = text.splitlines()
    if not lines or lines[0].strip() != "klcanvas v1":
        raise ValueError("not a klcanvas v1 document")
    cards: list[CanvasCard] = []
    jets: list[JetBranch] = []
    card_by_id: dict[str, CanvasCard] = {}

    def _fields(rest: str) -> dict[str, str]:
        out: dict[str, str] = {}
        for part in rest.split("|"):
            part = part.strip()
            if not part or "=" not in part:
                continue
            key, _, value = part.partition("=")
            out[key.strip()] = value.strip()
        return out

    for lineno, raw in enumerate(lines[1:], start=2):
        if not raw.strip():
            continue
        if raw.startswith("card "):
            ident, _, rest = raw[5:].partition(" ")
            f = _fields(rest)
            card = CanvasCard(
                card_id=ident.strip(),
                kind=f.get("kind", "note"),
                x=float(f.get("x", "0") or 0),
                y=float(f.get("y", "0") or 0),
                title=_unesc(f.get("title", "")),
                content=_unesc(f.get("content", "")),
            )
            cards.append(card)
            card_by_id[card.card_id] = card
        elif raw.startswith("  pin "):
            if not cards:
                raise ValueError(f"line {lineno}: pin before any card")
            ident, _, rest = raw[6:].partition(" ")
            f = _fields(rest)
            pin = PinAnchor(
                node_id=ident.strip(),
                kind=f.get("kind", "span"),  # type: ignore[arg-type]
                target=_unesc(f.get("target", "")),
                comment=_unesc(f.get("comment", "")),
            )
            cards[-1].pins.append(pin)
        elif raw.startswith("jet "):
            ident, _, rest = raw[4:].partition(" ")
            f = _fields(rest)
            jets.append(JetBranch(
                jet_id=ident.strip(),
                parent_card_id=f.get("parent", ""),
                status=f.get("status", "pending"),
                prompt=_unesc(f.get("prompt", "")),
                content=_unesc(f.get("content", "")),
            ))
        else:
            raise ValueError(f"line {lineno}: unrecognized klcanvas row: {raw[:40]!r}")
    return cards, jets

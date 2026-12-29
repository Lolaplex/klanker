"""Workspace-spanning deterministic-first input routing.

The workspace picker sits in front of the per-workspace orchestrator router.
It uses exact names first, cheap conversational context second, semantic
mission evidence third, and a strict-JSON LLM only as a late tie-breaker.
Externally shared workspaces are never opened or auto-selected: routing there
requires an explicit workspace pin.
"""
from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any

from agents_store import mission_store

from .mission_router import (
    SEMANTIC_ATTACH_THRESHOLD,
    _groupable,
    _parse_router_json,
    named_mission,
    suggest_missions,
)

_WORD_EDGE_RE = r"\w"


def _basename(value: Any) -> str:
    raw = str(value or "").strip().rstrip("/\\")
    if not raw:
        return ""
    try:
        return Path(raw).name.strip()
    except Exception:  # noqa: BLE001 - odd path-like values carry no name
        return ""


def _repo_name(entry: Any) -> str:
    def field(name: str) -> Any:
        if isinstance(entry, dict):
            return entry.get(name)
        return getattr(entry, name, None)

    slug = str(field("slug") or "").strip()
    if slug:
        return slug
    for key in ("name", "url", "path"):
        name = _basename(field(key))
        if name:
            return name[:-4] if name.endswith(".git") else name
    if isinstance(entry, str):
        name = _basename(entry)
        return name[:-4] if name.endswith(".git") else name
    return ""


def _repo_names(ws: Any) -> list[str]:
    names: list[str] = []
    for entry in getattr(ws, "repos", None) or ():
        name = _repo_name(entry).strip()
        if name and name != "work" and name not in names:
            names.append(name)
    workdir = _basename(getattr(ws, "workdir", ""))
    if workdir and workdir != "work" and workdir not in names:
        names.append(workdir)
    return names


def _shared(host: Any, ws: Any) -> bool:
    try:
        from . import mgmt

        return bool(mgmt._workspace_share_meta(host, ws, strict=True)["shared_externally"])
    except Exception:  # noqa: BLE001 - share evidence failure fails closed
        return True


def _mission_topics(conn: Any, ws_id: str) -> list[str]:
    topics: list[str] = []
    for mission in mission_store.list_missions(conn):
        if not _groupable(mission, ws_id):
            continue
        title = str((mission.get("meta") or {}).get("title") or "").strip()
        if title:
            topics.append(title)
        if len(topics) >= 8:
            break
    return topics


def workspace_index(host: Any, workspaces: list[Any], open_store) -> list[dict]:
    """Build the routing catalog without ever opening shared stores."""
    rows: list[dict] = []
    for ws in workspaces:
        shared = _shared(host, ws)
        ws_id = str(getattr(ws, "id", "") or "")
        row = {
            "id": ws_id,
            "label": str(getattr(ws, "label", "") or ""),
            "shared": shared,
            "repos": [],
            "topics": [],
            "ws": ws,
        }
        if not shared:
            row["repos"] = _repo_names(ws)
            conn = None
            try:
                conn = open_store(ws)
                row["topics"] = _mission_topics(conn, ws_id)
            except Exception:  # noqa: BLE001 - a broken store means no topics
                row["topics"] = []
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:  # noqa: BLE001
                        pass
        rows.append(row)
    return rows


def _phrase_match(text: str, phrase: str) -> bool:
    phrase = " ".join(str(phrase or "").casefold().split())
    if len(phrase) < 3:
        return False
    haystack = " ".join(str(text or "").casefold().split())
    pattern = rf"(?<!{_WORD_EDGE_RE}){re.escape(phrase)}(?!{_WORD_EDGE_RE})"
    return re.search(pattern, haystack) is not None


def _exact_matches(index: list[dict], text: str) -> tuple[list[dict], list[dict]]:
    private: list[dict] = []
    shared: list[dict] = []
    for row in index:
        candidates = [row.get("id"), row.get("label"), *(row.get("repos") or [])]
        if any(_phrase_match(text, str(candidate or "")) for candidate in candidates):
            (shared if row.get("shared") else private).append(row)
    return private, shared


def _unclear() -> dict:
    return {"workspace": "", "reason": "unclear"}


def _topic_scores(index: list[dict], text: str, open_store) -> dict[str, float]:
    scores: dict[str, float] = {}
    for row in index:
        if row.get("shared"):
            continue
        ws_id = str(row.get("id") or "")
        conn = None
        score = 0.0
        try:
            conn = open_store(row["ws"])
            best = suggest_missions(conn, text, limit=1, workspace_id=ws_id)
            if best:
                score = float(best[0].get("score") or 0.0)
        except Exception:  # noqa: BLE001 - a broken store contributes no evidence
            score = 0.0
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass
        scores[ws_id] = score
    return scores


def _workspaces_with_named_topic(index: list[dict], text: str, open_store) -> list[str]:
    found: list[str] = []
    for row in index:
        if row.get("shared"):
            continue
        ws_id = str(row.get("id") or "")
        conn = None
        try:
            conn = open_store(row["ws"])
            if named_mission(conn, text, ws_id) is not None:
                found.append(ws_id)
        except Exception:  # noqa: BLE001 - a broken store contributes no evidence
            continue
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass
    return found


def _llm_pick_workspace(index: list[dict], *, text: str, provider: str,
                        model: str) -> dict | None:
    provider_name = os.environ.get("KLANKER_ROUTER_PROVIDER", "").strip() or str(provider or "").strip()
    model_name = os.environ.get("KLANKER_ROUTER_MODEL", "").strip() or str(model or "").strip()
    if not provider_name or not model_name:
        return None
    try:
        from runner.providers import CompletionRequest, get_provider

        private = [row for row in index if not row.get("shared")]
        private_ids = {str(row.get("id") or "") for row in private}
        catalog = "\n".join(
            "- id={id} label={label} repos={repos} topics={topics}".format(
                id=row.get("id") or "",
                label=row.get("label") or "",
                repos=", ".join(row.get("repos") or []) or "-",
                topics=", ".join(row.get("topics") or []) or "-",
            )
            for row in private
        ) or "- none"
        system = (
            "Pick the workspace that owns one user input. Return STRICT JSON only, "
            'with no markdown: {"workspace":"<id>"} or {"workspace":"unclear"}. '
            "Choose a listed id only when the input clearly belongs there; otherwise "
            "choose unclear."
        )
        user = f"Private workspaces:\n{catalog}\n\nUser input:\n{text}"
        req = CompletionRequest(
            model=model_name,
            messages=[
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
            extra={"stream": False, "temperature": 0, "max_tokens": 80},
        )
        response = get_provider(provider_name).complete(req)
        if isinstance(response, dict):
            raw = str(response.get("text") or response.get("content") or "")
        else:
            raw = str(getattr(response, "text", "") or getattr(response, "content", "") or "")
        data = _parse_router_json(raw)
        picked = str(data.get("workspace") or "").strip()
        if picked in private_ids:
            return {"workspace": picked, "reason": "llm"}
    except Exception:  # noqa: BLE001 - workspace triage is explicitly fail-open
        return None
    return None


def pick_workspace(index: list[dict], *, text: str, current: str = "",
                   has_attachments: bool = False, provider: str = "",
                   model: str = "", use_llm: bool = True, open_store) -> dict:
    """Pick one private workspace id, or ``""`` when evidence is insufficient."""
    text = str(text or "")
    private_rows = [row for row in index if not row.get("shared")]
    private_ids = {str(row.get("id") or "") for row in private_rows}

    private_exact, shared_exact = _exact_matches(index, text)
    if shared_exact:
        return {"workspace": "", "reason": "shared-needs-pin"}
    if len(private_exact) == 1:
        return {"workspace": str(private_exact[0].get("id") or ""), "reason": "exact-name"}
    if len(private_exact) > 1:
        return _unclear()

    named = _workspaces_with_named_topic(index, text, open_store)
    if len(named) == 1:
        return {"workspace": named[0], "reason": "topic-name"}

    if not has_attachments and len(text.strip().split()) <= 3:
        current = str(current or "")
        if current in private_ids:
            return {"workspace": current, "reason": "quick-reply"}
        return _unclear()

    scores = _topic_scores(index, text, open_store) if text.strip() else {}
    if scores:
        best_score = max(scores.values(), default=0.0)
        best_ids = [ws_id for ws_id, score in scores.items() if score == best_score]
        if best_score >= SEMANTIC_ATTACH_THRESHOLD and len(best_ids) == 1:
            return {"workspace": best_ids[0], "reason": "topic-match"}

    if len(private_rows) == 1 and len(private_rows) == len(index):
        return {"workspace": str(private_rows[0].get("id") or ""), "reason": "only-workspace"}

    if use_llm:
        routed = _llm_pick_workspace(index, text=text, provider=provider, model=model)
        if routed is not None:
            return routed
    return _unclear()


# ---------------------------------------------------------------------------
# Auto-maintained WORKSPACE.md router card (ICM router-first context)
# ---------------------------------------------------------------------------

_STAGE_DIR_RE = re.compile(r"^[0-9]{2}[a-z]?_[a-z0-9][a-z0-9_-]*$")
_ENTRYPOINT_DIRS = ("rules", "skills", "topics", "schedules", "calendars", "plugins")


def _stage_check_status(stage_dir: Path) -> str:
    check = stage_dir / "check.md"
    if not check.is_file():
        return "pending"
    try:
        text = check.read_text(encoding="utf-8", errors="replace").strip().lower()
    except OSError:
        return "pending"
    if text == "pass":
        return "pass"
    if text.startswith("fail"):
        return "fail"
    return "invalid"


def _scan_staged_topics(workspace_dir: Path) -> list[dict]:
    """Deterministic filesystem scan of staged topic workflows under topics/."""
    topics_root = Path(workspace_dir) / "topics"
    rows: list[dict] = []
    if not topics_root.is_dir():
        return rows
    for topic_dir in sorted(p for p in topics_root.iterdir() if p.is_dir()):
        stages = sorted(
            p for p in topic_dir.iterdir()
            if p.is_dir() and _STAGE_DIR_RE.match(p.name))
        if not stages:
            continue
        title = topic_dir.name
        readme = topic_dir / "README.md"
        if readme.is_file():
            try:
                for line in readme.read_text(encoding="utf-8", errors="replace").splitlines():
                    if line.startswith("# "):
                        title = line[2:].strip() or title
                        break
            except OSError:
                pass
        stage_info = []
        for stage in stages:
            stage_info.append({
                "name": stage.name,
                "status": _stage_check_status(stage),
                "has_context": (stage / "CONTEXT.md").is_file(),
            })
        unfinished = next((s for s in stage_info if s["status"] != "pass"), None)
        active = unfinished["name"] if unfinished else stage_info[-1]["name"]
        done = all(s["status"] == "pass" for s in stage_info)
        rows.append({
            "topic_id": topic_dir.name,
            "title": title,
            "stages": stage_info,
            "active_stage": active,
            "done": done,
        })
    return rows


def _workspace_label(workspace_dir: Path) -> str:
    meta = Path(workspace_dir) / "workspace.json"
    if meta.is_file():
        try:
            import json

            data = json.loads(meta.read_text(encoding="utf-8", errors="replace"))
            label = str(data.get("label") or "").strip()
            if label:
                return label
        except Exception:  # noqa: BLE001 - a broken meta file is no label
            pass
    return Path(workspace_dir).name


def render_workspace_router_card(workspace_dir: Path, *, max_lines: int = 60) -> str:
    """Render the deterministic ``WORKSPACE.md`` router card, capped at max_lines.

    The card carries pointers only — never raw content dumps — so a cold
    specialist passes the ICM walk test in at most three file reads:
    this card, the active stage ``CONTEXT.md``, then ``check.md`` / ``out/``.
    """
    ws_dir = Path(workspace_dir)
    label = _workspace_label(ws_dir)
    topics = _scan_staged_topics(ws_dir)
    entrypoints = [d for d in _ENTRYPOINT_DIRS if (ws_dir / d).is_dir()]

    lines: list[str] = [
        "# Workspace Router",
        "",
        "> Auto-maintained by klanker. Pointers only — pull deeper files on demand.",
        "",
        f"Workspace: {label}",
        "",
        "## Staged topics",
    ]
    topic_lines: list[str] = []
    for row in topics:
        state = "done" if row["done"] else f"active stage `{row['active_stage']}`"
        topic_lines.append(f"- `{row['topic_id']}` — {row['title']} — {state}")
        if not row["done"]:
            base = f"topics/{row['topic_id']}/{row['active_stage']}"
            topic_lines.append(f"  - read `{base}/CONTEXT.md` · verdict `{base}/check.md` · outputs `{base}/out/`")
    if not topic_lines:
        topic_lines.append("- none — scaffold one under `topics/<id>/01_…/`")
    lines.extend(topic_lines)
    lines += [
        "",
        "## Surface entrypoints",
    ]
    if entrypoints:
        lines.extend(f"- `{name}/`" for name in entrypoints)
    else:
        lines.append("- none yet")
    lines += [
        "",
        "## Walk test (<= 3 reads)",
        "",
        "1. This file — pick a topic and its active stage.",
        "2. `topics/<id>/<stage>/CONTEXT.md` — inputs, process, outputs, check.",
        "3. `topics/<id>/<stage>/check.md` or `out/` — verdict and exact work.",
        "",
    ]

    # Hard cap: topics share a fixed line budget (2 lines per active topic,
    # 1 per done topic); overflow collapses into a single "+N more" pointer.
    head = lines[:7]
    tail = lines[7 + len(topic_lines):]

    def assemble(rows: list[str]) -> list[str]:
        return head + rows + tail

    detail = list(topic_lines)
    compact = [l for l in topic_lines if not l.startswith("  - read ")]
    full = assemble(detail)
    if len(full) > max_lines:
        full = assemble(compact)
    if len(full) > max_lines:
        budget = max_lines - len(head) - len(tail) - 1
        kept_rows: list[str] = []
        used = 0
        for line in compact:
            if line.startswith("- `") and used >= budget:
                continue
            if line.startswith("- `"):
                used += 1
            kept_rows.append(line)
        dropped = len([l for l in compact if l.startswith("- `")]) - used
        if dropped > 0:
            kept_rows.append(f"- \u2026 +{dropped} more topics under `topics/`")
        full = assemble(kept_rows)
    text = "\n".join(full[:max_lines]).rstrip("\n") + "\n"
    return text


def sync_workspace_router_card(workspace_dir: Path, *, max_lines: int = 60) -> Path:
    """Write ``<workspace_dir>/WORKSPACE.md`` only when content changed (idempotent)."""
    ws_dir = Path(workspace_dir)
    target = ws_dir / "WORKSPACE.md"
    content = render_workspace_router_card(ws_dir, max_lines=max_lines)
    try:
        if target.is_file() and target.read_text(encoding="utf-8") == content:
            return target
    except OSError:
        pass
    target.write_text(content, encoding="utf-8")
    return target

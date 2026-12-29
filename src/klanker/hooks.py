"""Register host hooks in the process that runs ``runner.loop``.

``klanker.turn`` is that process. Nucleus, serve, and routines start it as a
subprocess, so registering here is what the loop actually sees. A missing
traces install skips the content backend and leaves the final check in place.
"""

from __future__ import annotations

import logging
import os

log = logging.getLogger("klanker.hooks")


def _full_sha_for_reference(session_id: str, digest: str) -> str:
    """Best-effort pinned full sha for a user-visible short reference.

    Trace spill metadata and harness ``<ref>/<page>`` markers replicate the
    full sha256 even when the model passes only the 12-character digest.
    Using that replicated full address avoids letting a peer choose among
    prefix collisions.  If the session does not pin the prefix, fall back to
    the original digest query (the blob lane still verifies whatever full
    object it receives).
    """
    import re

    query = str(digest or "").strip().lower()
    if len(query) == 64:
        return query
    if not 12 <= len(query) < 64:
        return query
    session = str(session_id or "").strip()
    if session.startswith("trace:"):
        session = session[len("trace:"):].strip()
    if not session:
        return query
    try:
        from agents_traces.store import TraceStore

        events = TraceStore().iter_events(session_id=session)
    except Exception:  # noqa: BLE001 - the local reader already owns hard failures
        return query
    matches: set[str] = set()

    def add_sha(raw) -> None:
        sha = str(raw or "").strip().lower()
        if len(sha) == 64 and all(ch in "0123456789abcdef" for ch in sha):
            if sha.startswith(query):
                matches.add(sha)

    tag_re = re.compile(r"<(?:ref|page)\b[^>]*>")
    attr_re = re.compile(r"([A-Za-z_][A-Za-z0-9_]*)=\"([^\"]*)\"")
    try:
        for event in events:
            meta = event.metadata if isinstance(event.metadata, dict) else {}
            for prefix in ("", "result_", "error_", "stack_"):
                short = str(meta.get(f"{prefix}digest") or "").strip().lower()
                sha = str(meta.get(f"{prefix}sha256") or "").strip().lower()
                if short == query or sha.startswith(query):
                    add_sha(sha)
            texts = [meta.get("content"), meta.get("prompt"),
                     getattr(event, "result", ""), getattr(event, "error", ""),
                     getattr(event, "stack", "")]
            for value in texts:
                if not isinstance(value, str) or "digest" not in value:
                    continue
                for tag in tag_re.findall(value):
                    attrs = {k.lower(): v for k, v in attr_re.findall(tag)}
                    short = str(attrs.get("digest") or "").strip().lower()
                    sha = str(attrs.get("sha256") or "").strip().lower()
                    if short == query or sha.startswith(query):
                        add_sha(sha)
    except Exception:  # noqa: BLE001 - malformed replica state must not invent a pin
        return query
    if len(matches) == 1:
        return next(iter(matches))
    if len(matches) > 1:
        from .blobfetch import BlobFetchError

        raise BlobFetchError(
            "ambiguous_digest",
            f"digest prefix {query} matches multiple bodies in session {session}",
            status=400)
    return query


def traces_content_backend(session_id: str, digest: str, offset: int = 0, limit: int | None = None):
    """Keyword-compatible traces reader with fetch-on-demand spill bodies.

    The harness calls ``backend(session_id, digest, offset=..., limit=...)``.
    First try the purely local traces reader.  If the replicated session
    carries only a ``<ref digest>`` marker, resolve the digest through
    klanker's workspace blob lane, verify the bytes against their content
    address, and page the fetched UTF-8 body.  A digest that no member can
    serve propagates its named ``BlobFetchError.code``; the harness turns
    that into a loud unavailable result rather than invented text.
    """
    import hashlib

    from agents_traces.content import ContentNotFoundError, read_content

    window: int | None
    if limit is None or int(limit) < 0:
        window = None
    else:
        window = int(limit)
    offset = int(offset)
    try:
        return read_content(str(session_id or ""), str(digest or ""), offset=offset, limit=window)
    except ContentNotFoundError:
        pass

    from agents_workspace import Workspace

    from .blobfetch import BlobFetchError, _error_reason, ensure_blob

    try:
        ws = Workspace.from_env()
    except Exception as exc:  # noqa: BLE001 - no selected workspace means no lane
        raise BlobFetchError(
            "workspace_unknown",
            f"cannot fetch blob outside a selected workspace: {exc}",
            status=503) from exc
    fetch_digest = _full_sha_for_reference(str(session_id or ""), str(digest or ""))
    row = ensure_blob(ws, fetch_digest)
    try:
        data = row.path.read_bytes()
    except OSError as exc:
        raise BlobFetchError(
            "blob_unreadable",
            f"fetched blob is unreadable: {_error_reason(exc)}") from exc
    actual = hashlib.sha256(data).hexdigest()
    if actual != row.sha256:
        raise BlobFetchError(
            "blob_digest_mismatch",
            f"fetched blob digest mismatch: expected {row.sha256}, got {actual}",
            status=422)
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise BlobFetchError(
            "blob_not_text", "fetched blob is not valid UTF-8 content", status=422) from exc
    if offset >= len(text):
        piece = ""
    elif window is None:
        piece = text[offset:]
    else:
        piece = text[offset:offset + window]
    truncated = offset != 0 or (window is not None and offset + len(piece) < len(text))
    return {
        "session": str(session_id or ""),
        "digest": row.sha256,
        "digest_short": row.sha256[:12],
        "text": piece,
        "offset": offset,
        "limit": window,
        "total_chars": len(text),
        "truncated": truncated,
        "stored_truncated": True,
    }


def register_content_backend() -> bool:
    """Register traces ``read_content`` when both packages import. False otherwise."""
    try:
        from runner import register_content_backend as register
    except ImportError:
        return False
    try:
        import agents_traces.content  # noqa: F401
    except ImportError:
        return False
    register(traces_content_backend)
    return True


def register_final_check() -> bool:
    """Register the evidence side-effect check. False when the harness has no hook."""
    try:
        from runner import register_final_check as register
    except ImportError:
        return False
    from .evidence import harness_final_check

    register(harness_final_check)
    return True


def register_recall() -> bool:
    """Register the memory recall provider when both packages import."""
    try:
        from runner import register_recall_provider as register
    except ImportError:
        return False
    try:
        import agents_memory.store  # noqa: F401
    except ImportError:
        return False
    from .recall import remember

    register(remember)
    return True


def register_session_gate() -> bool:
    """Register the session bind gate (first host-local tool →
    ``session:host`` datom). False when the harness lacks the hook."""
    try:
        from runner import register_session_gate as register
    except ImportError:
        return False
    from .session import session_bind_gate

    register(session_bind_gate)
    return True


def _terminal_call(mod, args) -> tuple[list[str], str] | None:
    """``(argv, shell line)`` of a terminal call that starts a command."""
    from runner.approval import _extract_terminal_op

    name = str(mod.get("name") or "")
    if not name.startswith("mcp.terminal"):
        return None
    op, extracted = _extract_terminal_op(name, args)
    if op in ("write", "edit"):
        return None
    inner = args.get("arguments") if isinstance(args, dict) and set(args) == {"arguments"} else args
    line = inner if isinstance(inner, str) else ""
    if isinstance(inner, dict) and inner.get("argv") is None:
        line = next((str(inner[key]) for key in ("cmd", "command") if isinstance(inner.get(key), str)), "")
    words = [str(word) for word in extracted.get("argv") or []]
    if not words and not line:
        line = f"(unreadable) {inner}"  # never let a call pass because its shape is new
    return words, line


def _writes_outside(name: str, args) -> bool:
    """Whether a file tool changes something that is not in the work folder."""
    from pathlib import Path

    from runner.approval import _extract_terminal_op

    if not name.startswith("mcp.terminal"):
        return False
    path = str(_extract_terminal_op(name, args)[1].get("path") or "")
    root = Path(os.environ.get("AGENTS_WORKDIR") or os.getcwd()).expanduser().resolve()
    return not (root / path).resolve().is_relative_to(root)


def _waived(mod, args) -> bool:
    from runner.approval import _verb_arg_rearms

    return mod.get("approval_ask") is False and not _verb_arg_rearms(mod, args)


def turn_mode_action_classifier(mod, args):
    """What a call means for the permission level of this turn.

    ``turn.mutating`` (plan: denied) and ``turn.change`` (ask: asked) mark
    everything that does more than look. ``turn.high_risk`` marks what the
    level "auto" asks the person about; ``turn.unasked`` is the same step in a
    turn where nobody can be asked, and it is denied. The harness drops the
    keys of a classifier that fails, so a failure here counts as risky.
    """
    from . import risk
    from .turn_modes import CHANGE_ACTION, HIGH_RISK_ACTION, MUTATING_ACTION, UNASKED_ACTION

    mode = os.environ.get("KLANKER_TURN_MODE", "auto").strip().lower() or "auto"
    if mode not in ("ask", "plan", "auto"):
        return []
    asks = HIGH_RISK_ACTION if os.environ.get("AGENTS_APPROVAL_CMD", "").strip() else UNASKED_ACTION
    try:
        from runner.approval import call_is_mutator

        if not call_is_mutator(mod, args):
            return []
        call = _terminal_call(mod, args)
        if mode != "auto":
            if call is not None and risk.only_looks(*call):
                return []
            if mode == "ask":
                return [] if _waived(mod, args) else [CHANGE_ACTION]
            return [MUTATING_ACTION]
        name = str(mod.get("name") or "")
        if call is not None:
            risky = risk.command_needs_yes(*call)
        elif _writes_outside(name, args):
            risky = risk.tool_needs_yes(name, args)
        else:
            risky = name in risk.JUDGED_TOOLS and risk.tool_needs_yes(name, args)
        return [MUTATING_ACTION, asks] if risky else [MUTATING_ACTION]
    except Exception:  # noqa: BLE001
        log.warning("a step could not be classified and counts as risky", exc_info=True)
        return [MUTATING_ACTION, CHANGE_ACTION, asks]


def register_turn_mode_policy() -> bool:
    """Register canonical-mode action classification when the harness supports it."""
    try:
        from runner.approval_policy import register_action_classifier
    except ImportError:
        return False
    register_action_classifier(turn_mode_action_classifier)
    return True


def register_harness_hooks() -> dict[str, bool]:
    """Install both hooks. Failures are logged and do not raise."""
    installed = {"content_backend": False, "final_check": False,
                 "recall": False, "session_gate": False, "turn_mode_policy": False}
    try:
        installed["content_backend"] = register_content_backend()
    except Exception:
        log.warning("content backend was not registered", exc_info=True)
    try:
        installed["final_check"] = register_final_check()
    except Exception:
        log.warning("final check was not registered", exc_info=True)
    try:
        installed["recall"] = register_recall()
    except Exception:
        log.warning("recall provider was not registered", exc_info=True)
    try:
        installed["session_gate"] = register_session_gate()
    except Exception:
        log.warning("session gate was not registered", exc_info=True)
    try:
        installed["turn_mode_policy"] = register_turn_mode_policy()
    except Exception:
        log.warning("turn-mode policy was not registered", exc_info=True)
    return installed

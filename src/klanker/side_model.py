"""One short question to a model beside the turn, such as a safety check."""
from __future__ import annotations

import logging
import os
import queue
import threading
import time
from collections.abc import Callable

log = logging.getLogger(__name__)


def ask(system: str, prompt: str, *, provider: str = "", model: str = "", extra: dict | None = None) -> str:
    """The answer of ``model``, else of the model of this turn. Its tokens count for the chat."""
    from runner.providers import CompletionRequest, get_provider

    if not model:
        provider, model = os.environ.get("AGENTS_TURN_PROVIDER", ""), os.environ.get("AGENTS_TURN_MODEL", "")
    started = time.perf_counter()
    result = get_provider(provider).complete(CompletionRequest(
        messages=[{"role": "system", "content": system}, {"role": "user", "content": prompt}],
        model=model, extra=dict(extra or {}),
    ))
    try:
        from runner.loop import _record_llm_usage

        _record_llm_usage(os.environ.get("AGENTS_SESSION", ""), result.usage, model=model,
                          duration_ms=round((time.perf_counter() - started) * 1000, 1))
    except Exception:  # noqa: BLE001 - counting tokens must not decide anything
        log.warning("the tokens of a side question were not counted", exc_info=True)
    return result.text or ""


def within(seconds: float, call: Callable[[], str]) -> str | None:
    """What ``call`` returns, or None when it fails or takes longer."""
    answers: queue.Queue[str | None] = queue.Queue()

    def work() -> None:
        try:
            answers.put(call())
        except Exception:  # noqa: BLE001 - any failure means "no answer"
            log.warning("a side question to a model failed", exc_info=True)
            answers.put(None)

    threading.Thread(target=work, daemon=True).start()
    try:
        return answers.get(timeout=seconds)
    except queue.Empty:
        return None

"""Deterministic scripted turn provider for the inproc-real conformance backend.

This is test-only fixture code exercising the REAL kernel turn pipeline —
dispatcher validation, capability-provider resolution, lease orchestration,
the events hub, and stream subscription — with deterministic scripted output
instead of a live model.  It mirrors the reference oracle's fixture script
exactly so oracle and real-kernel cells measure the same contract:

- ``HOLD-UNTIL-STEER …`` input holds token output until a steer lands;
- ``HOLD …`` input runs without output until cancelled;
- anything else emits the two scripted tokens ``reference-``/``output``
  with the reference timing profile, then settles with the joined text.
"""
from __future__ import annotations

import threading
import time
from typing import Any


class _ScriptedHandle:
    def __init__(self, record: dict[str, Any]):
        self._record = record

    def cancel(self) -> bool:
        self._record["cancel_event"].set()
        return True

    def steer(self, text: str) -> bool:
        # The kernel has already queued the steer delta at this point (the
        # ordering contract), so releasing the gate can never race tokens
        # ahead of the steer frame.
        self._record["steers"].append(text)
        self._record["steer_event"].set()
        return True


class ScriptedTurnProvider:
    """Fixture provider implementing the kernel's internal turn interface."""

    def start(self, request, sink):
        text = request.text
        if text.startswith("HOLD-UNTIL-STEER"):
            hold_mode = "steer"
        elif text.startswith("HOLD"):
            hold_mode = "forever"
        else:
            hold_mode = None
        record = {
            "turn_id": request.turn_id,
            "cancel_event": threading.Event(),
            "steer_event": threading.Event(),
            "steers": [],
            "hold_mode": hold_mode,
        }

        def work() -> None:
            try:
                if hold_mode == "steer":
                    while not record["steer_event"].is_set() and not record["cancel_event"].is_set():
                        time.sleep(0.005)
                if not record["cancel_event"].is_set() and hold_mode != "forever":
                    # The initial delay gives a subscriber a deterministic
                    # window to attach before deltas begin.
                    time.sleep(0.08)
                    tokens: list[str] = []
                    for token in ("reference-", "output"):
                        if record["cancel_event"].is_set():
                            break
                        tokens.append(token)
                        sink.token(token)
                        time.sleep(0.035)
                    if not record["cancel_event"].is_set():
                        sink.complete({"text": "".join(tokens)})
                        return
                while hold_mode == "forever" and not record["cancel_event"].is_set():
                    time.sleep(0.01)
                if record["cancel_event"].is_set():
                    sink.cancelled()
                    return
                # A steer-gated turn whose gate never released but that was
                # not cancelled is impossible by construction; guard anyway.
                sink.fail("internal", "scripted turn ended without a determinate outcome")
            except Exception as exc:  # defensive: a fixture worker must still settle
                sink.fail("internal", f"scripted turn worker failed: {type(exc).__name__}: {exc}")

        thread = threading.Thread(target=work, name=f"scripted-{request.turn_id}", daemon=True)
        thread.start()
        return _ScriptedHandle(record)

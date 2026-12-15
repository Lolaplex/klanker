"""Thread-safe, fail-isolated lifecycle event bus.

The bus is deliberately small: harness and shell surfaces can emit typed
lifecycle events without inheriting each other's failures. Subscribers are
synchronous, registration order is emission order, wildcard ``*`` subscribers
run after exact-event subscribers, and exceptions are logged loudly while the
caller continues unless the bus is constructed with ``strict=True``.
"""
from __future__ import annotations

import logging
import threading
import time
from collections import deque
from collections.abc import Callable, Mapping
from typing import Any

log = logging.getLogger("klanker.lifecycle")

EVENT_TURN_START = "turn.start"
EVENT_TURN_TOOL_BEFORE = "turn.tool_before"
EVENT_TURN_TOOL_AFTER = "turn.tool_after"
EVENT_TURN_END = "turn.end"
EVENT_TURN_ERROR = "turn.error"
EVENT_SESSION_OPEN = "session.open"
EVENT_SESSION_CLOSE = "session.close"
EVENT_APPROVAL_REQUESTED = "approval.requested"
EVENT_APPROVAL_RESOLVED = "approval.resolved"
EVENT_SYNC_INGESTED = "sync.ingested"

LIFECYCLE_EVENTS = frozenset(
    {
        EVENT_TURN_START,
        EVENT_TURN_TOOL_BEFORE,
        EVENT_TURN_TOOL_AFTER,
        EVENT_TURN_END,
        EVENT_TURN_ERROR,
        EVENT_SESSION_OPEN,
        EVENT_SESSION_CLOSE,
        EVENT_APPROVAL_REQUESTED,
        EVENT_APPROVAL_RESOLVED,
        EVENT_SYNC_INGESTED,
    }
)

Subscriber = Callable[[str, dict[str, Any]], None]


class LifecycleSubscription:
    """Idempotent unsubscribe handle returned by :meth:`LifecycleBus.subscribe`."""

    def __init__(self, bus: "LifecycleBus", token: int) -> None:
        self._bus = bus
        self._token = token
        self._active = True
        self._lock = threading.Lock()

    def unsubscribe(self) -> bool:
        with self._lock:
            if not self._active:
                return False
            self._active = False
        return self._bus._unsubscribe(self._token)

    @property
    def active(self) -> bool:
        with self._lock:
            return self._active

    def __enter__(self) -> "LifecycleSubscription":
        return self

    def __exit__(self, *_exc: object) -> None:
        self.unsubscribe()


class LifecycleBus:
    def __init__(self, *, strict: bool = False, buffer_size: int = 256) -> None:
        if not isinstance(buffer_size, int) or buffer_size < 0:
            raise ValueError("buffer_size must be a non-negative integer")
        self.strict = bool(strict)
        self._lock = threading.RLock()
        self._next_token = 0
        self._subscribers: dict[int, tuple[str, Subscriber]] = {}
        self._events: deque[dict[str, Any]] = deque(maxlen=buffer_size)

    def subscribe(self, event_or_wildcard: str, fn: Subscriber) -> LifecycleSubscription:
        """Subscribe to one typed event, an ``prefix.*`` family, or ``*``."""
        event = str(event_or_wildcard or "").strip()
        if not callable(fn):
            raise TypeError("subscriber must be callable")
        if event != "*" and not event.endswith(".*") and event not in LIFECYCLE_EVENTS:
            raise ValueError(f"unknown lifecycle event {event!r}")
        with self._lock:
            self._next_token += 1
            token = self._next_token
            self._subscribers[token] = (event, fn)
        return LifecycleSubscription(self, token)

    def _unsubscribe(self, token: int) -> bool:
        with self._lock:
            return self._subscribers.pop(token, None) is not None

    @staticmethod
    def _matches(pattern: str, event: str) -> bool:
        if pattern == "*" or pattern == event:
            return True
        return pattern.endswith(".*") and event.startswith(pattern[:-1])

    def _targets(self, event: str) -> list[tuple[int, Subscriber]]:
        with self._lock:
            rows = [(token, pattern, fn) for token, (pattern, fn) in self._subscribers.items()]
        exact = [(token, fn) for token, pattern, fn in rows if pattern == event]
        wild = [(token, fn) for token, pattern, fn in rows if pattern != event and self._matches(pattern, event)]
        return exact + wild

    def emit(self, event: str, payload: Mapping[str, Any] | None = None, **fields: Any) -> int:
        """Emit ``event`` synchronously and return the number of invoked subscribers."""
        name = str(event or "").strip()
        if name not in LIFECYCLE_EVENTS:
            raise ValueError(f"unknown lifecycle event {name!r}")
        if payload is not None and not isinstance(payload, Mapping):
            raise TypeError("payload must be a mapping")
        data = dict(payload or {})
        data.update(fields)
        data.setdefault("event", name)
        data.setdefault("ts", time.time())
        with self._lock:
            self._events.append({"event": name, "ts": data["ts"], "payload": dict(data)})
        failures: list[BaseException] = []
        invoked = 0
        for token, fn in self._targets(name):
            invoked += 1
            try:
                fn(name, dict(data))
            except BaseException as exc:  # noqa: BLE001 - subscriber isolation is the contract
                failures.append(exc)
                log.exception("lifecycle subscriber failed", extra={"event": name, "subscription": token})
                if self.strict:
                    raise RuntimeError(f"lifecycle subscriber failed for {name}: {exc}") from exc
        if self.strict and failures:
            raise RuntimeError(f"lifecycle subscriber failed for {name}: {failures[0]}") from failures[0]
        return invoked

    def recent(self, limit: int | None = None, *, event: str = "") -> list[dict[str, Any]]:
        """Return a copy of the bounded diagnostic ring buffer, oldest first."""
        with self._lock:
            rows = [dict(row, payload=dict(row["payload"])) for row in self._events]
        if event:
            rows = [row for row in rows if row["event"] == event]
        if limit is not None:
            if not isinstance(limit, int) or limit < 0:
                raise ValueError("limit must be a non-negative integer")
            rows = rows[-limit:] if limit else []
        return rows

    def clear(self) -> None:
        with self._lock:
            self._events.clear()

    def subscriber_count(self, event_or_wildcard: str = "") -> int:
        with self._lock:
            if not event_or_wildcard:
                return len(self._subscribers)
            return sum(1 for pattern, _fn in self._subscribers.values() if pattern == event_or_wildcard)


_default_lock = threading.Lock()
_default: LifecycleBus | None = None


def lifecycle_bus() -> LifecycleBus:
    """Process-local default bus."""
    global _default
    with _default_lock:
        if _default is None:
            _default = LifecycleBus()
        return _default


def reset_lifecycle_bus_for_tests() -> None:
    global _default
    with _default_lock:
        _default = None

"""Transport-agnostic abi/v1 stream event hub.

The hub is deliberately independent of sockets, SSE framing, and Python object
identity of callers.  Its semantics are the conformance contract: every topic
opens with a baseline, deltas are typed and sequenced per topic, terminals ride
their owning topic, and a gap is repaired by an explicit replacement baseline.
"""
from __future__ import annotations

import copy
import queue
import threading
from collections import deque
from typing import Any

INITIAL_TOPICS = ("turn", "jobs", "ui-state", "plugin", "presence", "workshop")
DEFAULT_REPLAY_LIMIT = 256


def deepcopy_json(value: Any) -> Any:
    return copy.deepcopy(value)


class StreamSubscription:
    """Queue-backed subscription handle shared by in-process and HTTP bindings."""

    def __init__(self, hub: "StreamHub", topics: list[str], operation_id: str | None = None):
        self.hub = hub
        self.topics = list(topics)
        self.operation_id = operation_id
        self.queue: queue.Queue[dict[str, Any] | None] = queue.Queue()
        self.active = True
        self.expected_seq: dict[str, int] = {}

    def accepts(self, event: dict[str, Any]) -> bool:
        if not self.active or event.get("topic") not in self.topics:
            return False
        if self.operation_id is None:
            return True
        if event.get("event") == "terminal":
            return event.get("operation_id") == self.operation_id
        if event.get("event") == "delta":
            payload = event.get("payload")
            return isinstance(payload, dict) and payload.get("operation_id") == self.operation_id
        return event.get("event") == "baseline"

    def push(self, event: dict[str, Any]) -> None:
        if self.accepts(event):
            self.queue.put(deepcopy_json(event))

    def next_event(self, timeout_ms: int = 3000) -> dict[str, Any]:
        try:
            item = self.queue.get(timeout=max(timeout_ms, 1) / 1000.0)
        except queue.Empty as exc:
            raise TimeoutError(f"timed out after {timeout_ms} ms waiting for stream event") from exc
        if item is None:
            raise RuntimeError("stream subscription is closed")

        if item.get("event") in {"delta", "terminal"}:
            topic = item["topic"]
            expected = self.expected_seq.get(topic, 0) + 1
            actual = int(item["seq"])
            if actual != expected:
                replacement = self.hub.baseline_event(topic)
                self.expected_seq[topic] = int(replacement["seq"])
                return replacement
            self.expected_seq[topic] = actual
        elif item.get("event") == "baseline":
            self.expected_seq[item["topic"]] = int(item["seq"])
        return item

    def close(self) -> None:
        if self.active:
            self.active = False
            self.hub.unsubscribe(self)
            self.queue.put(None)


class StreamHub:
    """Per-topic baseline + monotonically sequenced typed-delta event hub."""

    def __init__(self, replay_limit: int = DEFAULT_REPLAY_LIMIT):
        if replay_limit < 1:
            raise ValueError("replay_limit must be positive")
        self.lock = threading.RLock()
        self.generation = 1
        self.seq = {topic: 0 for topic in INITIAL_TOPICS}
        self.state = {
            "turn": {"turns": {}},
            "jobs": {"jobs": {}},
            "ui-state": {},
            "plugin": {"plugins": {}},
            "presence": {},
            "workshop": {},
        }
        self.replay_limit = int(replay_limit)
        self.replay: dict[str, deque[dict[str, Any]]] = {
            topic: deque(maxlen=self.replay_limit) for topic in INITIAL_TOPICS
        }
        self.subscribers: list[StreamSubscription] = []
        # ``incremental == recompute``: durable topics may register a hydrator
        # that rebuilds the baseline snapshot from persisted truth, so a cold
        # baseline equals what deltas would have produced.
        self.hydrators: dict[str, Any] = {}

    def cursor(self, topic: str = "turn") -> str:
        with self.lock:
            return f"{self.generation}:{self.seq[topic]}"

    def cursor_status(self, topic: str, cursor: str | None) -> str:
        """Return ``fresh``, ``valid``, or ``expired`` for a resume cursor.

        abi/v1 subscriptions still open with a baseline.  The status is used to
        make the expiry decision explicit and auditable rather than silently
        treating every cursor alike.
        """
        if cursor is None:
            return "fresh"
        try:
            generation_s, seq_s = cursor.split(":", 1)
            generation = int(generation_s)
            seq = int(seq_s)
        except (ValueError, AttributeError):
            return "expired"
        with self.lock:
            if topic not in self.seq or generation != self.generation or seq < 0:
                return "expired"
            if seq > self.seq[topic]:
                return "expired"
            frames = list(self.replay[topic])
            if not frames:
                return "valid" if seq == self.seq[topic] else "expired"
            oldest = int(frames[0]["seq"])
            return "valid" if seq >= oldest - 1 else "expired"

    def baseline_event(self, topic: str) -> dict[str, Any]:
        with self.lock:
            if topic not in self.seq:
                raise ValueError(f"unknown stream topic: {topic}")
            hydrator = self.hydrators.get(topic)
            if hydrator is not None:
                self.state[topic] = hydrator()
            return {
                "event": "baseline",
                "generation": self.generation,
                "seq": self.seq[topic],
                "cursor": f"{self.generation}:{self.seq[topic]}",
                "topic": topic,
                "data": deepcopy_json(self.state[topic]),
            }

    def subscribe(
        self,
        topics: list[str],
        cursor: str | None = None,
        operation_id: str | None = None,
    ) -> StreamSubscription:
        unknown = [topic for topic in topics if topic not in self.seq]
        if unknown:
            raise ValueError(f"unknown stream topic(s): {', '.join(unknown)}")
        if not topics:
            raise ValueError("at least one stream topic is required")
        # Compute cursor status before opening.  The baseline is intentionally
        # still authoritative; this bounded replay buffer makes expiry explicit
        # and is the seam later transport resume logic can use without changing
        # the event contract.
        for topic in topics:
            self.cursor_status(topic, cursor)
        sub = StreamSubscription(self, topics, operation_id=operation_id)
        with self.lock:
            for topic in topics:
                baseline = self.baseline_event(topic)
                sub.expected_seq[topic] = int(baseline["seq"])
                sub.queue.put(baseline)
            self.subscribers.append(sub)
        return sub

    def unsubscribe(self, sub: StreamSubscription) -> None:
        with self.lock:
            if sub in self.subscribers:
                self.subscribers.remove(sub)

    def _publish(self, topic: str, event: dict[str, Any]) -> None:
        with self.lock:
            subscribers = list(self.subscribers)
        for sub in subscribers:
            sub.push(event)

    def _advance_seq_locked(self, topic: str) -> int:
        if topic not in self.seq:
            raise ValueError(f"unknown stream topic: {topic}")
        self.seq[topic] += 1
        return self.seq[topic]

    def _remember_locked(self, topic: str, event: dict[str, Any]) -> None:
        self.replay[topic].append(deepcopy_json(event))

    def publish_delta(self, topic: str, op: str, payload: dict[str, Any], mutate=None) -> dict[str, Any]:
        if op not in {"append", "insert", "remove", "patch", "replace"}:
            raise ValueError(f"unknown abi/v1 delta op: {op}")
        with self.lock:
            seq = self._advance_seq_locked(topic)
            if mutate is not None:
                mutate(self.state[topic])
            event = {
                "event": "delta",
                "op": op,
                "generation": self.generation,
                "seq": seq,
                "cursor": f"{self.generation}:{seq}",
                "topic": topic,
                "payload": deepcopy_json(payload),
            }
            self._remember_locked(topic, event)
            self._publish(topic, event)
        return event

    def publish_terminal(
        self,
        topic: str,
        kind: str,
        operation_id: str,
        result: Any = None,
        error: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        owning_topic = {"turn_end": "turn", "job_end": "jobs"}.get(kind)
        if owning_topic != topic:
            raise ValueError(f"terminal kind {kind!r} must ride topic {owning_topic!r}, not {topic!r}")
        with self.lock:
            seq = self._advance_seq_locked(topic)
            event: dict[str, Any] = {
                "event": "terminal",
                "kind": kind,
                "settled": True,
                "operation_id": operation_id,
                "topic": topic,
                "generation": self.generation,
                "seq": seq,
                "cursor": f"{self.generation}:{seq}",
            }
            if result is not None:
                event["result"] = deepcopy_json(result)
            if error is not None:
                event["error"] = deepcopy_json(error)
            self._remember_locked(topic, event)
            self._publish(topic, event)
        return event

    def close(self) -> None:
        with self.lock:
            subscribers = list(self.subscribers)
            self.subscribers.clear()
        for sub in subscribers:
            sub.active = False
            sub.queue.put(None)

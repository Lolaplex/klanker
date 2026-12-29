"""Tests for the board live presence reporter."""
from __future__ import annotations

import pytest

from klanker.kernel.board_presence import PresenceReporter, resolve_session_did


# ----------------------------------------------------------------------
# session -> DID resolution


def test_resolve_map_wins():
    assert (
        resolve_session_did("s1", session_map={"s1": "did:map"}, host_did="did:host") == "did:map"
    )


def test_resolve_host_fallback():
    assert resolve_session_did("s1", session_map={}, host_did="did:host") == "did:host"
    assert resolve_session_did("s1", host_did="did:host") == "did:host"


def test_resolve_unresolved():
    assert resolve_session_did("s1") == ""
    assert resolve_session_did("s1", session_map={"other": "did:x"}) == ""
    assert resolve_session_did("") == ""
    assert resolve_session_did("", host_did="did:host") == ""


# ----------------------------------------------------------------------
# reporter emission


def collect():
    posts = []

    def post_fn(payload):
        posts.append(payload)

    return posts, post_fn


def test_turn_start_emits_claim_working():
    posts, post_fn = collect()
    rep = PresenceReporter(post_fn, host_did="did:host", workspace_id="ws1")
    out = rep.note_event("turn.start", session_id="s1", summary="editing", ts=100.0)
    assert out is not None
    assert len(posts) == 1
    p = posts[0]
    assert p["verb"] == "presence"
    assert p["actor_did"] == "did:host"
    assert p["session_id"] == "s1"
    assert p["workspace_id"] == "ws1"
    assert p["state"] == "working"
    assert p["summary"] == "editing"
    assert p["ts"] == 100.0


def test_turn_end_emits_idle():
    posts, post_fn = collect()
    rep = PresenceReporter(post_fn, host_did="did:host")
    rep.note_event("turn.start", session_id="s1", ts=100.0)
    out = rep.note_event("turn.end", session_id="s1", ts=105.0)
    assert out is not None
    assert posts[-1]["state"] == "idle"
    assert len(posts) == 2


def test_map_did_used_over_host():
    posts, post_fn = collect()
    rep = PresenceReporter(post_fn, session_map={"s1": "did:agent"}, host_did="did:host")
    rep.note_event("turn.start", session_id="s1", ts=100.0)
    assert posts[0]["actor_did"] == "did:agent"


def test_unresolved_session_drops_silently():
    posts, post_fn = collect()
    rep = PresenceReporter(post_fn)
    out = rep.note_event("turn.start", session_id="s1", ts=100.0)
    assert out is None
    assert posts == []


def test_unknown_event_ignored():
    posts, post_fn = collect()
    rep = PresenceReporter(post_fn, host_did="did:host")
    assert rep.note_event("some.other", session_id="s1", ts=100.0) is None
    assert posts == []


# ----------------------------------------------------------------------
# throttle / dedupe


def test_same_state_inside_interval_deduped():
    posts, post_fn = collect()
    rep = PresenceReporter(post_fn, host_did="did:host", min_interval_s=30.0)
    rep.note_event("heartbeat", session_id="s1", ts=100.0)
    out = rep.note_event("heartbeat", session_id="s1", ts=110.0)
    assert out is None
    assert len(posts) == 1


def test_same_state_after_interval_posts():
    posts, post_fn = collect()
    rep = PresenceReporter(post_fn, host_did="did:host", min_interval_s=30.0)
    rep.note_event("heartbeat", session_id="s1", ts=100.0)
    out = rep.note_event("heartbeat", session_id="s1", ts=131.0)
    assert out is not None
    assert len(posts) == 2


def test_state_change_never_throttled():
    posts, post_fn = collect()
    rep = PresenceReporter(post_fn, host_did="did:host", min_interval_s=30.0)
    rep.note_event("turn.start", session_id="s1", ts=100.0)
    out = rep.note_event("turn.end", session_id="s1", ts=101.0)
    assert out is not None
    assert len(posts) == 2


def test_sessions_throttled_independently():
    posts, post_fn = collect()
    rep = PresenceReporter(post_fn, host_did="did:host", min_interval_s=30.0)
    rep.note_event("heartbeat", session_id="s1", ts=100.0)
    rep.note_event("heartbeat", session_id="s2", ts=101.0)
    assert len(posts) == 2


# ----------------------------------------------------------------------
# fail-soft network errors


def test_post_error_never_raises():
    def boom(payload):
        raise ConnectionError("board unreachable")

    rep = PresenceReporter(boom, host_did="did:host")
    out = rep.note_event("turn.start", session_id="s1", ts=100.0)
    assert out is not None  # payload was built and dispatch was attempted
    assert rep.post_error_count == 1


def test_post_error_loop_survives():
    calls = {"n": 0}

    def sometimes(payload):
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("flaky")

    rep = PresenceReporter(sometimes, host_did="did:host", min_interval_s=0.0)
    rep.note_event("turn.start", session_id="s1", ts=100.0)
    rep.note_event("heartbeat", session_id="s1", ts=110.0)
    assert calls["n"] == 2
    assert rep.post_error_count == 1

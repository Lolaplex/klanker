"""Wave A3a unit tests: kernel host-rpc registry (abi/v1 §9).

Covers register/invoke/res round-trips, §9 targeting rules, timeout, cancel,
heartbeat-miss -> missing -> reconnect, frame validation, and plugin grant
gating — all in-process against the real registry + capability resolver.
"""
from __future__ import annotations

import threading
import time

import pytest

from klanker.kernel.capabilities import CapabilityRegistry
from klanker.kernel.errors import VerbError
from klanker.kernel.host_rpc import HostRpcRegistry, provider_id_for, validate_upstream_frame

OPERATOR = {"id": "operator:test", "class": "operator-ui", "grants": ["operator:control-plane"]}
PLUGIN_GRANTED = {"id": "plugin.ok", "class": "plugin-t2", "grants": ["cap:host.echo"]}
PLUGIN_DENIED = {"id": "plugin.denied", "class": "plugin-t2", "grants": []}

WS = "ws-test"


def _registry(**kwargs) -> HostRpcRegistry:
    kwargs.setdefault("auto_sweep", False)
    return HostRpcRegistry(CapabilityRegistry(), **kwargs)


def _register(reg: HostRpcRegistry, device_id: str, capabilities=None) -> dict:
    session = reg.attach(device_id)
    capabilities = capabilities if capabilities is not None else [{"capability_id": "host.echo"}]
    result = reg.handle_frame(
        device_id,
        {"frame": "rpc-register", "device_id": device_id, "capabilities": capabilities},
    )
    return session, result


def _pump_answer(reg: HostRpcRegistry, session, device_id: str, result=None, error=None, delay=0.0):
    """Fake desktop: consume one rpc-req and answer rpc-res upstream."""

    def work():
        frame = session.next_frame(timeout_ms=3000)
        assert frame["frame"] == "rpc-req"
        if delay:
            time.sleep(delay)
        res = {
            "frame": "rpc-res",
            "device_id": device_id,
            "req_id": frame["req_id"],
            "ok": error is None,
        }
        if error is None:
            res["result"] = result if result is not None else {"echo": frame["params"]}
        else:
            res["error"] = error
        reg.handle_frame(device_id, res)

    thread = threading.Thread(target=work, name="fake-desktop", daemon=True)
    thread.start()
    return thread


# ---------------------------------------------------------------------------
# register / list / resolution


def test_register_makes_host_capability_visible_and_scoped():
    reg = _registry()
    session, result = _register(reg, "dev-a")
    try:
        assert result == {"registered": True, "device_id": "dev-a", "capabilities": ["host.echo"]}
        entries = reg.capabilities.entries()
        providers = entries["host.echo"]
        assert len(providers) == 1
        assert providers[0]["provider_id"] == provider_id_for("dev-a")
        assert providers[0]["device_id"] == "dev-a"
        assert providers[0]["origin"] == "host"
        resolution = reg.capabilities.resolve({"capability_id": "host.echo"}, OPERATOR, WS)
        assert resolution["status"] == "ok"
        assert resolution["provider"]["device_id"] == "dev-a"
        assert reg.devices()[0]["status"] == "active"
        assert reg.devices()[0]["connected"] is True
    finally:
        reg.close()


def test_targeting_explicit_missing_and_ambiguous():
    reg = _registry()
    s1, _ = _register(reg, "dev-a")
    s2, _ = _register(reg, "dev-b")
    try:
        explicit = reg.capabilities.resolve({"capability_id": "host.echo", "device_id": "dev-a"}, OPERATOR, WS)
        assert explicit["status"] == "ok"
        assert explicit["provider"]["device_id"] == "dev-a"

        unknown = reg.capabilities.resolve({"capability_id": "host.echo", "device_id": "dev-zzz"}, OPERATOR, WS)
        assert unknown["status"] == "missing"

        untargeted = reg.capabilities.resolve({"capability_id": "host.echo"}, OPERATOR, WS)
        assert untargeted["status"] == "ambiguous"
        assert {c["device_id"] for c in untargeted["candidates"]} == {"dev-a", "dev-b"}

        zero = reg.capabilities.resolve({"capability_id": "host.nothing"}, OPERATOR, WS)
        assert zero["status"] == "missing"
    finally:
        reg.close()


def test_register_replaces_declared_set_and_rejects_non_host_ids():
    reg = _registry()
    session, _ = _register(reg, "dev-a", [{"capability_id": "host.echo"}, {"capability_id": "host.overlay.show"}])
    try:
        assert set(reg.devices()[0]["capabilities"]) == {"host.echo", "host.overlay.show"}
        _, result = _register(reg, "dev-a", [{"capability_id": "host.selection.read"}])
        assert result["capabilities"] == ["host.selection.read"]
        entries = reg.capabilities.entries()
        assert set(entries) == {"host.selection.read"}
    finally:
        reg.close()

    reg = _registry()
    reg.attach("dev-a")
    try:
        with pytest.raises(VerbError) as exc:
            reg.handle_frame(
                "dev-a",
                {
                    "frame": "rpc-register",
                    "device_id": "dev-a",
                    "capabilities": [{"capability_id": "system.health.read"}],
                },
            )
        assert exc.value.code == "invalid_request"
    finally:
        reg.close()


# ---------------------------------------------------------------------------
# invoke round-trips


def test_invoke_roundtrip_over_session_queue():
    reg = _registry()
    session, _ = _register(reg, "dev-a")
    try:
        pump = _pump_answer(reg, session, "dev-a")
        resolution = reg.capabilities.resolve({"capability_id": "host.echo"}, OPERATOR, WS)
        output = reg.capabilities.invoke(
            resolution["provider"]["provider_id"],
            {"selection": "text"},
            OPERATOR,
            {"workspace_id": WS, "timeout_ms": 5000},
        )
        pump.join(timeout=3)
        assert output == {"echo": {"selection": "text"}}
    finally:
        reg.close()


def test_invoke_timeout_maps_to_spec_error():
    reg = _registry()
    session, _ = _register(reg, "dev-a")
    try:
        # Fake desktop reads the frame but never answers.
        def consume():
            session.next_frame(timeout_ms=3000)

        threading.Thread(target=consume, daemon=True).start()
        with pytest.raises(VerbError) as exc:
            reg.invoke("dev-a", "host.echo", {}, 100, OPERATOR)
        assert exc.value.code == "timeout"
        assert exc.value.details["req_id"].startswith("rpc-")
        assert reg.pending() == []
    finally:
        reg.close()


def test_invoke_device_error_shape_propagates():
    reg = _registry()
    session, _ = _register(reg, "dev-a")
    try:
        pump = _pump_answer(
            reg,
            session,
            "dev-a",
            error={"code": "forbidden", "message": "operator denied overlay", "retryable": False},
        )
        with pytest.raises(VerbError) as exc:
            reg.invoke("dev-a", "host.echo", {}, 5000, OPERATOR)
        pump.join(timeout=3)
        assert exc.value.code == "forbidden"
        assert "denied" in exc.value.message
    finally:
        reg.close()


def test_invoke_missing_when_device_disconnected():
    reg = _registry()
    session, _ = _register(reg, "dev-a")
    reg.detach("dev-a", session)
    try:
        with pytest.raises(VerbError) as exc:
            reg.invoke("dev-a", "host.echo", {}, 1000, OPERATOR)
        assert exc.value.code == "missing_capability"
        assert reg.capabilities.resolve({"capability_id": "host.echo"}, OPERATOR, WS)["status"] == "missing"
    finally:
        reg.close()


def test_cancel_enqueues_rpc_cancel_and_settles_cancelled():
    reg = _registry()
    session, _ = _register(reg, "dev-a")
    outcome: dict = {}

    def invoke():
        try:
            outcome["result"] = reg.invoke("dev-a", "host.echo", {}, 10000, OPERATOR)
        except VerbError as exc:
            outcome["error"] = exc

    thread = threading.Thread(target=invoke, daemon=True)
    thread.start()
    try:
        req = session.next_frame(timeout_ms=3000)
        assert req["frame"] == "rpc-req"
        assert reg.cancel(req["req_id"]) is True
        cancel = session.next_frame(timeout_ms=3000)
        assert cancel == {"frame": "rpc-cancel", "device_id": "dev-a", "req_id": req["req_id"]}
        # Spec §9.5: the desktop must still answer rpc-res with cancelled.
        reg.handle_frame(
            "dev-a",
            {
                "frame": "rpc-res",
                "device_id": "dev-a",
                "req_id": req["req_id"],
                "ok": False,
                "error": {"code": "cancelled", "message": "request cancelled by caller", "retryable": False},
            },
        )
        thread.join(timeout=5)
        assert outcome["error"].code == "cancelled"
        assert reg.cancel("rpc-nonexistent") is False
    finally:
        thread.join(timeout=3)
        reg.close()


# ---------------------------------------------------------------------------
# heartbeat / disconnect liveness


def test_disconnect_marks_missing_and_settles_pending_timeout():
    reg = _registry()
    session, _ = _register(reg, "dev-a")
    outcome: dict = {}

    def invoke():
        try:
            reg.invoke("dev-a", "host.echo", {}, 30000, OPERATOR)
        except VerbError as exc:
            outcome["error"] = exc

    thread = threading.Thread(target=invoke, daemon=True)
    thread.start()
    try:
        req = session.next_frame(timeout_ms=3000)
        assert req["frame"] == "rpc-req"
        reg.detach("dev-a", session)
        thread.join(timeout=5)
        assert outcome["error"].code == "timeout"
        assert reg.capabilities.resolve({"capability_id": "host.echo"}, OPERATOR, WS)["status"] == "missing"
        assert reg.devices()[0]["status"] == "missing"
        assert reg.devices()[0]["connected"] is False
    finally:
        thread.join(timeout=3)
        reg.close()


def test_heartbeat_miss_then_reconnect_restores():
    now = [1000.0]
    reg = _registry(clock=lambda: now[0], heartbeat_miss_ms=500)
    session, _ = _register(reg, "dev-a")
    try:
        # Upstream heartbeat refreshes liveness; sweep inside the window is clean.
        reg.handle_frame("dev-a", {"frame": "rpc-heartbeat", "device_id": "dev-a", "ts": time.time()})
        now[0] += 0.3
        assert reg.sweep() == []
        assert reg.capabilities.resolve({"capability_id": "host.echo"}, OPERATOR, WS)["status"] == "ok"

        # Miss window expires -> session closed, providers missing.
        now[0] += 0.3
        assert reg.sweep() == ["dev-a"]
        assert reg.capabilities.resolve({"capability_id": "host.echo"}, OPERATOR, WS)["status"] == "missing"

        # Reconnect: new stream + re-register restores providers.
        session2, result = _register(reg, "dev-a")
        assert result["registered"] is True
        assert reg.capabilities.resolve({"capability_id": "host.echo"}, OPERATOR, WS)["status"] == "ok"
        assert reg.devices()[0]["status"] == "active"
    finally:
        reg.close()


def test_reconnect_supersedes_stale_session():
    reg = _registry()
    first = reg.attach("dev-a")
    second = reg.attach("dev-a")
    try:
        with pytest.raises(RuntimeError):
            first.next_frame(timeout_ms=3000)
        # Detaching the superseded session must not kill the live one.
        reg.detach("dev-a", first)
        assert reg._has_session("dev-a")
        reg.detach("dev-a", second)
        assert not reg._has_session("dev-a")
    finally:
        reg.close()


def test_reconnect_requires_reregister_before_providers_restore():
    reg = _registry()
    session, _ = _register(reg, "dev-a")
    assert reg.capabilities.resolve({"capability_id": "host.echo"}, OPERATOR, WS)["status"] == "ok"
    # A fresh attach without rpc-register must not keep serving the stale set.
    second = reg.attach("dev-a")
    try:
        assert reg.capabilities.resolve({"capability_id": "host.echo"}, OPERATOR, WS)["status"] == "missing"
        reg.handle_frame(
            "dev-a",
            {"frame": "rpc-register", "device_id": "dev-a", "capabilities": [{"capability_id": "host.echo"}]},
        )
        assert reg.capabilities.resolve({"capability_id": "host.echo"}, OPERATOR, WS)["status"] == "ok"
    finally:
        reg.close()


# ---------------------------------------------------------------------------
# frame validation and credential binding


def test_frame_device_id_must_match_credential():
    reg = _registry()
    reg.attach("dev-a")
    try:
        with pytest.raises(VerbError) as exc:
            reg.handle_frame(
                "dev-a",
                {"frame": "rpc-register", "device_id": "dev-evil", "capabilities": [{"capability_id": "host.echo"}]},
            )
        assert exc.value.code == "forbidden"
    finally:
        reg.close()


def test_register_requires_open_stream():
    reg = _registry()
    try:
        with pytest.raises(VerbError) as exc:
            reg.handle_frame(
                "dev-a",
                {"frame": "rpc-register", "device_id": "dev-a", "capabilities": [{"capability_id": "host.echo"}]},
            )
        assert exc.value.code == "invalid_request"
    finally:
        reg.close()


def test_stale_rpc_res_is_dropped_not_an_error():
    reg = _registry()
    reg.attach("dev-a")
    try:
        result = reg.handle_frame(
            "dev-a",
            {"frame": "rpc-res", "device_id": "dev-a", "req_id": "rpc-stale", "ok": True, "result": 1},
        )
        assert result["accepted"] is True
        assert result["settled"] is False
    finally:
        reg.close()


def test_upstream_frame_validation_matrix():
    with pytest.raises(VerbError):
        validate_upstream_frame("not-an-object")
    with pytest.raises(VerbError):
        validate_upstream_frame({"frame": "rpc-cancel", "device_id": "d", "req_id": "r"})  # downstream-only upstream
    with pytest.raises(VerbError):
        validate_upstream_frame({"frame": "rpc-req", "device_id": "d"})
    with pytest.raises(VerbError):
        validate_upstream_frame({"frame": "rpc-res", "device_id": "d", "req_id": "r", "ok": True, "bogus": 1})
    with pytest.raises(VerbError):
        validate_upstream_frame({"frame": "rpc-res", "device_id": "d", "req_id": "r", "ok": "yes"})
    with pytest.raises(VerbError):
        validate_upstream_frame({"frame": "rpc-heartbeat", "device_id": "d", "ts": "now"})
    with pytest.raises(VerbError):
        validate_upstream_frame({"frame": "rpc-register", "device_id": "d", "capabilities": "host.echo"})
    assert validate_upstream_frame({"frame": "rpc-heartbeat", "device_id": "d", "ts": 1.5})["ts"] == 1.5
    assert validate_upstream_frame({"frame": "rpc-res", "device_id": "d", "req_id": "r", "ok": True})["ok"] is True


# ---------------------------------------------------------------------------
# plugin grant gating (§9.6)


def test_plugin_needs_cap_grant_for_host_capability():
    reg = _registry()
    session, _ = _register(reg, "dev-a")
    try:
        denied = reg.capabilities.resolve({"capability_id": "host.echo"}, PLUGIN_DENIED, WS)
        assert denied["status"] == "forbidden"

        granted = reg.capabilities.resolve({"capability_id": "host.echo"}, PLUGIN_GRANTED, WS)
        assert granted["status"] == "ok"

        # Non-plugin callers are unaffected by the plugin grant gate.
        assert reg.capabilities.resolve({"capability_id": "host.echo"}, OPERATOR, WS)["status"] == "ok"

        pump = _pump_answer(reg, session, "dev-a")
        output = reg.capabilities.invoke(
            granted["provider"]["provider_id"], {"x": 1}, PLUGIN_GRANTED, {"workspace_id": WS}
        )
        pump.join(timeout=3)
        assert output == {"echo": {"x": 1}}
    finally:
        reg.close()

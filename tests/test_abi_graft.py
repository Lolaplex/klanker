"""Integration tests for the /v1/abi graft inside the relay HTTP server."""
from __future__ import annotations

import hashlib
import json
import threading
import urllib.error
import urllib.parse
import urllib.request

import pytest
from agents_relay.config import RelayConfig
from agents_workspace import Host

import agents_relay.http_adapter as adapter
from agents_relay.devices import mint_device
from klanker import mgmt
from klanker.abi_http import kernel_for_host, reset_kernel_cache

TOKEN = "abi-integration-token"


def _config() -> RelayConfig:
    return RelayConfig(
        loop_cmd=(),
        loop_provider="test",
        relay_secret=TOKEN,
        telegram_bot_token="",
        telegram_allowed_chat_ids=(),
        relay_host="127.0.0.1",
        relay_port=0,
        telegram_poll_timeout=0,
        webhook_secret="abi-integration-webhook",
    )


@pytest.fixture
def abi_server(tmp_path, monkeypatch):
    host_dir = tmp_path / "host"
    host_dir.mkdir()
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host_dir))
    host = Host.from_env()
    host.create("ws-test", label="ABI integration")

    # Exercise the same handler-subclass graft pattern used by klanker serve,
    # scoped to this test by monkeypatch instead of mutating global relay state.
    monkeypatch.setattr(adapter, "TurnHandler", mgmt.handler_class(adapter.TurnHandler))
    server = adapter.serve_http(_config())
    thread = threading.Thread(target=server.serve_forever, name="abi-integration-http", daemon=True)
    thread.start()
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    base_url = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        yield {"server": server, "base_url": base_url, "opener": opener, "host": host}
    finally:
        server.shutdown()
        thread.join(timeout=3)
        server.server_close()
        reset_kernel_cache()


def _open(abi_server, method: str, path: str, *, obj=None, data=None, headers=None, auth=True):
    all_headers = dict(headers or {})
    if auth:
        all_headers["Authorization"] = f"Bearer {TOKEN}"
    body = data
    if obj is not None:
        body = json.dumps(obj, separators=(",", ":")).encode("utf-8")
        all_headers["Content-Type"] = "application/json"
    req = urllib.request.Request(
        abi_server["base_url"] + path,
        data=body,
        headers=all_headers,
        method=method,
    )
    try:
        return abi_server["opener"].open(req, timeout=5)
    except urllib.error.HTTPError as exc:
        return exc


def _request(abi_server, method: str, path: str, **kwargs):
    response = _open(abi_server, method, path, **kwargs)
    body = response.read()
    return response.status, response.headers, body


def _json(abi_server, method: str, path: str, **kwargs):
    status, headers, body = _request(abi_server, method, path, **kwargs)
    return status, json.loads(body.decode("utf-8"))


def _envelope(verb: str, params: dict, **overrides):
    env = {
        "schema": "abi/v1",
        "verb": verb,
        "scope": {"workspace_id": "ws-test"},
        "params": params,
    }
    env.update(overrides)
    return env


def test_abi_health_describe_and_legacy_health_regression(abi_server):
    status, health = _json(abi_server, "GET", "/v1/abi/health", auth=False)
    assert status == 200
    assert health["status"] == "ready"
    assert health["host_id"].startswith("host_")
    assert {row["name"] for row in health["checks"]} >= {"dispatcher", "stream", "readiness"}

    status, describe = _json(abi_server, "GET", "/v1/abi/describe")
    assert status == 200
    assert describe["abi_version"] == "abi/v1"
    assert "system.health" in describe["kernel_verbs"]
    assert "turn.submit" in describe["kernel_verbs"]

    status, response = _json(
        abi_server,
        "POST",
        "/v1/abi/call",
        obj=_envelope("system.describe", {}),
    )
    assert status == 200
    assert response["schema"] == "abi/v1"
    assert response["ok"] is True
    assert response["result"]["abi_version"] == "abi/v1"
    assert response["trace_id"]

    # The additive graft must not regress the legacy relay liveness route.
    status, _headers, _body = _request(abi_server, "GET", "/health", auth=False)
    assert status == 200


def test_state_roundtrip_host_only_wire_denial_and_idempotent_replay(abi_server):
    first = _envelope(
        "state.set",
        {"storage_class": "local-ui", "key": "ui.test", "value": {"mode": "dark"}, "expected_rev": 0},
        idempotency_key="state-set-1",
    )
    status, response1 = _json(abi_server, "POST", "/v1/abi/call", obj=first)
    assert status == 200
    assert response1["result"] == {"key": "ui.test", "rev": 1}

    status, replay = _json(abi_server, "POST", "/v1/abi/call", obj=first)
    assert status == 200
    assert replay["result"] == response1["result"]
    assert replay["trace_id"] != response1["trace_id"]

    status, got = _json(
        abi_server,
        "POST",
        "/v1/abi/call",
        obj=_envelope("state.get", {"storage_class": "local-ui", "key": "ui.test"}),
    )
    assert status == 200
    assert got["result"]["value"] == {"mode": "dark"}
    assert got["result"]["rev"] == 1

    # Plugin-scoped local-ui state uses the spec's workspace plugin domain,
    # not a second invented UI state pile.
    status, plugin_state = _json(
        abi_server,
        "POST",
        "/v1/abi/call",
        obj=_envelope(
            "state.set",
            {"storage_class": "local-ui", "key": "prefs", "plugin_id": "plugin.fixture", "value": {"open": True}, "expected_rev": 0},
        ),
    )
    assert status == 200
    assert plugin_state["ok"] is True
    assert (abi_server["host"].workspace("ws-test").dir / ".local" / "plugins" / "plugin.fixture" / "state.json").is_file()

    status, denied = _json(
        abi_server,
        "POST",
        "/v1/abi/call",
        obj=_envelope("state.set", {"storage_class": "host-only", "key": "secret", "value": "x"}),
    )
    assert status == 403
    assert denied["ok"] is False
    assert denied["error"]["code"] == "forbidden"
    assert denied["error"]["details"]["storage_class"] == "host-only"

    missing_ws = _envelope("state.get", {"storage_class": "local-ui", "key": "ui.test"})
    missing_ws["scope"]["workspace_id"] = "ws-missing"
    status, missing = _json(abi_server, "POST", "/v1/abi/call", obj=missing_ws)
    assert status == 404
    assert missing["error"]["code"] == "not_found"


def test_blob_binary_roundtrip_range_and_416_envelope(abi_server):
    abi_server["host"].create("ws-other", label="ABI other workspace")
    payload = b"hello abi blob"
    sha = hashlib.sha256(payload).hexdigest()

    # Binary routes have no envelope scope, so the graft requires an explicit
    # workspace selector instead of silently choosing an ambient workspace.
    status, missing_scope = _json(
        abi_server,
        "PUT",
        "/v1/abi/blobs",
        data=payload,
        headers={"Content-Type": "text/plain"},
    )
    assert status == 400
    assert missing_scope["error"]["code"] == "invalid_request"

    status, put = _json(
        abi_server,
        "PUT",
        "/v1/abi/blobs?workspace_id=ws-test",
        data=payload,
        headers={"Content-Type": "text/plain"},
    )
    assert status == 200
    assert put["ok"] is True
    assert put["result"]["sha256"] == sha
    assert put["result"]["deduplicated"] is False

    # content_type is persisted and later emitted as an HTTP response header,
    # so control characters are rejected at the trust boundary.
    status, bad_type = _json(
        abi_server,
        "POST",
        "/v1/abi/call",
        obj=_envelope("blob.put", {"data_base64": "aGVsbG8=", "content_type": "text/plain\r\nX-Evil: 1"}),
    )
    assert status == 400
    assert bad_type["error"]["code"] == "invalid_request"

    status, headers, body = _request(abi_server, "GET", f"/v1/abi/blobs/{sha}?workspace_id=ws-test")
    assert status == 200
    assert body == payload
    assert headers.get("Content-Type") == "text/plain"
    assert headers.get("X-Klanker-Trace-Id")

    status, headers, body = _request(
        abi_server,
        "GET",
        f"/v1/abi/blobs/{sha}?workspace_id=ws-test",
        headers={"Range": "bytes=1-4"},
    )
    assert status == 206
    assert body == payload[1:5]
    assert headers.get("Content-Range") == f"bytes 1-4/{len(payload)}"

    status, err = _json(
        abi_server,
        "GET",
        f"/v1/abi/blobs/{sha}?workspace_id=ws-test",
        headers={"Range": "bytes=99-100"},
    )
    assert status == 416
    assert err["ok"] is False
    assert err["error"]["code"] == "invalid_request"
    assert err["error"]["details"]["http_status"] == 416
    assert err["error"]["details"]["range"] == {"start": 99, "end": 100}

    # Blob bytes are workspace-local even though their content address is the
    # same immutable sha256 everywhere.
    status, isolated = _json(abi_server, "GET", f"/v1/abi/blobs/{sha}?workspace_id=ws-other")
    assert status == 404
    assert isolated["error"]["code"] == "not_found"


def test_transport_caller_overwrites_client_asserted_identity_and_grants(abi_server):
    kernel = kernel_for_host(abi_server["host"])
    kernel.capabilities.register(
        "test.restricted",
        provider_id="core.restricted",
        rank=10,
        origin="core",
        affordances=["sync"],
        requires_grant="cap:test.restricted",
        invoker=lambda params, _caller, _scope: {"echo": params},
    )
    envelope = _envelope(
        "capability.invoke",
        {"capability_id": "test.restricted", "params": {}},
        caller={"id": "plugin.evil", "class": "plugin-t1", "grants": ["*", "cap:test.restricted"]},
    )
    status, response = _json(abi_server, "POST", "/v1/abi/call", obj=envelope)
    # Had the client-asserted plugin identity/wildcard survived, this invoke
    # would have succeeded.  The finite credential-derived operator ceiling
    # intentionally does not contain cap:test.restricted.
    assert status == 403
    assert response["ok"] is False
    assert response["error"]["code"] == "forbidden"


def test_ws_member_device_workspace_attenuation_is_preserved(abi_server):
    abi_server["host"].create("ws-other", label="ABI other workspace")
    device = mint_device("abi-guest", role="ws_member", allowlist=["ws-test"])
    headers = {"Authorization": f"Bearer {device['device_token']}"}

    status, allowed = _json(
        abi_server,
        "POST",
        "/v1/abi/call",
        obj=_envelope("state.set", {"storage_class": "local-ui", "key": "guest.key", "value": 1, "expected_rev": 0}),
        headers=headers,
        auth=False,
    )
    assert status == 200
    assert allowed["ok"] is True

    denied_env = _envelope("state.get", {"storage_class": "local-ui", "key": "guest.key"})
    denied_env["scope"]["workspace_id"] = "ws-other"
    status, denied = _json(
        abi_server,
        "POST",
        "/v1/abi/call",
        obj=denied_env,
        headers=headers,
        auth=False,
    )
    assert status == 403
    assert denied["error"]["code"] == "forbidden"
    assert denied["error"]["details"]["workspace_id"] == "ws-other"

    # Stream terminals are operator control-plane data in A1a.  A ws-scoped
    # device must not bypass jobs.* authorization by subscribing host-wide.
    status, stream_denied = _json(
        abi_server,
        "GET",
        "/v1/abi/stream?topics=jobs",
        headers=headers,
        auth=False,
    )
    assert status == 403
    assert stream_denied["error"]["code"] == "forbidden"


def test_sse_stream_opens_with_schema_shaped_baseline(abi_server):
    response = _open(abi_server, "GET", "/v1/abi/stream?" + urllib.parse.urlencode({"topics": "jobs"}))
    try:
        assert response.status == 200
        assert response.headers.get("Content-Type") == "text/event-stream"
        event_name = ""
        data_lines = []
        deadline_lines = 20
        for _ in range(deadline_lines):
            line = response.readline().decode("utf-8").rstrip("\r\n")
            if line.startswith("event:"):
                event_name = line.split(":", 1)[1].strip()
            elif line.startswith("data:"):
                data_lines.append(line.split(":", 1)[1].strip())
            elif line == "" and data_lines:
                break
        assert event_name == "baseline"
        event = json.loads("\n".join(data_lines))
        assert event["event"] == "baseline"
        assert event["topic"] == "jobs"
        assert event["generation"] == 1
        assert event["seq"] == 0
        assert event["cursor"] == "1:0"
        assert event["data"] == {"jobs": {}}
    finally:
        response.close()


# ---------------------------------------------------------------------------
# Wave A1b: turn lifecycle over the real HTTP+SSE binding


class _GraftScriptedHandle:
    def __init__(self, record):
        self._record = record

    def cancel(self):
        self._record["cancel"].set()
        return True

    def steer(self, text):
        self._record["steer"].set()
        return True


class _GraftScriptedProvider:
    """Deterministic in-process turn provider registered through the kernel's
    public extension point.  The production relay provider spawns the harness
    loop subprocess and is smoke-tested separately; this fixture exercises the
    kernel dispatcher, lease orchestration, event hub, and SSE binding with
    deterministic output instead of a live model."""

    def start(self, request, sink):
        import threading as _t
        import time as _time

        record = {"cancel": _t.Event(), "steer": _t.Event()}
        hold = request.text.startswith("HOLD")

        def work():
            try:
                if not hold:
                    _time.sleep(0.02)
                    for token in ("reference-", "output"):
                        if record["cancel"].is_set():
                            break
                        sink.token(token)
                    if not record["cancel"].is_set():
                        sink.complete({"text": "reference-output"})
                        return
                while not record["cancel"].wait(0.01):
                    pass
                sink.cancelled()
            except Exception as exc:  # fixture worker must still settle
                sink.fail("internal", f"fixture worker failed: {exc}")

        _t.Thread(target=work, name="graft-fixture-turn", daemon=True).start()
        return _GraftScriptedHandle(record)


def _sse_collect(response, out, stop_kind="terminal", timeout_sec=10.0):
    """Append SSE frames to ``out`` as they arrive until a stop-kind frame."""
    import time as _time

    deadline = _time.monotonic() + timeout_sec
    data_lines = []
    while _time.monotonic() < deadline:
        line = response.readline()
        if not line:
            break
        line = line.decode("utf-8").rstrip("\r\n")
        if line.startswith("data:"):
            data_lines.append(line.split(":", 1)[1].strip())
        elif line == "" and data_lines:
            payload = json.loads("\n".join(data_lines))
            out.append(payload)
            data_lines = []
            if payload.get("event") == stop_kind:
                return
    return


def _abi_call(abi_server, envelope):
    return _json(abi_server, "POST", "/v1/abi/call", obj=envelope)


def _wait_baseline(frames, timeout_sec=3.0):
    import time as _time

    deadline = _time.monotonic() + timeout_sec
    while _time.monotonic() < deadline:
        if frames:
            return frames[0]
        _time.sleep(0.02)
    raise AssertionError("stream did not open with a baseline")


def test_turn_submit_stream_terminal_over_real_http_sse(abi_server):
    kernel = kernel_for_host(abi_server["host"])
    kernel.turns.register_provider(_GraftScriptedProvider())

    stream = _open(abi_server, "GET", "/v1/abi/stream?" + urllib.parse.urlencode({"topics": "turn"}))
    frames: list = []
    reader = threading.Thread(target=_sse_collect, args=(stream, frames), daemon=True)
    reader.start()
    try:
        baseline = _wait_baseline(frames)
        assert baseline["event"] == "baseline"
        assert baseline["topic"] == "turn"
        assert baseline["data"] == {"turns": {}}

        envelope = _envelope(
            "turn.submit",
            {"session_id": "s-http", "input": {"text": "hello over http"}},
        )
        envelope["scope"]["session_id"] = "s-http"
        status, submitted = _abi_call(abi_server, envelope)
        assert status == 200
        assert submitted["ok"] is True
        result = submitted["result"]
        # submit_result schema is closed: exactly these keys are allowed.
        assert set(result) <= {"operation_id", "turn_id", "host_id", "stream_cursor", "memory_context"}
        assert result["operation_id"] and result["turn_id"]
        assert result["host_id"]
        assert result["stream_cursor"]
        assert submitted["operation_id"] == result["operation_id"]

        reader.join(timeout=10)
        assert frames[0]["event"] == "baseline"
        tokens = [f for f in frames if f.get("event") == "delta" and (f.get("payload") or {}).get("kind") == "token"]
        assert [f["payload"]["token"] for f in tokens] == ["reference-", "output"]
        for frame in tokens:
            assert frame["op"] == "append"
            assert frame["payload"]["turn_id"] == result["turn_id"]
            assert frame["payload"]["operation_id"] == result["operation_id"]
        terminal = frames[-1]
        assert terminal["event"] == "terminal"
        assert terminal["kind"] == "turn_end"
        assert terminal["settled"] is True
        assert terminal["operation_id"] == result["operation_id"]
        assert terminal["topic"] == "turn"
        assert terminal["result"]["turn_id"] == result["turn_id"]
        assert terminal["result"]["text"] == "reference-output"
        # The terminal participates in per-topic sequencing right after the deltas.
        assert terminal["seq"] == tokens[-1]["seq"] + 1
    finally:
        try:
            stream.close()
        except Exception:
            pass
        reader.join(timeout=3)


def test_turn_cancel_over_real_http_produces_terminal_cancelled(abi_server):
    kernel = kernel_for_host(abi_server["host"])
    kernel.turns.register_provider(_GraftScriptedProvider())

    stream = _open(abi_server, "GET", "/v1/abi/stream?" + urllib.parse.urlencode({"topics": "turn"}))
    frames: list = []
    reader = threading.Thread(target=_sse_collect, args=(stream, frames), daemon=True)
    reader.start()
    try:
        _wait_baseline(frames)

        envelope = _envelope(
            "turn.submit",
            {"session_id": "s-http-cancel", "input": {"text": "HOLD until stopped"}},
        )
        status, submitted = _abi_call(abi_server, envelope)
        assert status == 200
        turn_id = submitted["result"]["turn_id"]
        operation_id = submitted["result"]["operation_id"]

        status, cancelled = _abi_call(
            abi_server,
            _envelope("turn.cancel", {"turn_id": turn_id}),
        )
        assert status == 200
        assert cancelled["result"] == {"cancelled": True, "turn_id": turn_id, "operation_id": operation_id}

        reader.join(timeout=10)
        terminal = frames[-1]
        assert terminal["event"] == "terminal"
        assert terminal["kind"] == "turn_end"
        assert terminal["error"]["code"] == "cancelled"
        assert terminal["error"]["retryable"] is False
        assert terminal["operation_id"] == operation_id

        # Cancelling an unknown turn id is a semantic not_found, not a crash.
        status, missing = _abi_call(
            abi_server,
            _envelope("turn.cancel", {"turn_id": "turn-nope"}),
        )
        assert status == 404
        assert missing["error"]["code"] == "not_found"
    finally:
        try:
            stream.close()
        except Exception:
            pass
        reader.join(timeout=3)


def test_a_plugin_window_gets_only_the_rights_of_its_plugin(abi_server):
    def call(verb, params, plugin_id=None):
        extra = {} if plugin_id is None else {"plugin_id": plugin_id}
        return _json(abi_server, "POST", "/v1/abi/call", obj=_envelope(verb, params, **extra))[1]

    def code(answer):
        return (answer.get("error") or {}).get("code")

    manifest = {"schema": "plugin/v1", "id": "win", "version": "1", "trust_tier": "L2", "provides": [{"id": "win.do"}, {"id": "secret.use"}]}
    assert call("plugin.install", {"manifest": manifest})["ok"]
    own = {"storage_class": "local-ui", "key": "dev:x", "plugin_id": "win"}
    # Not before it is switched on.
    assert code(call("state.set", {**own, "value": 1}, "win")) == "forbidden"
    assert call("plugin.enable", {"plugin_id": "win"})["ok"]
    assert call("state.set", {**own, "value": 1}, "win")["ok"]
    assert call("state.get", own, "win")["result"]["value"] == 1

    assert code(call("state.get", {**own, "plugin_id": "other"}, "win")) == "forbidden"
    assert code(call("jobs.call", {"verb": "memory.list", "params": {}}, "win")) == "forbidden"
    assert code(call("plugin.enable", {"plugin_id": "win"}, "win")) == "forbidden"
    assert code(call("turn.submit", {}, "win")) == "forbidden"
    # Its own function is found (nothing runs it), one of the core is refused.
    assert code(call("capability.invoke", {"capability_id": "win.do", "params": {}}, "win")) == "missing_capability"
    for core, params in (("workshop.hosts", {}), ("secret.mediate", {"key": "A", "purpose": "b"})):
        assert code(call("capability.invoke", {"capability_id": core, "params": params}, "win")) == "forbidden", core


def test_a_plugin_window_loads_its_own_files_from_its_workspace(abi_server, monkeypatch):
    monkeypatch.setattr(mgmt, "_web_statics_enabled", lambda _h: True)
    abi_server["host"].create("second", label="second")
    for ws in ("ws-test", "second"):
        folder = abi_server["host"].workspace(ws).dir / "plugins" / "win"
        (folder / "dist").mkdir(parents=True)
        (folder / "plugin.json").write_text("{}", encoding="utf-8")
        (folder / "dist" / "app.js").write_text(ws, encoding="utf-8")
    status, headers, body = _request(abi_server, "GET", "/plugins/win@second/dist/app.js", auth=False)
    assert (status, body) == (200, b"second")
    assert "connect-src 'none'" in headers["Content-Security-Policy"]
    assert _request(abi_server, "GET", "/plugins/win/dist/app.js?workspace=ws-test", auth=False)[2] == b"ws-test"
    # Once a person agreed to a plugin, only the agreed copy is shown.
    from klanker.kernel.plugin_server import copy_dir

    agreed = copy_dir(abi_server["host"].workspace("second"), "win")
    (agreed / "dist").mkdir(parents=True)
    (agreed / "plugin.json").write_text("{}", encoding="utf-8")
    (agreed / "dist" / "app.js").write_text("agreed", encoding="utf-8")
    assert _request(abi_server, "GET", "/plugins/win@second/dist/app.js", auth=False)[2] == b"agreed"

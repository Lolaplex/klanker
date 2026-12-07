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
    assert (abi_server["host"].workspace("ws-test").dir / "plugins" / "plugin.fixture" / "state.json").is_file()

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

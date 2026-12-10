"""Wave A3a graft tests: /v1/abi/host-rpc/* over the real relay HTTP stack.

A fake desktop client drives the real SSE downstream + POST upstream against
the klanker mgmt graft (the same handler-subclass path as ``klanker serve``).
Device identity is credential-derived: paired-device tokens mint the
``device_id`` the kernel sees.
"""
from __future__ import annotations

import json
import queue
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

    monkeypatch.setattr(adapter, "TurnHandler", mgmt.handler_class(adapter.TurnHandler))
    server = adapter.serve_http(_config())
    thread = threading.Thread(target=server.serve_forever, name="abi-hostrpc-http", daemon=True)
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


def _open(abi_server, method, path, *, obj=None, headers=None, auth=TOKEN):
    all_headers = dict(headers or {})
    if auth:
        all_headers["Authorization"] = f"Bearer {auth}"
    body = json.dumps(obj, separators=(",", ":")).encode("utf-8") if obj is not None else None
    if obj is not None:
        all_headers["Content-Type"] = "application/json"
    req = urllib.request.Request(abi_server["base_url"] + path, data=body, headers=all_headers, method=method)
    try:
        return abi_server["opener"].open(req, timeout=8)
    except urllib.error.HTTPError as exc:
        return exc


def _json(abi_server, method, path, **kwargs):
    response = _open(abi_server, method, path, **kwargs)
    return response.status, json.loads(response.read().decode("utf-8"))


def _envelope(verb, params, **overrides):
    env = {"schema": "abi/v1", "verb": verb, "scope": {"workspace_id": "ws-test"}, "params": params}
    env.update(overrides)
    return env


class FakeDesktop:
    """Minimal reverse-RPC client: one SSE reader + POST upstream frames."""

    def __init__(self, abi_server, device):
        self.abi_server = abi_server
        self.device = device
        self.headers = {"Authorization": f"Bearer {device['device_token']}"}
        self.frames: queue.Queue = queue.Queue()
        self.stream = _open(
            abi_server, "GET", "/v1/abi/host-rpc/stream", headers=self.headers, auth=None
        )
        assert self.stream.status == 200, self.stream.read()[:300]
        self.closed = threading.Event()
        self.thread = threading.Thread(target=self._reader, name=f"fake-desktop-{device['device_id']}", daemon=True)
        self.thread.start()

    def _reader(self):
        event_name = ""
        data_lines = []
        try:
            while True:
                raw = self.stream.readline()
                if not raw:
                    break
                line = raw.decode("utf-8").rstrip("\r\n")
                if line == "":
                    if data_lines:
                        self.frames.put((event_name, json.loads("\n".join(data_lines))))
                    event_name = ""
                    data_lines = []
                    continue
                if line.startswith(":"):
                    continue
                if line.startswith("event:"):
                    event_name = line[len("event:"):].strip()
                elif line.startswith("data:"):
                    data_lines.append(line[len("data:"):].lstrip())
        except Exception:
            pass
        finally:
            self.closed.set()

    def next_frame(self, timeout=8.0):
        return self.frames.get(timeout=timeout)

    def post_frame(self, frame):
        return _json(
            self.abi_server, "POST", "/v1/abi/host-rpc/respond", obj=frame, headers=self.headers, auth=None
        )

    def register(self, capabilities):
        return self.post_frame(
            {"frame": "rpc-register", "device_id": self.device["device_id"], "capabilities": capabilities}
        )

    def close(self):
        try:
            self.stream.close()
        except Exception:
            pass


def _invoke(abi_server, capability_id, params, **extra):
    envelope = _envelope("capability.invoke", {"capability_id": capability_id, "params": params, **extra})
    return _json(abi_server, "POST", "/v1/abi/call", obj=envelope)


def test_host_rpc_register_invoke_res_roundtrip_over_real_wire(abi_server):
    device = mint_device("dev-desk-a", role="client")
    desktop = FakeDesktop(abi_server, device)
    try:
        status, registered = desktop.register([{"capability_id": "host.echo", "affordances": ["sync"]}])
        assert status == 200
        assert registered["ok"] is True
        assert registered["result"]["registered"] is True
        assert registered["result"]["capabilities"] == ["host.echo"]

        # capability.list over the admin wire reflects the device provider.
        status, listing = _json(
            abi_server, "POST", "/v1/abi/call", obj=_envelope("capability.list", {})
        )
        host_caps = [c for c in listing["result"]["capabilities"] if c["id"] == "host.echo"]
        assert len(host_caps) == 1
        provider = host_caps[0]["providers"][0]
        assert provider["origin"] == "host"
        assert provider["device_id"] == "dev-desk-a"

        outcome: dict = {}

        def call():
            outcome["response"] = _invoke(abi_server, "host.echo", {"selection": "clip"}, timeout_ms=8000)

        thread = threading.Thread(target=call, daemon=True)
        thread.start()
        event_name, req = desktop.next_frame()
        assert event_name == "rpc-req"
        assert req["frame"] == "rpc-req"
        assert req["device_id"] == "dev-desk-a"
        assert req["capability_id"] == "host.echo"
        assert req["params"] == {"selection": "clip"}
        assert req["timeout_ms"] == 8000
        status, ack = desktop.post_frame(
            {"frame": "rpc-res", "device_id": "dev-desk-a", "req_id": req["req_id"], "ok": True, "result": {"text": "clip"}}
        )
        assert status == 200
        assert ack["result"]["settled"] is True
        thread.join(timeout=8)
        status, response = outcome["response"]
        assert status == 200
        assert response["ok"] is True
        assert response["result"]["provider_id"] == "host.dev-desk-a"
        assert response["result"]["output"] == {"text": "clip"}
    finally:
        desktop.close()


def test_host_rpc_requires_paired_device_credential(abi_server):
    # Admin master secret carries no device identity: fail closed.
    status, denied = _json(abi_server, "GET", "/v1/abi/host-rpc/stream")
    assert status == 403
    assert denied["error"]["code"] == "forbidden"

    status, unauth = _json(abi_server, "GET", "/v1/abi/host-rpc/stream", auth=None)
    assert status == 401
    assert unauth["error"]["code"] == "unauthorized"

    # A client-asserted device_id field can never smuggle identity past the
    # credential check — the frame's device_id must equal the credential's.
    device = mint_device("dev-desk-b", role="client")
    desktop = FakeDesktop(abi_server, device)
    try:
        status, denied = desktop.post_frame(
            {"frame": "rpc-register", "device_id": "dev-other", "capabilities": [{"capability_id": "host.echo"}]}
        )
        assert status == 403
        assert denied["error"]["code"] == "forbidden"
    finally:
        desktop.close()


def test_host_rpc_disconnect_goes_missing_and_reconnect_restores(abi_server):
    # Tighten the daemon's downstream heartbeat cadence so the closed socket
    # surfaces on the next rpc-heartbeat write instead of the 15s default.
    kernel = kernel_for_host(abi_server["host"])
    kernel.host_rpc.heartbeat_interval_ms = 100
    device = mint_device("dev-desk-c", role="client")
    desktop = FakeDesktop(abi_server, device)
    status, _registered = desktop.register([{"capability_id": "host.echo"}])
    assert status == 200
    status, resolve = _json(
        abi_server, "POST", "/v1/abi/call", obj=_envelope("capability.resolve", {"capability_id": "host.echo"})
    )
    assert resolve["result"]["status"] == "ok"

    desktop.close()
    deadline = threading.Event()
    for _ in range(200):
        if not kernel.host_rpc.devices()[0]["connected"]:
            break
        deadline.wait(0.05)
    assert kernel.host_rpc.devices()[0]["connected"] is False
    status, resolve = _json(
        abi_server, "POST", "/v1/abi/call", obj=_envelope("capability.resolve", {"capability_id": "host.echo"})
    )
    assert resolve["result"]["status"] == "missing"

    # Reconnect: fresh stream + re-register restores the provider rows.
    desktop2 = FakeDesktop(abi_server, device)
    try:
        status, registered = desktop2.register([{"capability_id": "host.echo"}])
        assert status == 200
        status, resolve = _json(
            abi_server, "POST", "/v1/abi/call", obj=_envelope("capability.resolve", {"capability_id": "host.echo"})
        )
        assert resolve["result"]["status"] == "ok"
    finally:
        desktop2.close()


def test_host_rpc_untargeted_ambiguous_and_explicit_targeting(abi_server):
    device_a = mint_device("dev-multi-a", role="client")
    device_b = mint_device("dev-multi-b", role="client")
    desk_a = FakeDesktop(abi_server, device_a)
    try:
        assert desk_a.register([{"capability_id": "host.overlay.show"}])[0] == 200

        # Sole active desktop resolves unambiguously and the rpc-req lands on
        # its downstream; answer it so the unary invoke can settle.
        sole: dict = {}

        def call_sole():
            sole["response"] = _invoke(abi_server, "host.overlay.show", {"text": "hi"})

        thread = threading.Thread(target=call_sole, daemon=True)
        thread.start()
        _name, req = desk_a.next_frame()
        desk_a.post_frame(
            {"frame": "rpc-res", "device_id": "dev-multi-a", "req_id": req["req_id"], "ok": True, "result": {"shown": 1}}
        )
        thread.join(timeout=8)
        status, response = sole["response"]
        assert status == 200
        assert response["result"]["provider_id"] == "host.dev-multi-a"

        desk_b = FakeDesktop(abi_server, device_b)
        try:
            assert desk_b.register([{"capability_id": "host.overlay.show"}])[0] == 200
            status, ambiguous = _invoke(abi_server, "host.overlay.show", {"text": "hi"})
            assert status == 409
            assert ambiguous["error"]["code"] == "ambiguous_capability"
            assert {c["device_id"] for c in ambiguous["error"]["details"]["candidates"]} == {
                "dev-multi-a",
                "dev-multi-b",
            }

            # Explicit targeting reaches exactly one device's downstream.
            outcome: dict = {}

            def call():
                outcome["response"] = _invoke(
                    abi_server, "host.overlay.show", {"text": "hi"}, device_id="dev-multi-b"
                )

            thread = threading.Thread(target=call, daemon=True)
            thread.start()
            event_name, req = desk_b.next_frame()
            assert req["device_id"] == "dev-multi-b"
            desk_b.post_frame(
                {"frame": "rpc-res", "device_id": "dev-multi-b", "req_id": req["req_id"], "ok": True, "result": {"shown": True}}
            )
            thread.join(timeout=8)
            status, response = outcome["response"]
            assert status == 200
            assert response["result"]["output"] == {"shown": True}
        finally:
            desk_b.close()
    finally:
        desk_a.close()

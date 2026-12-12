"""Wave A3 host-rpc E2E over a real ``klanker serve`` subprocess.

Proves the abi/v1 §9 reverse-RPC plane end-to-end on the production wire:

- Device enrollment rides the canonical agents-relay pair flow:
  ``POST /v1/pair/create`` (admin, ``mode=remote``) mints a single-use pair
  credential; unauthenticated ``POST /v1/pair/redeem`` trades it for a
  revocable device token.  NOTE: these live at ``/v1/pair/*`` on the real
  wire — there are no ``/v1/abi/pair/*`` routes; the ABI graft only owns
  ``/v1/abi/host-rpc/*`` (the Tauri client in
  ``apps/desktop/src-tauri/src/host_rpc.rs`` drives the same flow).
- The device opens ``GET /v1/abi/host-rpc/stream`` (SSE) with the device
  token, registers ``host.*`` providers via ``POST
  /v1/abi/host-rpc/respond``, and an admin ``capability.invoke`` on
  ``POST /v1/abi/call`` is delivered downstream as ``rpc-req`` and settles
  on the upstream ``rpc-res``.
- Disconnect semantics (kernel ruling 3/4, §9.4): a second attach
  supersedes the first session synchronously — the old stream is closed
  server-side and the declared provider set goes ``missing`` until the
  device reconnects AND re-registers.  An invoke after the streams are
  gone therefore settles ``missing_capability`` deterministically instead
  of waiting on the 15 s downstream-heartbeat write to trip the dead
  socket (``HostRpcRegistry.heartbeat_interval_ms`` is not env-tunable in
  the serve process, so supersede is the honest deterministic trigger).

Determinism: no fixed sleeps — SSE frames are awaited on a queue, stream
teardown on a ``threading.Event``; the only timeouts are hard deadlines.
"""
from __future__ import annotations

import json
import queue
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from types import SimpleNamespace

import pytest

ADMIN_TOKEN = "e2e-hostrpc-admin-token"
WS_ID = "e2ehostrpc"
CAP_ID = "host.test.echo"
# spawned serve/CLI subprocesses must import THIS checkout, not the
# editable-install path (worktrees shadow the install site)
_SRC = str(__import__("pathlib").Path(__file__).resolve().parents[1] / "src")


def _test_env(extra: dict) -> dict:
    import os

    env = dict(os.environ)
    env["PYTHONPATH"] = _SRC + os.pathsep + env.get("PYTHONPATH", "")
    env.update(extra)
    return env


def _free_port() -> int:
    sock = socket.socket()
    try:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])
    finally:
        sock.close()


def _wait_http(url: str, timeout: float = 30.0) -> bool:
    end = time.time() + timeout
    while time.time() < end:
        try:
            urllib.request.urlopen(url, timeout=2).read()
            return True
        except Exception:  # noqa: BLE001
            time.sleep(0.4)
    return False


def _serve(host_dir, port: int, token: str):
    env = _test_env({
        "AGENTS_HOST_DIR": str(host_dir),
        "RELAY_HOST": "127.0.0.1",
        "RELAY_PORT": str(port),
        "RELAY_WEB_TOKEN": token,
        "KLANKER_SYNC_TICK_SEC": "4",
    })
    import os
    import tempfile

    log = open(
        os.path.join(
            os.environ.get("KLANKER_E2E_LOG_DIR") or tempfile.gettempdir(),
            f"e2e-hostrpc-serve-{port}.log"),
        "w")
    try:
        return subprocess.Popen(
            [sys.executable, "-m", "klanker", "serve", "--no-telegram"],
            env=env, stdout=log, stderr=subprocess.STDOUT,
            text=True)
    finally:
        log.close()


def _klanker(args: list[str], host_dir, timeout: float = 30.0):
    env = _test_env({"AGENTS_HOST_DIR": str(host_dir)})
    return subprocess.run(
        [sys.executable, "-m", "klanker", *args], env=env,
        capture_output=True, text=True, timeout=timeout)


def _request(opener, method: str, url: str, obj=None, token: str = "",
             timeout: float = 15.0):
    """Unary HTTP call -> (status, parsed_json)."""
    headers = {}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = None
    if obj is not None:
        data = json.dumps(obj).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(
        url, data=data, headers=headers, method=method)
    try:
        resp = opener.open(req, timeout=timeout)
        return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raw = exc.read()
        try:
            return exc.code, json.loads(raw.decode("utf-8"))
        except Exception:  # noqa: BLE001
            return exc.code, {"raw": raw[:400].decode("utf-8", "replace")}


def _abi_call(base: str, opener, verb: str, params: dict, token: str = ADMIN_TOKEN,
              timeout: float = 30.0):
    envelope = {
        "schema": "abi/v1",
        "verb": verb,
        "scope": {"workspace_id": WS_ID},
        "params": params,
    }
    return _request(opener, "POST", f"{base}/v1/abi/call", envelope,
                    token=token, timeout=timeout)


def _enroll(base: str, opener, label: str = "e2e-desktop") -> dict:
    """Drive the canonical pair->redeem enrollment; returns device creds."""
    status, created = _request(
        opener, "POST", f"{base}/v1/pair/create",
        {"mode": "remote", "ttl_sec": 120}, token=ADMIN_TOKEN)
    assert status == 200 and created.get("ok") is True, created
    pair_token = created.get("token")
    assert pair_token, f"pair/create returned no token: {created}"
    status, redeemed = _request(
        opener, "POST", f"{base}/v1/pair/redeem",
        {"token": pair_token, "label": label})
    assert status == 200 and redeemed.get("ok") is True, redeemed
    assert redeemed.get("mode") == "remote", redeemed
    assert redeemed.get("device_id") and redeemed.get("token"), redeemed
    return {"device_id": redeemed["device_id"], "token": redeemed["token"]}


class Desktop:
    """Fake desktop device: SSE reader thread + upstream frame POSTs."""

    def __init__(self, base: str, opener, device: dict):
        self.base = base
        self.opener = opener
        self.device = device
        self.device_id = device["device_id"]
        self.frames: queue.Queue = queue.Queue()
        req = urllib.request.Request(
            f"{base}/v1/abi/host-rpc/stream",
            headers={"Authorization": f"Bearer {device['token']}"})
        self.stream = opener.open(req, timeout=45)
        assert self.stream.status == 200, self.stream.read()[:300]
        self.closed = threading.Event()
        self.thread = threading.Thread(
            target=self._reader,
            name=f"e2e-desktop-{self.device_id}", daemon=True)
        self.thread.start()

    def _reader(self) -> None:
        event_name = ""
        data_lines: list[str] = []
        try:
            while True:
                raw = self.stream.readline()
                if not raw:
                    break
                line = raw.decode("utf-8", "replace").rstrip("\r\n")
                if line == "":
                    if data_lines:
                        self.frames.put(
                            (event_name, json.loads("\n".join(data_lines))))
                    event_name = ""
                    data_lines = []
                    continue
                if line.startswith(":"):
                    continue
                if line.startswith("event:"):
                    event_name = line[len("event:"):].strip()
                elif line.startswith("data:"):
                    data_lines.append(line[len("data:"):].lstrip())
        except Exception:  # noqa: BLE001
            pass
        finally:
            self.closed.set()

    def wait_frame(self, kind: str, timeout: float = 15.0) -> dict:
        """Await a downstream frame of ``kind``; skips other frame types."""
        deadline = time.time() + timeout
        while True:
            remaining = deadline - time.time()
            if remaining <= 0:
                raise AssertionError(
                    f"timed out after {timeout}s waiting for {kind} frame")
            try:
                event_name, frame = self.frames.get(timeout=remaining)
            except queue.Empty as exc:
                raise AssertionError(
                    f"timed out after {timeout}s waiting for {kind} frame"
                ) from exc
            if frame.get("frame") == kind or event_name == kind:
                return frame

    def post_frame(self, frame: dict):
        return _request(
            self.opener, "POST", f"{self.base}/v1/abi/host-rpc/respond",
            frame, token=self.device["token"])

    def register(self, capabilities: list[dict]):
        return self.post_frame({
            "frame": "rpc-register",
            "device_id": self.device_id,
            "capabilities": capabilities,
        })

    def close(self) -> None:
        try:
            self.stream.close()
        except Exception:  # noqa: BLE001
            pass


@pytest.fixture
def serve(tmp_path):
    pytest.importorskip("agents_relay.http_adapter")
    pytest.importorskip("agents_workspace")
    host_dir = tmp_path / "host"
    host_dir.mkdir(parents=True)
    # capability.invoke scope.workspace_id must name a real workspace.
    # Setup goes through the low-level Host API — explicit ids stay valid
    # there (the operator CLI always mints now; board #263).
    from agents_workspace import Host

    Host.open(host_dir).create(WS_ID, label="E2E host-rpc")
    port = _free_port()
    base = f"http://127.0.0.1:{port}"
    proc = _serve(host_dir, port, ADMIN_TOKEN)
    try:
        assert _wait_http(f"{base}/v1/auth/status"), \
            "klanker serve did not boot"
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        yield SimpleNamespace(base=base, opener=opener, host_dir=host_dir)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except Exception:  # noqa: BLE001
            proc.kill()


def test_host_rpc_enroll_stream_register_invoke_respond_settles(serve):
    """Full round-trip: enroll -> stream -> register -> invoke -> rpc-res -> settle."""
    # Admin/cookie credentials carry no device identity — the stream
    # refuses them (credential-derived identity ruling, §9).
    status, denied = _request(
        serve.opener, "GET", f"{serve.base}/v1/abi/host-rpc/stream",
        token=ADMIN_TOKEN)
    assert status == 403
    assert denied["error"]["code"] == "forbidden"

    device = _enroll(serve.base, serve.opener)
    desktop = Desktop(serve.base, serve.opener, device)
    try:
        status, ack = desktop.register(
            [{"capability_id": CAP_ID, "affordances": ["sync"]}])
        assert status == 200, ack
        assert ack["result"]["registered"] is True
        assert ack["result"]["device_id"] == device["device_id"]
        assert ack["result"]["capabilities"] == [CAP_ID]

        # The admin surface resolves the freshly-registered device provider.
        status, resolved = _abi_call(
            serve.base, serve.opener, "capability.resolve",
            {"capability_id": CAP_ID})
        assert status == 200, resolved
        assert resolved["result"]["status"] == "ok"
        assert resolved["result"]["provider"]["device_id"] == device["device_id"]
        assert resolved["result"]["provider"]["origin"] == "host"

        outcome: dict = {}

        def call():
            outcome["r"] = _abi_call(
                serve.base, serve.opener, "capability.invoke",
                {
                    "capability_id": CAP_ID,
                    "params": {"echo": "hello-e2e"},
                    "device_id": device["device_id"],
                    "timeout_ms": 15000,
                })

        invoke_thread = threading.Thread(
            target=call, name="e2e-invoke", daemon=True)
        invoke_thread.start()

        req = desktop.wait_frame("rpc-req", timeout=15)
        assert req["device_id"] == device["device_id"]
        assert req["capability_id"] == CAP_ID
        assert req["params"] == {"echo": "hello-e2e"}
        assert req["timeout_ms"] == 15000
        assert isinstance(req["req_id"], str) and req["req_id"]

        status, ack = desktop.post_frame({
            "frame": "rpc-res",
            "device_id": device["device_id"],
            "req_id": req["req_id"],
            "ok": True,
            "result": {"echo": "hello-e2e", "answered_by": device["device_id"]},
        })
        assert status == 200, ack
        assert ack["result"]["settled"] is True

        invoke_thread.join(timeout=15)
        assert not invoke_thread.is_alive(), "invoke never settled"
        status, body = outcome["r"]
        assert status == 200, body
        assert body["ok"] is True
        assert body["result"]["provider_id"] == f"host.{device['device_id']}"
        assert body["result"]["output"] == {
            "echo": "hello-e2e", "answered_by": device["device_id"]}
    finally:
        desktop.close()


def test_host_rpc_disconnect_goes_missing_until_reregister(serve):
    """Supersede + disconnect: providers go missing; invoke -> missing_capability."""
    device = _enroll(serve.base, serve.opener, label="e2e-desktop-2")
    cap = "host.test.ghost"
    first = Desktop(serve.base, serve.opener, device)
    try:
        status, _ack = first.register([{"capability_id": cap}])
        assert status == 200
        status, resolved = _abi_call(
            serve.base, serve.opener, "capability.resolve",
            {"capability_id": cap})
        assert status == 200 and resolved["result"]["status"] == "ok", resolved

        # Second attach supersedes session 1 synchronously: the daemon closes
        # the old stream and marks the declared provider set missing until
        # the device re-registers (kernel host_rpc.py ruling 3/4).
        second = Desktop(serve.base, serve.opener, device)
        try:
            assert first.closed.wait(timeout=15), \
                "superseded stream was not closed server-side"
            # Drop the last live stream client-side; providers stay missing
            # regardless of when the dead socket is reaped.
            second.close()

            status, resolved = _abi_call(
                serve.base, serve.opener, "capability.resolve",
                {"capability_id": cap})
            assert status == 200, resolved
            assert resolved["result"]["status"] == "missing", resolved

            status, body = _abi_call(
                serve.base, serve.opener, "capability.invoke",
                {
                    "capability_id": cap,
                    "params": {"probe": 1},
                    "device_id": device["device_id"],
                    "timeout_ms": 5000,
                })
            assert status == 503, body
            assert body["error"]["code"] == "missing_capability"

            # Restoration requires reconnect AND rpc-register — never
            # heartbeats or stream-open alone (ruling 4).
            third = Desktop(serve.base, serve.opener, device)
            try:
                status, resolved = _abi_call(
                    serve.base, serve.opener, "capability.resolve",
                    {"capability_id": cap})
                assert status == 200
                assert resolved["result"]["status"] == "missing", resolved

                status, ack = third.register([{"capability_id": cap}])
                assert status == 200 and ack["result"]["registered"] is True, ack
                status, resolved = _abi_call(
                    serve.base, serve.opener, "capability.resolve",
                    {"capability_id": cap})
                assert status == 200
                assert resolved["result"]["status"] == "ok", resolved
            finally:
                third.close()
        finally:
            second.close()
    finally:
        first.close()

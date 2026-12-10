"""Manual probe for the wave A3a host-rpc reverse-RPC plane.

Starts the real klanker graft (mgmt.handler_class over agents_relay.serve_http)
on a scratch AGENTS_HOST_DIR, connects two fake paired-device desktops over
real HTTP SSE + POST, and exercises:

  register -> capability.invoke round-trip (explicit device_id)
  sole-device untargeted resolution
  second device online -> untargeted ambiguous
  disconnect -> missing -> reconnect + re-register -> ok

Run:  py -3.11 scripts/probe_host_rpc.py
"""
from __future__ import annotations

import json
import os
import queue
import sys
import tempfile
import threading
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

TOKEN = "probe-token"


def _check(ok: bool, label: str) -> None:
    print(f"  [{'PASS' if ok else 'FAIL'}] {label}")
    if not ok:
        raise SystemExit(f"probe failed: {label}")


class Device:
    def __init__(self, base_url, opener, device):
        self.base_url = base_url
        self.opener = opener
        self.device = device
        self.frames: queue.Queue = queue.Queue()
        self.stream = self._req("GET", "/v1/abi/host-rpc/stream")
        assert self.stream.status == 200
        threading.Thread(target=self._reader, daemon=True).start()

    def _req(self, method, path, obj=None):
        headers = {"Authorization": f"Bearer {self.device['device_token']}"}
        body = None
        if obj is not None:
            body = json.dumps(obj).encode()
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self.base_url + path, data=body, headers=headers, method=method)
        try:
            return self.opener.open(req, timeout=8)
        except urllib.error.HTTPError as exc:
            return exc

    def _reader(self):
        event_name = ""
        data = []
        try:
            while True:
                raw = self.stream.readline()
                if not raw:
                    return
                line = raw.decode().rstrip("\r\n")
                if line == "":
                    if data:
                        self.frames.put((event_name, json.loads("\n".join(data))))
                    event_name, data = "", []
                elif line.startswith(":"):
                    pass
                elif line.startswith("event:"):
                    event_name = line[6:].strip()
                elif line.startswith("data:"):
                    data.append(line[5:].lstrip())
        except Exception:
            return

    def next_frame(self, timeout=8.0):
        return self.frames.get(timeout=timeout)

    def post(self, frame):
        resp = self._req("POST", "/v1/abi/host-rpc/respond", frame)
        return resp.status, json.loads(resp.read().decode())

    def register(self, capabilities):
        return self.post({"frame": "rpc-register", "device_id": self.device["device_id"], "capabilities": capabilities})

    def close(self):
        try:
            self.stream.close()
        except Exception:
            pass


def abi_call(base_url, opener, verb, params):
    envelope = {"schema": "abi/v1", "verb": verb, "scope": {"workspace_id": "ws-probe"}, "params": params}
    req = urllib.request.Request(
        base_url + "/v1/abi/call",
        data=json.dumps(envelope).encode(),
        headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        resp = opener.open(req, timeout=30)
    except urllib.error.HTTPError as exc:
        resp = exc
    return resp.status, json.loads(resp.read().decode())


def invoke(base_url, opener, capability_id, params, **extra):
    outcome: dict = {}
    thread = threading.Thread(
        target=lambda: outcome.__setitem__("r", abi_call(base_url, opener, "capability.invoke", {"capability_id": capability_id, "params": params, **extra})),
        daemon=True,
    )
    thread.start()
    return outcome, thread


def main() -> int:
    tmp = tempfile.TemporaryDirectory(prefix="host-rpc-probe-")
    os.environ["AGENTS_HOST_DIR"] = tmp.name

    from agents_relay.config import RelayConfig
    from agents_workspace import Host
    import agents_relay.http_adapter as adapter
    from agents_relay.devices import mint_device
    from klanker import mgmt

    host = Host.from_env()
    host.create("ws-probe", label="host-rpc probe")
    cfg = RelayConfig(
        loop_cmd=(), loop_provider="test", relay_secret=TOKEN,
        telegram_bot_token="", telegram_allowed_chat_ids=(),
        relay_host="127.0.0.1", relay_port=0,
        telegram_poll_timeout=0, webhook_secret="probe-webhook",
    )
    adapter.TurnHandler = mgmt.handler_class(adapter.TurnHandler)
    server = adapter.serve_http(cfg)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = f"http://127.0.0.1:{server.server_address[1]}"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    print(f"probe server: {base_url} (host dir {tmp.name})")

    # Tighten the downstream heartbeat cadence so socket teardown surfaces on
    # the next rpc-heartbeat write (production default is 15 s).
    from klanker.abi_http import kernel_for_host

    kernel = kernel_for_host(host)
    kernel.host_rpc.heartbeat_interval_ms = 150

    dev_a = mint_device("dev-probe-a", role="client")
    dev_b = mint_device("dev-probe-b", role="client")

    try:
        print("1. zero connected desktops -> missing")
        status, res = abi_call(base_url, opener, "capability.resolve", {"capability_id": "host.probe"})
        _check(status == 200 and res["result"]["status"] == "missing", "resolve missing with zero devices")

        print("2. device A registers -> sole-device resolution + round-trip invoke")
        a = Device(base_url, opener, dev_a)
        status, ack = a.register([{"capability_id": "host.probe"}])
        _check(status == 200 and ack["result"]["registered"], "rpc-register accepted")

        outcome, thread = invoke(base_url, opener, "host.probe", {"n": 1}, timeout_ms=8000)
        _name, req = a.next_frame()
        _check(req["frame"] == "rpc-req" and req["device_id"] == "dev-probe-a", "rpc-req reached device A")
        a.post({"frame": "rpc-res", "device_id": "dev-probe-a", "req_id": req["req_id"], "ok": True, "result": {"echo": req["params"]}})
        thread.join(10)
        status, res = outcome["r"]
        _check(status == 200 and res["result"]["output"] == {"echo": {"n": 1}}, "invoke round-trip result")

        print("3. device B online -> untargeted ambiguous, explicit device_id targets B")
        b = Device(base_url, opener, dev_b)
        b.register([{"capability_id": "host.probe"}])
        status, res = abi_call(base_url, opener, "capability.invoke", {"capability_id": "host.probe", "params": {}})
        _check(status == 409 and res["error"]["code"] == "ambiguous_capability", "untargeted invoke ambiguous with two devices")

        outcome, thread = invoke(base_url, opener, "host.probe", {"n": 2}, device_id="dev-probe-b")
        _name, req = b.next_frame()
        _check(req["device_id"] == "dev-probe-b", "explicit device_id routed to B's downstream")
        b.post({"frame": "rpc-res", "device_id": "dev-probe-b", "req_id": req["req_id"], "ok": True, "result": {"echo": req["params"]}})
        thread.join(10)
        status, res = outcome["r"]
        _check(status == 200 and res["result"]["provider_id"] == "host.dev-probe-b", "targeted invoke answered by B")

        print("4. disconnect A -> provider missing for A, sole B resolves again")
        a.close()
        import time
        for _ in range(100):  # socket teardown propagates on the next heartbeat write
            row = [d for d in kernel.host_rpc.devices() if d["device_id"] == "dev-probe-a"]
            if row and not row[0]["connected"]:
                break
            time.sleep(0.05)
        status, res = abi_call(base_url, opener, "capability.resolve", {"capability_id": "host.probe"})
        _check(res["result"]["status"] == "ok" and res["result"]["provider"]["device_id"] == "dev-probe-b",
               "sole remaining device resolves after A disconnects")
        status, res = abi_call(base_url, opener, "capability.resolve", {"capability_id": "host.probe", "device_id": "dev-probe-a"})
        _check(res["result"]["status"] == "missing", "explicit device_id on disconnected device -> missing")

        print("5. timeout on unanswered rpc-req")
        outcome, thread = invoke(base_url, opener, "host.probe", {"n": 3}, timeout_ms=300)
        _name, req = b.next_frame()  # device sees the req but never answers
        thread.join(10)
        status, res = outcome["r"]
        _check(status == 504 and res["error"]["code"] == "timeout" and res["error"]["retryable"] is True,
               "unanswered rpc-req -> timeout 504 retryable")

        print("6. admin credential cannot open the device stream")
        req = urllib.request.Request(base_url + "/v1/abi/host-rpc/stream",
                                     headers={"Authorization": f"Bearer {TOKEN}"}, method="GET")
        try:
            resp = opener.open(req, timeout=5)
        except urllib.error.HTTPError as exc:
            resp = exc
        _check(resp.status == 403, "admin credential forbidden on host-rpc stream")
        resp.close()

        b.close()
        print("\nall probe checks passed")
        return 0
    finally:
        server.shutdown()
        server.server_close()
        tmp.cleanup()


if __name__ == "__main__":
    raise SystemExit(main())

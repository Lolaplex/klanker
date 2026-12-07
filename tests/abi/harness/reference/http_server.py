"""Reference abi/v1 HTTP + SSE binding, stdlib only.

This server exists so the conformance matrix exercises real JSON and SSE wire
serialization without depending on the future A1 klanker implementation.  It
is intentionally small, deterministic, and test-only.
"""
from __future__ import annotations

import json
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from .dispatcher import ReferenceDispatcher, ReferenceVerbError, StreamSubscription

TEST_TOKEN = "test-token"
# The credential is operator-class but deliberately not a wildcard principal:
# a non-maximal deterministic ceiling is required if caller-not-client-asserted
# is to prove that self-asserted extra grants cannot elevate beyond transport auth.
TEST_CALLER = {
    "id": "operator:test-token",
    "class": "operator-ui",
    "grants": ["operator:control-plane", "state:synced-store"],
}

STATUS_BY_ERROR = {
    "unauthorized": 401,
    "forbidden": 403,
    "not_found": 404,
    "invalid_request": 400,
    "conflict": 409,
    "missing_capability": 503,
    "ambiguous_capability": 409,
    "provider_unavailable": 503,
    "host_offline": 503,
    "wip_unpushed": 409,
    "lease_conflict": 409,
    "hop_limit": 508,
    "cancelled": 409,
    "timeout": 504,
    "internal": 500,
}


class _ReferenceHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address, handler_class, dispatcher: ReferenceDispatcher):
        super().__init__(server_address, handler_class)
        self.dispatcher = dispatcher


class ReferenceHttpServer:
    """Lifecycle wrapper around a random-port localhost reference server."""

    def __init__(self, dispatcher: ReferenceDispatcher | None = None):
        self.dispatcher = dispatcher or ReferenceDispatcher()
        self.httpd = _ReferenceHTTPServer(("127.0.0.1", 0), AbiRequestHandler, self.dispatcher)
        self.port = self.httpd.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(
            target=lambda: self.httpd.serve_forever(poll_interval=0.05),
            name="abi-reference-http",
            daemon=True,
        )
        self.started = False

    def start(self) -> "ReferenceHttpServer":
        if not self.started:
            self.thread.start()
            self.started = True
        return self

    def close(self) -> None:
        if self.started:
            self.httpd.shutdown()
            self.thread.join(timeout=1.0)
            self.started = False
        self.httpd.server_close()
        self.dispatcher.close()


class AbiRequestHandler(BaseHTTPRequestHandler):
    server_version = "klanker-abi-reference/0"
    protocol_version = "HTTP/1.1"

    @property
    def dispatcher(self) -> ReferenceDispatcher:
        return self.server.dispatcher  # type: ignore[attr-defined]

    def log_message(self, fmt, *args):  # keep pytest output clean
        return

    # --------------------------------------------------------------
    # helpers

    def _read_body(self) -> bytes:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return b""
        return self.rfile.read(max(length, 0))

    def _send_json(self, status: int, obj: dict[str, Any], headers: dict[str, str] | None = None) -> None:
        body = json.dumps(obj, separators=(",", ":"), sort_keys=True).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def _envelope_error(self, status: int, code: str, message: str, details: dict[str, Any] | None = None) -> None:
        trace_id = self.dispatcher._trace_id()
        response = self.dispatcher.error_response(trace_id, code, message, details)
        self._send_json(status, response)

    def _status_for_response(self, response: dict[str, Any]) -> int:
        if response.get("ok"):
            return 200
        error = response.get("error") or {}
        details = error.get("details") if isinstance(error, dict) else None
        if isinstance(details, dict) and details.get("http_status") == 416:
            return 416
        return STATUS_BY_ERROR.get(error.get("code"), 500)

    def _caller_or_unauthorized(self) -> dict[str, Any] | None:
        if self.headers.get("Authorization") != f"Bearer {TEST_TOKEN}":
            self._envelope_error(401, "unauthorized", "missing or invalid bearer credential")
            return None
        # The security-critical rule: never honor a client-supplied caller on
        # the wire.  Identity, class, and ceiling are credential-derived here.
        return dict(TEST_CALLER)

    def _send_response_envelope(self, response: dict[str, Any]) -> None:
        self._send_json(self._status_for_response(response), response)

    # --------------------------------------------------------------
    # unary ABI and shortcuts

    def do_POST(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == "/v1/abi/call":
            caller = self._caller_or_unauthorized()
            if caller is None:
                return
            raw = self._read_body()
            try:
                envelope = json.loads(raw.decode("utf-8"))
            except Exception:
                self._envelope_error(400, "invalid_request", "request body is not valid JSON")
                return
            response = self.dispatcher.invoke(envelope, transport_caller=caller)
            self._send_response_envelope(response)
            return
        if parsed.path == "/v1/abi/host-rpc/respond":
            caller = self._caller_or_unauthorized()
            if caller is None:
                return
            self._envelope_error(503, "missing_capability", "reverse-RPC is outside the P0 reference fixture surface")
            return
        self._envelope_error(404, "not_found", f"route not found: {parsed.path}")

    def do_PUT(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path != "/v1/abi/blobs":
            self._envelope_error(404, "not_found", f"route not found: {parsed.path}")
            return
        caller = self._caller_or_unauthorized()
        if caller is None:
            return
        data = self._read_body()
        content_type = self.headers.get("Content-Type", "application/octet-stream")
        result = self.dispatcher.put_blob_bytes(data, content_type)
        trace_id = self.dispatcher._trace_id()
        self._send_json(200, self.dispatcher.success_response(trace_id, result))

    def do_GET(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        if path == "/v1/abi/health":
            # Explicitly unauthenticated probe shortcut per Rev 1 §2.1.
            self._send_json(200, self.dispatcher._system_health())
            return
        if path == "/v1/abi/describe":
            caller = self._caller_or_unauthorized()
            if caller is None:
                return
            self._send_json(200, self.dispatcher._system_describe())
            return
        if path == "/v1/abi/stream":
            caller = self._caller_or_unauthorized()
            if caller is None:
                return
            self._serve_sse(parsed.query)
            return
        if path.startswith("/v1/abi/blobs/"):
            caller = self._caller_or_unauthorized()
            if caller is None:
                return
            self._serve_blob(path.rsplit("/", 1)[-1])
            return
        if path == "/v1/abi/host-rpc/stream":
            caller = self._caller_or_unauthorized()
            if caller is None:
                return
            self._envelope_error(503, "missing_capability", "reverse-RPC is outside the P0 reference fixture surface")
            return
        self._envelope_error(404, "not_found", f"route not found: {path}")

    # --------------------------------------------------------------
    # SSE

    def _serve_sse(self, query: str) -> None:
        args = urllib.parse.parse_qs(query, keep_blank_values=True)
        topics_raw = args.get("topics", [""])[0]
        topics = [part for part in topics_raw.split(",") if part]
        cursor = args.get("cursor", [None])[0]
        operation_id = args.get("operation_id", [None])[0]
        fault = args.get("_fault", [None])[0]  # reference-fixture test control, not abi/v1 surface
        try:
            sub = self.dispatcher.subscribe(topics, cursor=cursor, operation_id=operation_id, fault=fault)
        except Exception as exc:
            self._envelope_error(400, "invalid_request", f"cannot open stream subscription: {exc}")
            return

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            while sub.active:
                try:
                    event = sub.next_event(timeout_ms=1000)
                except TimeoutError:
                    # SSE heartbeat; also gives close/write errors a timely path.
                    self.wfile.write(b": heartbeat\n\n")
                    self.wfile.flush()
                    continue
                except RuntimeError:
                    break
                frame = (
                    f"event: {event.get('event')}\n"
                    f"data: {json.dumps(event, separators=(',', ':'), sort_keys=True)}\n\n"
                ).encode("utf-8")
                self.wfile.write(frame)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            sub.close()

    # --------------------------------------------------------------
    # binary blobs

    @staticmethod
    def _parse_range(header: str | None) -> tuple[dict[str, int] | None, bool]:
        if header is None:
            return None, True
        if not header.startswith("bytes="):
            return None, False
        spec = header[len("bytes=") :]
        if "," in spec or "-" not in spec:
            return None, False
        start_s, end_s = spec.split("-", 1)
        if not start_s.isdigit():
            return None, False
        out = {"start": int(start_s)}
        if end_s:
            if not end_s.isdigit():
                return None, False
            out["end"] = int(end_s)
        return out, True

    def _serve_blob(self, sha256: str) -> None:
        byte_range, range_ok = self._parse_range(self.headers.get("Range"))
        if not range_ok:
            self._envelope_error(
                416,
                "invalid_request",
                "blob Range header is malformed",
                {"http_status": 416, "reason": "malformed Range header"},
            )
            return
        row, data, status, content_range, error_details = self.dispatcher.get_blob_bytes(sha256, byte_range)
        if row is None:
            self._envelope_error(404, "not_found", "blob not found", error_details)
            return
        if status == 416:
            self._envelope_error(
                416,
                "invalid_request",
                "blob byte range is unsatisfiable",
                {**(error_details or {}), "http_status": 416},
            )
            return
        trace_id = self.dispatcher._trace_id()
        self.send_response(status)
        self.send_header("Content-Type", row["content_type"])
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("X-Klanker-Trace-Id", trace_id)
        if content_range:
            self.send_header("Content-Range", content_range)
        self.end_headers()
        self.wfile.write(data)

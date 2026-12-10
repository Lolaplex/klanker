"""HTTP+SSE reference backend for the abi/v1 conformance matrix.

The same reference dispatcher used in-process is served on a random localhost
port.  Unary calls therefore traverse real JSON serialization, and stream calls
traverse real SSE framing.  The client adapter intentionally has the same
surface as the in-process backend so transcripts are transport-agnostic.
"""
from __future__ import annotations

import base64
import hashlib
import json
import queue
import threading
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from .reference.http_server import STATUS_BY_ERROR, TEST_TOKEN, ReferenceHttpServer


class BackendWireError(RuntimeError):
    pass


class HttpSSESubscription:
    def __init__(self, response):
        self.response = response
        self.events: queue.Queue[dict[str, Any] | BaseException | None] = queue.Queue()
        self.active = True
        self.thread = threading.Thread(target=self._reader, name="abi-sse-client", daemon=True)
        self.thread.start()

    def _reader(self) -> None:
        event_name = "message"
        data_lines: list[str] = []
        try:
            while True:
                raw = self.response.readline()
                if not raw:
                    break
                line = raw.decode("utf-8").rstrip("\r\n")
                if line == "":
                    if data_lines:
                        data = "\n".join(data_lines)
                        try:
                            event = json.loads(data)
                        except Exception as exc:
                            self.events.put(BackendWireError(f"SSE data frame is not valid JSON: {exc}; data={data!r}"))
                            continue
                        if not isinstance(event, dict):
                            self.events.put(BackendWireError(f"SSE data frame is not a JSON object: {event!r}"))
                        elif event_name != "message" and event.get("event") != event_name:
                            self.events.put(
                                BackendWireError(
                                    f"SSE event-label mismatch: label {event_name!r}, payload event {event.get('event')!r}"
                                )
                            )
                        else:
                            self.events.put(event)
                    event_name = "message"
                    data_lines = []
                    continue
                if line.startswith(":"):
                    continue
                if line.startswith("event:"):
                    event_name = line[len("event:") :].strip()
                    continue
                if line.startswith("data:"):
                    data_lines.append(line[len("data:") :].lstrip())
        except Exception as exc:
            if self.active:
                self.events.put(exc)
        finally:
            self.events.put(None)

    def next_event(self, timeout_ms: int = 3000) -> dict[str, Any]:
        try:
            item = self.events.get(timeout=max(timeout_ms, 1) / 1000.0)
        except queue.Empty as exc:
            raise TimeoutError(f"timed out after {timeout_ms} ms waiting for SSE event") from exc
        if item is None:
            raise RuntimeError("SSE stream closed before the expected event")
        if isinstance(item, BaseException):
            raise BackendWireError(f"SSE reader failed: {type(item).__name__}: {item}")
        return item

    def close(self) -> None:
        self.active = False
        try:
            self.response.close()
        except Exception:
            pass


class HttpReferenceBackend:
    name = "http-fake"

    def __init__(self):
        self.server = ReferenceHttpServer().start()
        self.base_url = self.server.base_url
        self.closed = False
        # Never allow a host proxy configuration to intercept loopback wire tests.
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def _request(self, method: str, path: str, body: bytes | None = None, headers: dict[str, str] | None = None, auth: str | None = TEST_TOKEN):
        all_headers = dict(headers or {})
        if auth is not None:
            all_headers["Authorization"] = f"Bearer {auth}"
        req = urllib.request.Request(
            self.base_url + path,
            data=body,
            headers=all_headers,
            method=method,
        )
        return self.opener.open(req, timeout=5)

    @staticmethod
    def _json_from_response(response) -> dict[str, Any]:
        raw = response.read()
        try:
            obj = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            raise BackendWireError(f"HTTP response is not valid JSON (status={response.status}): {raw[:200]!r}") from exc
        if not isinstance(obj, dict):
            raise BackendWireError(f"HTTP JSON response is not an object (status={response.status})")
        return obj

    @staticmethod
    def _check_error_status_projection(response, obj: dict[str, Any]) -> None:
        """Fail the wire test if the HTTP status is not the spec projection."""
        status = getattr(response, "status", None) or getattr(response, "code", None)
        if status is None:
            raise BackendWireError("cannot determine HTTP response status")
        if obj.get("ok") is True:
            if not 200 <= int(status) < 300:
                raise BackendWireError(f"successful abi/v1 envelope returned non-2xx HTTP status {status}")
            return
        error = obj.get("error") if isinstance(obj, dict) else None
        if not isinstance(error, dict):
            raise BackendWireError(f"HTTP {status} error body is not an abi/v1 error envelope")
        expected = STATUS_BY_ERROR.get(error.get("code"))
        details = error.get("details")
        if isinstance(details, dict) and details.get("http_status") == 416:
            expected = 416
        if expected is not None and int(status) != expected:
            raise BackendWireError(
                f"HTTP status projection mismatch for {error.get('code')}: expected {expected}, got {status}"
            )

    def _json_request(self, method: str, path: str, obj: dict[str, Any] | None = None, auth: str | None = TEST_TOKEN) -> dict[str, Any]:
        body = None if obj is None else json.dumps(obj, separators=(",", ":")).encode("utf-8")
        headers = {"Content-Type": "application/json"} if body is not None else {}
        try:
            response = self._request(method, path, body=body, headers=headers, auth=auth)
        except urllib.error.HTTPError as err:
            response = err
        parsed = self._json_from_response(response)
        self._check_error_status_projection(response, parsed)
        return parsed

    def invoke(self, envelope: dict[str, Any], auth: str | None = TEST_TOKEN) -> dict[str, Any]:
        verb = envelope.get("verb") if isinstance(envelope, dict) else None
        if verb == "blob.put":
            return self._invoke_blob_put(envelope, auth=auth)
        if verb == "blob.get":
            return self._invoke_blob_get(envelope, auth=auth)
        return self._json_request("POST", "/v1/abi/call", envelope, auth=auth)

    def _invoke_blob_put(self, envelope: dict[str, Any], auth: str | None = TEST_TOKEN) -> dict[str, Any]:
        params = envelope.get("params", {})
        encoded = params.get("data_base64")
        if not isinstance(encoded, str):
            # Let the unary-shaped negative fixture remain a semantic failure
            # rather than crashing the adapter before the wire.
            return self._json_request("POST", "/v1/abi/call", envelope, auth=auth)
        try:
            data = base64.b64decode(encoded.encode("ascii"), validate=True)
        except Exception:
            return self._json_request("POST", "/v1/abi/call", envelope, auth=auth)
        headers = {"Content-Type": params.get("content_type", "application/octet-stream")}
        try:
            response = self._request("PUT", "/v1/abi/blobs", body=data, headers=headers, auth=auth)
        except urllib.error.HTTPError as err:
            response = err
        parsed = self._json_from_response(response)
        self._check_error_status_projection(response, parsed)
        if parsed.get("ok") is True:
            result_sha = (parsed.get("result") or {}).get("sha256")
            actual_sha = hashlib.sha256(data).hexdigest()
            if result_sha != actual_sha:
                raise BackendWireError(
                    f"blob.put content-address mismatch: server returned {result_sha}, local sha256 is {actual_sha}"
                )
        return parsed

    def _invoke_blob_get(self, envelope: dict[str, Any], auth: str | None = TEST_TOKEN) -> dict[str, Any]:
        params = envelope.get("params", {})
        sha = params.get("sha256")
        if not isinstance(sha, str):
            return self._json_request("POST", "/v1/abi/call", envelope, auth=auth)
        headers = {}
        byte_range = params.get("range")
        if isinstance(byte_range, dict):
            start = byte_range.get("start")
            end = byte_range.get("end")
            headers["Range"] = f"bytes={start}-{'' if end is None else end}"
        try:
            response = self._request("GET", f"/v1/abi/blobs/{sha}", headers=headers, auth=auth)
        except urllib.error.HTTPError as err:
            # Error frames on the binary route are response envelopes; checking
            # the status projection here is what makes the 416 fixture a wire
            # assertion rather than merely a dispatcher-shaped assertion.
            parsed = self._json_from_response(err)
            self._check_error_status_projection(err, parsed)
            return parsed

        data = response.read()
        trace_id = response.headers.get("X-Klanker-Trace-Id")
        if not trace_id:
            raise BackendWireError("binary blob response lacks X-Klanker-Trace-Id")
        if byte_range is None and hashlib.sha256(data).hexdigest() != sha:
            raise BackendWireError("blob.get bytes do not hash to the requested content address")
        result = {
            "sha256": sha,
            "size": len(data),
            "content_type": response.headers.get("Content-Type", "application/octet-stream"),
            "data_base64": base64.b64encode(data).decode("ascii"),
            "http_status": response.status,
        }
        if response.headers.get("Content-Range"):
            result["content_range"] = response.headers["Content-Range"]
        return {"schema": "abi/v1", "ok": True, "result": result, "trace_id": trace_id}

    def subscribe(
        self,
        topics: list[str],
        cursor: str | None = None,
        operation_id: str | None = None,
        fault: str | None = None,
    ) -> HttpSSESubscription:
        query: dict[str, str] = {"topics": ",".join(topics)}
        if cursor is not None:
            query["cursor"] = cursor
        if operation_id is not None:
            query["operation_id"] = operation_id
        if fault is not None:
            query["_fault"] = fault
        path = "/v1/abi/stream?" + urllib.parse.urlencode(query)
        try:
            response = self._request("GET", path)
        except urllib.error.HTTPError as err:
            detail = err.read()[:300]
            raise BackendWireError(f"cannot open SSE stream: HTTP {err.code}: {detail!r}") from err
        return HttpSSESubscription(response)

    def host_rpc_register(self, device_id: str, capabilities: list[dict[str, Any]]) -> dict[str, Any]:
        # Harness-level oracle control, not the wire protocol: the reference
        # server does not implement the reverse-RPC transport (that binding is
        # kernel-side, graft-tested).  This mutates the dispatcher's provider
        # table the same way a real rpc-register would.
        return self.server.dispatcher.host_rpc_register(device_id, capabilities)

    def host_rpc_disconnect(self, device_id: str) -> None:
        self.server.dispatcher.host_rpc_disconnect(device_id)

    def unimplemented_verbs(self) -> dict[str, str]:
        return {}

    def close(self) -> None:
        if not self.closed:
            self.closed = True
            self.server.close()

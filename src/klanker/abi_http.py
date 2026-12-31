"""HTTP/SSE binding for the abi/v1 kernel, grafted into klanker serve."""
from __future__ import annotations

import json
import threading
import time
import urllib.parse
from typing import Any

from .kernel import Kernel
from .kernel.callers import grant_allowed
from .kernel.errors import VerbError

ABI_PREFIX = "/v1/abi"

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

_KERNELS: dict[str, Kernel] = {}
_KERNELS_LOCK = threading.Lock()


def _kernel_key(host) -> str:
    try:
        return str(host.dir.resolve(strict=False))
    except Exception:
        return str(getattr(host, "dir", "host-unknown"))


def kernel_for_host(host, *, relay_config=None, readiness_probe=None) -> Kernel:
    """Return the per-host kernel singleton used by the in-process binding.

    This is the production registration path: kernels serving the ``klanker
    serve`` wire are wired with the harness/relay-backed turn provider and
    the remote_dispatch multi-host router.  Bare ``Kernel`` construction
    (tests, embeddings) deliberately stays provider-less and therefore
    honestly ``missing_capability`` for turn verbs.
    """
    key = _kernel_key(host)
    with _KERNELS_LOCK:
        kernel = _KERNELS.get(key)
        if kernel is None or kernel.closed:
            kernel = Kernel(host=host, relay_config=relay_config, readiness_probe=readiness_probe)
            from .abi_wiring import wire_production_turns

            wire_production_turns(kernel, relay_config=relay_config, host=host)
            # wave A5: fold the relay's device/lease/workspace SSE bus into
            # the presence + workshop stream topics.
            kernel.attach_presence_bus()
            kernel.attach_board_presence()
            _KERNELS[key] = kernel
        return kernel


def kernel_for_handler(h: Any) -> Kernel:
    """Return the per-host kernel singleton for this in-process serve binding."""
    from agents_workspace import Host

    return kernel_for_host(
        Host.from_env(),
        relay_config=h._cfg() if hasattr(h, "_cfg") else None,
        readiness_probe=h._is_ready if hasattr(h, "_is_ready") else None,
    )


def reset_kernel_cache() -> None:
    """Test hook: close and drop cached per-host kernels."""
    with _KERNELS_LOCK:
        kernels = list(_KERNELS.values())
        _KERNELS.clear()
    for kernel in kernels:
        kernel.close()


def _read_body(h: Any) -> bytes:
    try:
        length = int(h.headers.get("Content-Length", "0"))
    except ValueError:
        return b""
    return h.rfile.read(max(length, 0))


def _send_bytes(h: Any, status: int, body: bytes, content_type: str, headers: dict[str, str] | None = None) -> None:
    h.send_response(status)
    h.send_header("Content-Type", content_type)
    h.send_header("Content-Length", str(len(body)))
    present = {key.lower() for key in (headers or {})}
    if status >= 400:
        for key in ("Cache-Control", "CDN-Cache-Control", "Cloudflare-CDN-Cache-Control"):
            if key.lower() not in present:
                h.send_header(key, "no-store")
    for key, value in (headers or {}).items():
        h.send_header(key, value)
    h.end_headers()
    h.wfile.write(body)


def _send_json(h: Any, status: int, obj: dict[str, Any], headers: dict[str, str] | None = None) -> None:
    body = json.dumps(obj, separators=(",", ":"), sort_keys=True).encode("utf-8")
    _send_bytes(h, status, body, "application/json", headers)


def _status_for_response(response: dict[str, Any]) -> int:
    if response.get("ok"):
        return 200
    error = response.get("error") or {}
    details = error.get("details") if isinstance(error, dict) else None
    if isinstance(details, dict) and details.get("http_status") == 416:
        return 416
    return STATUS_BY_ERROR.get(error.get("code"), 500)


def _envelope_error(h: Any, kernel: Kernel, status: int, code: str, message: str, details: dict[str, Any] | None = None) -> None:
    trace_id = kernel.new_trace_id()
    _send_json(h, status, kernel.error_response(trace_id, code, message, details))


def _caller_from_transport(h: Any) -> dict[str, Any] | None:
    """Credential-derived abi/v1 caller; never client-asserted identity."""
    ctx = h._auth_ctx() if hasattr(h, "_auth_ctx") else {}
    kind = str(ctx.get("kind") or "")
    if kind == "admin":
        return {
            "id": "operator:admin",
            "class": "operator-ui",
            "grants": ["operator:control-plane", "state:synced-store", "ws:*"],
        }
    if kind == "cookie":
        user = str(ctx.get("user") or "web")
        return {
            "id": f"operator:{user}",
            "class": "operator-ui",
            "grants": ["operator:control-plane", "state:synced-store", "ws:*"],
        }
    if kind == "device":
        device_id = str(ctx.get("device_id") or "")
        if not device_id:
            return None
        role = str(ctx.get("role") or "host")
        grants = []
        if role == "ws_member":
            grants.extend(f"ws:{ws}" for ws in sorted(str(w) for w in (ctx.get("allowlist") or ())))
        else:
            grants.append("ws:*")
        return {"id": f"device:{device_id}", "class": "remote-device", "grants": grants}
    return None


def _authenticated_caller(h: Any, kernel: Kernel, query: dict[str, str]) -> dict[str, Any] | None:
    from agents_relay.http_adapter import _check_secret

    if not _check_secret(h, h.relay_secret, query):
        _envelope_error(h, kernel, 401, "unauthorized", "missing or invalid bearer credential")
        return None
    caller = _caller_from_transport(h)
    if caller is None:
        _envelope_error(h, kernel, 401, "unauthorized", "missing or invalid bearer credential")
        return None
    return caller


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


def _verb_error_response(h: Any, kernel: Kernel, exc: VerbError) -> None:
    response = kernel.error_response(kernel.new_trace_id(), exc.code, exc.message, exc.details)
    _send_json(h, _status_for_response(response), response)


# What the window of a plugin may ask for. Its view runs foreign code, so it
# never speaks with the rights of the person who has it open. The app names the
# plugin inside the call, so no proxy can drop it, and a server that does not
# know the field refuses the call.
_PLUGIN_VERBS = frozenset({"state.get", "state.set", "capability.list", "capability.resolve", "capability.invoke", "jobs.call"})


def _as_plugin(kernel: Kernel, caller: dict[str, Any], plugin_id: Any, envelope: dict[str, Any]) -> dict[str, Any]:
    """Narrow the caller to the plugin whose window sent the call."""
    verb = envelope.get("verb")
    if not isinstance(plugin_id, str) or verb not in _PLUGIN_VERBS:
        raise VerbError("forbidden", "a plugin may not do this", {"verb": verb})
    scope = envelope.get("scope")
    workspace_id = scope.get("workspace_id") if isinstance(scope, dict) else None
    return kernel.plugins.caller(kernel.require_workspace_access(workspace_id, caller), plugin_id)


def _serve_call(h: Any, kernel: Kernel, caller: dict[str, Any]) -> None:
    raw = _read_body(h)
    try:
        envelope = json.loads(raw.decode("utf-8"))
    except Exception:
        _envelope_error(h, kernel, 400, "invalid_request", "request body is not valid JSON")
        return
    if isinstance(envelope, dict) and "plugin_id" in envelope:
        try:
            caller = _as_plugin(kernel, caller, envelope.pop("plugin_id"), envelope)
        except VerbError as exc:
            _verb_error_response(h, kernel, exc)
            return
    response = kernel.invoke(envelope, transport="http", transport_caller=caller)
    _send_json(h, _status_for_response(response), response)


def _serve_describe(h: Any, kernel: Kernel) -> None:
    _send_json(h, 200, kernel.system_describe_result())


def _serve_health(h: Any, kernel: Kernel) -> None:
    _send_json(h, 200, kernel.system_health_result())


def _binary_workspace(kernel: Kernel, caller: dict[str, Any], query: dict[str, str]):
    """Resolve the explicit workspace selector required by the binary binding.

    The unary abi/v1 envelope carries ``scope.workspace_id``; the canonical
    binary blob route does not.  Rather than inventing an ambient workspace,
    this graft requires ``?workspace_id=...`` and enforces the same existence
    and caller-attenuation checks as unary blob verbs.  This is a binding-level
    clarification of an under-specified part of Rev 1.1.
    """
    workspace_id = query.get("workspace_id")
    if not workspace_id:
        raise VerbError(
            "invalid_request",
            "binary blob routes require ?workspace_id=<workspace>",
            {"binding": "binary-blob", "required_query": "workspace_id"},
        )
    return kernel.require_workspace_access(workspace_id, caller)


def _serve_blob_put(h: Any, kernel: Kernel, caller: dict[str, Any], query: dict[str, str]) -> None:
    data = _read_body(h)
    content_type = h.headers.get("Content-Type", "application/octet-stream")
    try:
        workspace = _binary_workspace(kernel, caller, query)
        result = kernel.put_blob_bytes(workspace, data, content_type)
    except VerbError as exc:
        _verb_error_response(h, kernel, exc)
        return
    trace_id = kernel.new_trace_id()
    _send_json(h, 200, kernel.success_response(trace_id, result))


def _serve_blob_get(h: Any, kernel: Kernel, caller: dict[str, Any], query: dict[str, str], sha256: str) -> None:
    byte_range, range_ok = _parse_range(h.headers.get("Range"))
    range_header = h.headers.get("Range")
    if not range_ok:
        _envelope_error(
            h,
            kernel,
            416,
            "invalid_request",
            "blob Range header is malformed",
            {"http_status": 416, "reason": "malformed Range header", "range": range_header},
        )
        return
    try:
        workspace = _binary_workspace(kernel, caller, query)
        row, data, status, content_range, error_details = kernel.get_blob_bytes(workspace, sha256, byte_range)
    except VerbError as exc:
        _verb_error_response(h, kernel, exc)
        return
    if status == 416:
        details = dict(error_details or {})
        details["http_status"] = 416
        details.setdefault("range", byte_range)
        _envelope_error(h, kernel, 416, "invalid_request", "blob byte range is unsatisfiable", details)
        return
    trace_id = kernel.new_trace_id()
    headers = {
        "Accept-Ranges": "bytes",
        "X-Klanker-Trace-Id": trace_id,
    }
    if content_range:
        headers["Content-Range"] = content_range
    _send_bytes(h, status, data, row["content_type"], headers)


def _serve_sse(h: Any, kernel: Kernel, query_string: str, caller: dict[str, Any]) -> None:
    # The canonical GET binding has no envelope scope, while A1a terminals are
    # job control-plane events.  Until per-topic workspace filtering exists,
    # fail closed to operator credentials rather than letting a ws-scoped
    # device read host-wide job terminals by bypassing jobs.* authorization.
    if not grant_allowed(caller, "operator:control-plane"):
        _envelope_error(
            h,
            kernel,
            403,
            "forbidden",
            "stream.subscribe is operator control-plane mediated in wave A1a",
            {"surface": "stream.subscribe", "caller_class": caller["class"]},
        )
        return
    args = urllib.parse.parse_qs(query_string, keep_blank_values=True)
    topics_raw = args.get("topics", [""])[0]
    topics = [part for part in topics_raw.split(",") if part]
    cursor = args.get("cursor", [None])[0]
    operation_id = args.get("operation_id", [None])[0]
    if args.get("_fault", [None])[0] is not None:
        _envelope_error(h, kernel, 400, "invalid_request", "_fault is a reference-oracle test control, not an abi/v1 stream parameter")
        return
    try:
        sub = kernel.subscribe(topics, cursor=cursor, operation_id=operation_id)
    except Exception as exc:
        _envelope_error(h, kernel, 400, "invalid_request", f"cannot open stream subscription: {exc}")
        return

    h.send_response(200)
    h.send_header("Content-Type", "text/event-stream")
    h.send_header("Cache-Control", "no-cache")
    h.send_header("Connection", "close")
    h.end_headers()
    try:
        while sub.active:
            try:
                event = sub.next_event(timeout_ms=1000)
            except TimeoutError:
                h.wfile.write(b": heartbeat\n\n")
                h.wfile.flush()
                continue
            except RuntimeError:
                break
            frame = (
                f"event: {event.get('event')}\n"
                f"data: {json.dumps(event, separators=(',', ':'), sort_keys=True)}\n\n"
            ).encode("utf-8")
            h.wfile.write(frame)
            h.wfile.flush()
    except (BrokenPipeError, ConnectionResetError, OSError):
        pass
    finally:
        sub.close()


def _host_rpc_device_id(h: Any, kernel: Kernel, query: dict[str, str]) -> str | None:
    """Credential-derived device identity for the reverse-RPC routes.

    Ruling (daemon-abi-v1 §9, spec silent on credential shape): the desktop
    authenticates with a paired-device token — the only credential class in
    the auth fabric bound to a ``device_id`` (``_auth_ctx`` →
    ``device_id_for_token``).  Admin/cookie credentials carry no device
    identity and are refused ``forbidden``; a client-asserted ``device_id``
    field is never honored as identity.
    """
    from agents_relay.http_adapter import _check_secret

    if not _check_secret(h, h.relay_secret, query):
        _envelope_error(h, kernel, 401, "unauthorized", "missing or invalid bearer credential")
        return None
    ctx = h._auth_ctx() if hasattr(h, "_auth_ctx") else {}
    device_id = str(ctx.get("device_id") or "") if ctx.get("kind") == "device" else ""
    if not device_id:
        _envelope_error(
            h,
            kernel,
            403,
            "forbidden",
            "host-rpc requires a paired device credential; device identity is credential-derived, never client-asserted",
            {"surface": "/v1/abi/host-rpc"},
        )
        return None
    return device_id


def _serve_host_rpc_stream(h: Any, kernel: Kernel, device_id: str) -> None:
    """Authenticated SSE downstream carrying rpc-req/rpc-heartbeat/rpc-cancel."""
    try:
        session = kernel.host_rpc.attach(device_id)
    except VerbError as exc:
        _verb_error_response(h, kernel, exc)
        return
    h.send_response(200)
    h.send_header("Content-Type", "text/event-stream")
    h.send_header("Cache-Control", "no-cache")
    h.send_header("Connection", "close")
    h.end_headers()
    try:
        while session.active:
            try:
                frame = session.next_frame(timeout_ms=kernel.host_rpc.heartbeat_interval_ms)
            except TimeoutError:
                # Downstream liveness rides the frame vocabulary, not bare
                # SSE comments — rpc-heartbeat runs in both directions (§9.4).
                frame = {"frame": "rpc-heartbeat", "device_id": device_id, "ts": time.time()}
            except RuntimeError:
                break
            wire = (
                f"event: {frame['frame']}\n"
                f"data: {json.dumps(frame, separators=(',', ':'), sort_keys=True)}\n\n"
            ).encode("utf-8")
            h.wfile.write(wire)
            h.wfile.flush()
    except (BrokenPipeError, ConnectionResetError, OSError):
        pass
    finally:
        kernel.host_rpc.detach(device_id, session)


def _serve_host_rpc_respond(h: Any, kernel: Kernel, device_id: str) -> None:
    """Upstream frame intake: rpc-register / rpc-res / rpc-heartbeat."""
    raw = _read_body(h)
    try:
        frame = json.loads(raw.decode("utf-8"))
    except Exception:
        _envelope_error(h, kernel, 400, "invalid_request", "request body is not valid JSON")
        return
    try:
        result = kernel.host_rpc.handle_frame(device_id, frame)
    except VerbError as exc:
        _verb_error_response(h, kernel, exc)
        return
    _send_json(h, 200, kernel.success_response(kernel.new_trace_id(), result))


def dispatch(h: Any, method: str) -> bool:
    """Handle canonical ``/v1/abi/*`` routes; True when consumed."""
    from agents_relay.http_adapter import _parse_query

    path, query = _parse_query(h.path)
    if not (path == ABI_PREFIX or path.startswith(ABI_PREFIX + "/")):
        return False
    kernel = kernel_for_handler(h)

    # Explicit unauthenticated readiness probe shortcut per abi/v1.
    if method == "GET" and path == f"{ABI_PREFIX}/health":
        _serve_health(h, kernel)
        return True

    # Reverse-RPC (wave A3a): the desktop's authenticated SSE downstream and
    # upstream frame intake.  Device identity is credential-derived; both
    # routes refuse admin/cookie callers.
    if method == "GET" and path == f"{ABI_PREFIX}/host-rpc/stream":
        device_id = _host_rpc_device_id(h, kernel, query)
        if device_id is not None:
            _serve_host_rpc_stream(h, kernel, device_id)
        return True
    if method == "POST" and path == f"{ABI_PREFIX}/host-rpc/respond":
        device_id = _host_rpc_device_id(h, kernel, query)
        if device_id is not None:
            _serve_host_rpc_respond(h, kernel, device_id)
        return True
    if path.startswith(f"{ABI_PREFIX}/host-rpc/"):
        caller = _authenticated_caller(h, kernel, query)
        if caller is not None:
            _envelope_error(h, kernel, 404, "not_found", f"route not found: {path}")
        return True

    caller = _authenticated_caller(h, kernel, query)
    if caller is None:
        return True

    if method == "POST" and path == f"{ABI_PREFIX}/call":
        _serve_call(h, kernel, caller)
        return True
    if method == "GET" and path == f"{ABI_PREFIX}/describe":
        _serve_describe(h, kernel)
        return True
    if method == "GET" and path == f"{ABI_PREFIX}/stream":
        parsed = urllib.parse.urlsplit(h.path)
        _serve_sse(h, kernel, parsed.query, caller)
        return True
    if method == "PUT" and path == f"{ABI_PREFIX}/blobs":
        _serve_blob_put(h, kernel, caller, query)
        return True
    if method == "GET" and path.startswith(f"{ABI_PREFIX}/blobs/"):
        sha256 = urllib.parse.unquote(path.rsplit("/", 1)[-1])
        _serve_blob_get(h, kernel, caller, query, sha256)
        return True

    _envelope_error(h, kernel, 404, "not_found", f"route not found: {path}")
    return True

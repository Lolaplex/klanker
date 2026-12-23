"""Thread-safe stdlib HTTP/1.1 keep-alive connection pool.

``urllib.request.urlopen`` pays a fresh TCP connect — and for HTTPS a fresh
TLS handshake — for every hub/spoke RPC.  The hot relay lane is unary JSON or
binary fetch traffic, so this module pools low-level ``http.client``
connections per origin, reads each response body fully, and returns the socket
to a bounded idle pool.  Only reused keep-alive sockets are retried once, and
only for idempotent methods: a freshly opened connection failure is surfaced
unchanged and a non-idempotent POST is never replayed speculatively.
"""
from __future__ import annotations

import http.client
import io
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Mapping

MAX_CONNECTIONS_PER_ORIGIN = 8
IDLE_TTL_SEC = 60.0
_IDEMPOTENT_METHODS = frozenset({"GET", "HEAD", "OPTIONS", "TRACE", "PUT", "DELETE"})
_STALE_KEEPALIVE_ERRORS = (
    http.client.RemoteDisconnected,
    http.client.BadStatusLine,
    BrokenPipeError,
    ConnectionResetError,
)
_ORIGINAL_URLOPEN = urllib.request.urlopen
_DEFAULT_OPENER_HANDLER_TYPES = frozenset(
    type(h) for h in urllib.request.build_opener().handlers
) | frozenset({urllib.request.ProxyHandler})


def _has_custom_installed_opener(proxies: Mapping[str, str]) -> bool:
    """True only when a non-default opener is installed via ``install_opener``.

    ``urllib.request.urlopen`` lazily populates ``urllib.request._opener`` with
    ``build_opener()`` on its first call in the process.  That stdlib default
    opener must not permanently disable connection pooling for the rest of the
    process lifetime.
    """
    opener = getattr(urllib.request, "_opener", None)
    if opener is None:
        return False
    if type(opener) is not urllib.request.OpenerDirector:
        return True
    handlers = getattr(opener, "handlers", None)
    if not isinstance(handlers, list):
        return True
    if not {type(h) for h in handlers}.issubset(_DEFAULT_OPENER_HANDLER_TYPES):
        return True
    for h in handlers:
        if isinstance(h, urllib.request.ProxyHandler):
            if dict(getattr(h, "proxies", {}) or {}) != dict(proxies):
                return True
    return False


def urllib_urlopen_overridden() -> bool:
    """True when tests/embedders monkeypatched ``urllib.request.urlopen``.

    Existing unit seams patch urllib directly.  Callers use this predicate to
    keep those seams authoritative while production traffic uses the pool.
    """
    return urllib.request.urlopen is not _ORIGINAL_URLOPEN


@dataclass
class _IdleConnection:
    conn: http.client.HTTPConnection
    idle_since: float
    ssl_key: int


class _OriginState:
    def __init__(self) -> None:
        self.idle: list[_IdleConnection] = []
        self.active = 0


class HTTPPool:
    """Bounded thread-safe pool keyed by ``(scheme, host, port)``."""

    def __init__(self, *, max_per_origin: int = MAX_CONNECTIONS_PER_ORIGIN,
                 idle_ttl: float = IDLE_TTL_SEC) -> None:
        self.max_per_origin = max(1, int(max_per_origin))
        self.idle_ttl = max(0.1, float(idle_ttl))
        self._cond = threading.Condition()
        self._origins: dict[tuple[str, str, int], _OriginState] = {}
        self._generation = 0

    @staticmethod
    def _origin(url: str) -> tuple[str, str, int, str]:
        parsed = urllib.parse.urlsplit(str(url or ""))
        scheme = parsed.scheme.lower()
        if scheme not in ("http", "https"):
            raise ValueError(f"unsupported URL scheme for pooled HTTP: {scheme!r}")
        host = parsed.hostname
        if not host:
            raise ValueError("pooled HTTP URL requires a host")
        try:
            port = parsed.port or (443 if scheme == "https" else 80)
        except ValueError as exc:
            raise ValueError(f"invalid pooled HTTP port in {url!r}") from exc
        target = parsed.path or "/"
        if parsed.query:
            target += "?" + parsed.query
        return scheme, host, int(port), target

    def _state(self, origin: tuple[str, str, int]) -> _OriginState:
        state = self._origins.get(origin)
        if state is None:
            state = _OriginState()
            self._origins[origin] = state
        return state

    def _make_connection(
        self,
        origin: tuple[str, str, int],
        *,
        timeout: float,
        ssl_context: ssl.SSLContext | None,
    ) -> http.client.HTTPConnection:
        scheme, host, port = origin
        if scheme == "https":
            return http.client.HTTPSConnection(
                host, port, timeout=float(timeout), context=ssl_context)
        return http.client.HTTPConnection(host, port, timeout=float(timeout))

    def _acquire(
        self,
        origin: tuple[str, str, int],
        *,
        timeout: float,
        ssl_context: ssl.SSLContext | None,
    ) -> tuple[http.client.HTTPConnection, bool, int, int]:
        ssl_key = id(ssl_context) if ssl_context is not None else 0
        now = time.monotonic()
        with self._cond:
            state = self._state(origin)
            while True:
                kept: list[_IdleConnection] = []
                reusable: _IdleConnection | None = None
                for row in state.idle:
                    expired = now - row.idle_since > self.idle_ttl
                    if expired or row.ssl_key != ssl_key:
                        try:
                            row.conn.close()
                        except Exception:  # noqa: BLE001
                            pass
                        continue
                    if reusable is None:
                        reusable = row
                    else:
                        kept.append(row)
                state.idle = kept
                if reusable is not None:
                    state.active += 1
                    return reusable.conn, True, ssl_key, self._generation
                if state.active < self.max_per_origin:
                    state.active += 1
                    return (self._make_connection(
                        origin, timeout=timeout, ssl_context=ssl_context),
                        False, ssl_key, self._generation)
                self._cond.wait(timeout=1.0)

    def _release(self, origin: tuple[str, str, int], conn: http.client.HTTPConnection,
                 ssl_key: int, generation: int, *, reusable: bool) -> None:
        with self._cond:
            state = self._state(origin)
            state.active = max(0, state.active - 1)
            if reusable and generation == self._generation:
                state.idle.append(_IdleConnection(conn, time.monotonic(), ssl_key))
                while len(state.idle) > self.max_per_origin:
                    old = state.idle.pop(0)
                    try:
                        old.conn.close()
                    except Exception:  # noqa: BLE001
                        pass
            else:
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass
            self._cond.notify()

    def request(
        self,
        method: str,
        url: str,
        *,
        headers: Mapping[str, str] | None = None,
        body: bytes | str | None = None,
        timeout: float = 15.0,
        ssl_context: ssl.SSLContext | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        """Perform one unary request and return ``(status, headers, body)``.

        A reused socket can be half-closed by the peer without the local TCP
        state knowing it.  For idempotent methods exactly one transparent
        retry is made on the documented stale-keep-alive failure set.  All
        other transport failures keep their original exception shape.
        """
        scheme, host, port, target = self._origin(url)
        origin = (scheme, host, port)
        verb = str(method or "GET").upper()
        payload: bytes | None
        if body is None:
            payload = None
        elif isinstance(body, bytes):
            payload = body
        else:
            payload = str(body).encode("utf-8")
        hdrs = {str(k): str(v) for k, v in dict(headers or {}).items()}
        can_retry = verb in _IDEMPOTENT_METHODS
        attempt = 0
        while True:
            conn, reused, ssl_key, generation = self._acquire(
                origin, timeout=timeout, ssl_context=ssl_context)
            try:
                conn.request(verb, target, body=payload, headers=hdrs)
                response = conn.getresponse()
                response_body = response.read()
                response_headers = {
                    str(k): str(v) for k, v in response.getheaders()}
                connection_close = any(
                    str(k).lower() == "connection" and "close" in str(v).lower()
                    for k, v in response.getheaders())
                reusable = not response.will_close and not connection_close
                status = int(response.status)
                self._release(origin, conn, ssl_key, generation, reusable=reusable)
                return status, response_headers, response_body
            except _STALE_KEEPALIVE_ERRORS:
                self._release(origin, conn, ssl_key, generation, reusable=False)
                if not (reused and can_retry and attempt == 0):
                    raise
                attempt += 1
            except BaseException:
                self._release(origin, conn, ssl_key, generation, reusable=False)
                raise

    def close_all(self) -> None:
        """Close every idle pooled connection; active sockets close on release."""
        with self._cond:
            self._generation += 1
            states = list(self._origins.values())
            self._origins.clear()
            for state in states:
                for row in state.idle:
                    try:
                        row.conn.close()
                    except Exception:  # noqa: BLE001
                        pass
                state.idle.clear()
            self._cond.notify_all()




class _PrebufferedErrorBody(io.BytesIO):
    """BytesIO whose close is a no-op for pre-buffered HTTP error bodies.

    ``urllib.error.HTTPError`` inherits urllib's temporary-file wrapper and
    emits ResourceWarning at GC unless its wrapper is closed.  The pooled lane
    has already read the body off the socket, so there is no OS resource left
    to release; closing the wrapper immediately is correct, while the bytes
    must remain readable for urllib callers.
    """

    def close(self) -> None:  # intentionally keeps the in-memory bytes readable
        pass


def _closed_http_error(url: str, status: int, headers: dict[str, str], body: bytes) -> urllib.error.HTTPError:
    exc = urllib.error.HTTPError(
        url, status, f"HTTP Error {status}", headers, _PrebufferedErrorBody(body))
    exc.close()
    return exc


class UnaryHTTPResponse:
    """Response-shaped fully-buffered pooled HTTP result."""

    def __init__(self, status: int, headers: dict[str, str], body: bytes):
        self.status = status
        self.headers = headers
        self._body = io.BytesIO(body)

    def read(self, size: int = -1) -> bytes:
        return self._body.read(size)

    def close(self) -> None:
        self._body.close()


def urllib_transport_needs_legacy_path(url: str) -> bool:
    """True when urllib owns semantics the raw socket pool must not bypass.

    ``http.client`` speaks origin HTTP only.  A configured proxy (unless the
    host is explicitly bypassed) or a process-installed urllib opener can
    carry proxy auth, custom TLS, cookies, or embedder policy; those requests
    intentionally keep the classic urllib transport instead of being "pooled"
    into a direct connection with different behavior.
    """
    try:
        proxies = urllib.request.getproxies()
        if _has_custom_installed_opener(proxies):
            return True
        parsed = urllib.parse.urlsplit(str(url or ""))
        host = parsed.hostname or ""
        if not host:
            return False
        if not proxies:
            return False
        if urllib.request.proxy_bypass(host):
            return False
        scheme = parsed.scheme.lower()
        return bool(proxies.get(scheme) or proxies.get("all"))
    except Exception:  # noqa: BLE001 - proxy discovery failure must not change behavior
        return True


def urlopen_unary(req: urllib.request.Request, timeout: float):
    """Pooled unary equivalent of ``urllib.request.urlopen``.

    The compatibility contract is intentional: monkeypatched urllib seams win;
    successful statuses return a response-like object; 4xx/5xx statuses raise
    genuine ``urllib.error.HTTPError`` instances with the complete body still
    readable exactly once.  Redirects are delegated to urllib's mature handler; pooled
    reuse is for the hot same-origin unary hops.
    """
    if urllib_urlopen_overridden() or urllib_transport_needs_legacy_path(req.full_url):
        return urllib.request.urlopen(req, timeout=timeout)
    try:
        status, headers, body = request(
            req.get_method(), req.full_url,
            headers=dict(req.headers), body=req.data,
            timeout=float(timeout))
    except (http.client.HTTPException, OSError, TimeoutError) as exc:
        raise urllib.error.URLError(exc) from exc
    if 300 <= status < 400 and str(headers.get("Location") or headers.get("location") or ""):
        # Redirect handling is intentionally delegated to urllib's mature
        # implementation. Redirects are cold edges on these API lanes; pooling
        # resumes for the final unary destination on subsequent direct calls.
        return _ORIGINAL_URLOPEN(req, timeout=timeout)
    if status >= 400:
        raise _closed_http_error(req.full_url, status, headers, body)
    return UnaryHTTPResponse(status, headers, body)


POOL = HTTPPool()


def request(
    method: str,
    url: str,
    *,
    headers: Mapping[str, str] | None = None,
    body: bytes | str | None = None,
    timeout: float = 15.0,
    ssl_context: ssl.SSLContext | None = None,
) -> tuple[int, dict[str, str], bytes]:
    return POOL.request(
        method, url, headers=headers, body=body, timeout=timeout,
        ssl_context=ssl_context)


def close_all() -> None:
    POOL.close_all()

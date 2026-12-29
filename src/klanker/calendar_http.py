"""``/caldav/``: the calendar of the person this server belongs to, for their
phone and other programs. ``agents_calendar.outside`` decides who gets in, with
a password or a link the person made in the calendar window."""
from __future__ import annotations

import urllib.parse
from typing import Any

_MAX_BODY = 2_000_000


def _answer(h: Any, status: int, headers: dict[str, str] | None = None, body: bytes = b"") -> bool:
    h.send_response(status)
    for name, value in (headers or {}).items():
        h.send_header(name, value)
    h.send_header("Content-Length", str(len(body)))
    h.end_headers()
    if h.command != "HEAD":
        h.wfile.write(body)
    return True


def handle(h: Any) -> bool:
    """Answer the request if it is one for the calendar."""
    path = urllib.parse.urlsplit(h.path).path
    first_look = path in ("/", "/.well-known/caldav") and h.command == "PROPFIND"
    if not (first_look or path.rstrip("/") in ("/.well-known/caldav", "/caldav") or path.startswith("/caldav/")):
        return False
    try:
        length = int(h.headers.get("Content-Length") or 0)
    except ValueError:
        length = -1
    if h.headers.get("Transfer-Encoding") or not 0 <= length <= _MAX_BODY:
        h.close_connection = True  # what follows is the body nobody read
        return _answer(h, 413 if length > _MAX_BODY else 411, {"Connection": "close"})
    body = h.rfile.read(length) if length else b""
    if not path.startswith("/caldav/"):
        return _answer(h, 301, {"Location": "/caldav/"})
    try:
        from agents_calendar import outside
        from agents_workspace import Host

        from .kernel.plugin_home import person
    except ImportError:
        return _answer(h, 404)
    home = person(Host.from_env())
    if home is None:
        return _answer(h, 404)
    status, headers, out = outside.serve(home.base, h.command, path, dict(h.headers.items()), body)
    return _answer(h, status, headers, out)

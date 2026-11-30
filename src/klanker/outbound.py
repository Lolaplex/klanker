"""Outbound HTTP identity for klanker management calls (klanker#183).

Stdlib ``urllib`` defaults to ``Python-urllib/x.y`` — bot-filtering
edge proxies (Cloudflare Error 1010) answer that with a bare ``403``,
which previously killed every hub management call while the SSE channel
(``agents-relay/device`` UA) stayed connected. Every outbound
``urllib.request.Request`` in this package carries the klanker UA.
"""
from __future__ import annotations

import klanker as _klanker


def user_agent() -> str:
    return f"klanker/{_klanker.__version__}"


def outbound_headers() -> dict:
    return {"User-Agent": user_agent()}

---
name: perf-l1-pooled-http-client
area: relay
needs: []
accept: ".venv/bin/python -m pytest -q -W default tests/test_perf_layer1.py"
surface: relay
status: landed
evidence: M
provenance: klanker@1e8bbe0
---

# perf-l1-pooled-http-client

Hub↔spoke RPC hops (`remote_dispatch.py`, `blobfetch.py`, `agents-relay/channel_client.py`) open fresh TCP+TLS connections via bare `urllib.request.urlopen()` on every request, multiplying WAN RTT + TLS handshake overhead across concurrent management and sync calls.

## Acceptance

1. Add a stdlib thread-safe persistent HTTP/1.1 Keep-Alive connection pool (`http.client.HTTPConnection` / `HTTPSConnection` per `(scheme, host, port)` with idle TTL, bounded pool size, and automatic stale-socket retry on `RemoteDisconnected`/`BadStatusLine`).
2. Wire pooled transport into `remote_dispatch.py`, `blobfetch.py`, and `agents-relay/channel_client.py` (preserving all existing timeouts, headers, TLS verification, and error envelopes).
3. Unit tests prove connection reuse across consecutive requests to the same origin and clean retry on server-closed idle sockets.

## Notes

- Part of 15× Speedup Layer 1 (`perf-l1-*`). Stdlib-only — zero new external runtime dependencies.

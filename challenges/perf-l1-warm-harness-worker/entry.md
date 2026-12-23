---
name: perf-l1-warm-harness-worker
area: brain
needs: []
accept: ".venv/bin/python -m pytest -q -W default tests/test_perf_layer1.py"
surface: daemon
status: landed
evidence: M
provenance: klanker@1e8bbe0
---

# perf-l1-warm-harness-worker

Spawning a fresh Python subprocess per interactive turn (`nucleus.py` → `klanker.turn`) incurs 420–720ms of pure Python module import overhead (`import klanker`: 419.5ms, `import agents_store`: 459.4ms, measured on macOS `klanker@1e8bbe0`) before a single byte reaches the LLM API.

## Acceptance

1. Add an optional warm persistent turn worker / pre-imported runner reuse seam in `nucleus.py` / `turn.py` (bounded idle TTL, clean teardown on shutdown, fail-safe fallback to classic subprocess on crash or incompatible env/workdir).
2. Regression tests verify identical turn contract, clean env/workspace isolation, crash recovery, and measurable dispatch latency reduction on warm turns.

## Notes

- Part of 15× Speedup Layer 1 (`perf-l1-*`).

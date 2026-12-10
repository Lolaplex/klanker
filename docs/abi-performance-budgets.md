# abi/v1 performance budgets (Wave A6)

Measured with `py -3.11 scripts/abi-perf-probe.py --json` on the Wave A6
working tree. The probe uses a temporary host root, loopback-only real
served graft (`agents_relay.serve_http` + `klanker.mgmt` handler) and the
real in-proc `Kernel` with its `ScriptedTurnProvider`. No user host data
or checkout paths are part of the measurement.

Budgets below are **proposed** targets for maintainer sign-off; the
measured column is the current truth on this host. Anything the probe
cannot measure in this environment says `unmeasured` with the reason —
nothing is interpolated.

## Environment

- OS: Windows-10-10.0.19045-SP0
- Python: 3.11.9
- Commit: `6a4f900` (plus the uncommitted Wave A6 working tree)

## Results

| Surface | Metric | Budget | Measured |
| --- | --- | ---: | ---: |
| Stream overhead | `baseline` frame | — | 101 B |
| | `delta` frames (scripted token turn) | — | 208 B, 204 B |
| | `terminal` frame | — | 219 B |
| | resubscribe re-baseline (real kernel, expired cursor) | ≤ 1 s | 0.051 ms / 246 B |
| Kernel dispatch | `capability.invoke` in-proc, N=1000 (`test.echo`) | median ≤ 5 ms, p99 ≤ 25 ms | median 0.653 ms, p99 1.101 ms |
| `workshop.snapshot` | 10 ws × 20 host-rpc devices, N=50 | median ≤ 250 ms, p99 ≤ 500 ms | median 32.6 ms, p99 39.4 ms (result 26,518 B) |
| Host-RPC heartbeat | last-heartbeat → `missing` (probe windows 40/160 ms) | ≈ miss window + sweep tick | 265 ms (measured mechanism) |
| | production constants | — | 45,000 ms miss window + ~3,750 ms sweep ≈ 48–49 s, by construction |

## Notes

- **Stream overhead.** Frame sizes are the serialized `data: …\n\n`
  bodies the kernel's subscription emits — baseline 101 B, two token
  deltas ≈205 B each, terminal 219 B for one scripted turn. Re-baseline
  on resubscribe is a single 246 B frame in ~0.05 ms in-proc. The
  mid-stream gap→replace path is fault-injection-only
  (reference-oracle `fault: gap`) and is pinned by
  `tests/abi/transcripts/stream-gap-replace.jsonl` — declared, not
  re-measured here.
- **Heartbeat → missing.** Detection latency is a spec'd constant, not
  an ambient timeout: `last_heartbeat + heartbeat_miss_ms` (45,000 ms)
  surfaced on the next sweep tick (`max(250 ms, interval/4)` ≈ 3.75 s),
  i.e. ~48–49 s in production. The measured row runs the same mechanism
  at 40/160 ms probe windows and lands at 265 ms ≈ miss + one tick,
  confirming the mechanism is `miss_window + sweep` and nothing else.
- **`workshop.snapshot`.** 32.6 ms median at a realistic multi-ws,
  multi-device shape (10 workspaces × 20 attached host-rpc devices,
  8 map objects each, 26.5 KB result). The cost is dominated by
  per-workspace `store.db` map reads — scales linearly with workspace
  count.
- **`capability.invoke`.** 0.65 ms median / 1.10 ms p99 in-proc
  through the full dispatch path (envelope validation → grants →
  capability resolution → provider). The proposed budget leaves ~4×
  headroom over the measured median and ~20× over p99.

## Reproduce

```bash
py -3.11 scripts/abi-perf-probe.py          # human-readable
py -3.11 scripts/abi-perf-probe.py --json   # machine-readable
```

The probe never writes to the real host root: it sets `AGENTS_HOST_DIR`
to a `TemporaryDirectory` before constructing `Host`/`Kernel`/serve,
and restores the env on exit.

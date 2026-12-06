# Startup baseline

Measured with `python scripts/bench-startup.py --json` on 2026-12-06. The benchmark uses a temporary host root, loopback-only `klanker serve --no-auth --no-telegram`, and the production web build present in `apps/web/dist` at measurement time. No user host data or checkout paths are part of the measurement.

## Environment

- OS: Windows-10-10.0.26300-SP0
- Python: 3.10.6
- Commit: `33ccb76e7e94acdfdd7e80f7ac75282675d461c9` (plus the Wave 30 working-tree changes being benchmarked)

## Results

| Metric | Cold | Warm |
| --- | ---: | ---: |
| serve time to first `/health` | 561.608 ms | 551.190 ms |
| serve time to `ready: true` | 561.608 ms | 551.190 ms |
| warming observed before ready | no | no |

The cold/warm delta is intentionally small on this host: workspace creation is cheap, while module import and process spawn dominate the measurement. The first health poll already observed `ready: true`; background init finished within the first 50 ms polling interval after the HTTP server began accepting. The warming contract is still exercised by unit tests and remains visible whenever sync, ticker, relay post-bind, or persona setup outlives that interval.

## Import graph

- Lazy CLI import probe: 142 modules
- Cumulative import time for `klanker.__main__`: 87.328 ms
- Import probe wall time: 179.280 ms

## Web bundle

- Entry chunk: `index-C5I-WPMw.js` — 495,965 bytes
- JavaScript files: 7
- Total JavaScript: 1,614,326 bytes

Largest chunks:

| Chunk | Bytes |
| --- | ---: |
| `index-C5I-WPMw.js` | 495,965 |
| `workbench-DVlj7cvR.js` | 345,854 |
| `markdown-6CZ3D1Wl.js` | 275,549 |
| `katex-C-3PA9CP.js` | 268,450 |
| `vendor-react-Rcj762U2.js` | 223,667 |
| `MarkdownRenderer-Dkrv5tQS.js` | 3,035 |
| `KbDebugOverlay-Csv9vqMQ.js` | 1,806 |

## Reproduce

```bash
python scripts/bench-startup.py
python scripts/bench-startup.py --json
```

The script exits non-zero when the temporary serve does not bind `/health` or reach `ready: true` within its timeout.

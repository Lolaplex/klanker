---
kind: object
name: run-lease
repos: [klanker, agents-relay, agents-workspace]
anchors:
  - klanker:src/klanker/remote_dispatch.py:turn_lease_guard
  - klanker:src/klanker/remote_dispatch.py:turn_lease_release
  - klanker:src/klanker/remote_dispatch.py:_lease_session_key
  - klanker:src/klanker/warm_worker.py:WarmWorkerPool
  - klanker:src/klanker/warm_worker.py:execute_turn
  - agents-relay:src/agents_relay/leases.py:LeaseBook
  - agents-relay:src/agents_relay/leases.py:hub_leases
---
# Run Lease

A run lease is the ephemeral execution-host lock that prevents concurrent turns for the same logical lane. It is deliberately not a datom: heartbeats would explode the append-only log and LWW cannot express expiry.

## Source of Truth

- Relay `LeaseBook` owns in-memory slots keyed by `(ws, session)`, TTL expiry, and monotonically increasing fence tokens.
- Klanker canonicalizes actor-known execution lanes as `uidlease:<uid>` so one user does not run overlapping continuum sessions; legacy anonymous lanes keep their session key.
- `workspace.json` `execution.lease_sec` chooses the TTL within the validated range; the default is 45 seconds.
- Only the fence high-water mark persists across hub restart. Live leases die with the hub and holders re-acquire.

## Writers & Readers

- `turn_lease_guard` acquires on the executor before a turn, renews roughly every `lease_sec // 3`, and returns a uniform `lease_held` conflict with holder/run id on contention.
- `turn_lease_release` and `run_done_release` drop the lease and publish run-boundary control signals.
- A spoke posts `/v1/hub/lease`; when the hub is unreachable it falls back to a local lockfile in `<ws>/run/`, never to running twice.
- `WarmWorkerPool` keeps bounded pre-imported Python workers resident and `execute_turn` frames one turn per request, resetting per-process harness latches between logical turns.

## Invariants

- One live run per lease key. Expiry, not deletion, is the crash recovery mechanism.
- Fencing is monotonic so a stale holder can be distinguished from the current owner.
- Acquire/release emits lease events outside the lease mutex; slow subscribers never block execution control.
- Warm workers are an optimization inside serve or explicit opt-in. Protocol, liveness, or test-seam uncertainty falls back to the classic one-shot subprocess.
- Lease state is host/hub runtime state and never crosses the op log.

## What Breaks If Changed

Persisting heartbeats as datoms creates unbounded write amplification and still cannot represent expiry correctly. Removing uid-wide keys lets one actor execute conflicting turns across sessions. Treating warm-worker state as a fresh process leaks session-gate bindings or provider caches across unrelated turns.

Next: [turn dispatch](../processes/turn-dispatch.md), [live stream](../processes/live-stream.md), [workspace](workspace.md).

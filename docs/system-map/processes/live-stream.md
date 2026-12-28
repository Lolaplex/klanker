---
kind: process
name: live-stream
repos: [klanker, agents-relay, agents-traces, agents-store]
anchors:
  - klanker:src/klanker/remote_dispatch.py:turn_lease_release
  - klanker:src/klanker/remote_dispatch.py:run_done_release
  - klanker:src/klanker/wssync.py:publish_run_control
  - klanker:apps/web/src/hooks/useRelayEvents.ts:useRelayEvents
  - klanker:apps/web/src/turnStream.ts:runResumableTurn
  - klanker:apps/web/src/chatSync.ts:mergeMessages
  - agents-relay:src/agents_relay/events.py:EventBus
  - agents-relay:src/agents_relay/run_supervisor.py:RunSupervisor
---
# Live Stream

Live streaming gives every device the same view of an active run without putting ephemeral deltas into the op log. Durable truth remains traces/store projections; control signals and SSE are volatile visibility lanes.

## Source of Truth

- Relay `EventBus` owns monotonic in-memory SSE sequence numbers, a 512-event replay ring, workspace filtering, heartbeat framing, and `after=`/`Last-Event-ID` resume.
- `run.started` and `run.done` are edge signals emitted by run supervision and replicated best-effort over hub channels as `run.control` op envelopes.
- Turn deltas come from the active run stream. Durable transcript reconciliation comes from trace events projected into `msg:*`/`session:*` rows and exposed by server session detail.
- `mergeMessages` is server-authoritative: local browser storage is a per-device cache, and only explicit pending/streaming rows survive reconciliation.

## Sequence

1. Lease acquisition succeeds and the executor publishes `run.started` with workspace, session, run id, host id, and timestamp.
2. The local relay bus emits immediately. `publish_run_control` also forwards the control payload through hub channels to other workspace members without entering the durable datom log.
3. A remote client receives `run.started`, invalidates/probes the active run, and attaches to `/v1/runs/stream` or the relevant remote stream route.
4. `runResumableTurn` consumes stdout/stderr/progress frames, preserves checkpoint and compaction telemetry, and reattaches after transport loss instead of declaring the turn dead immediately. A stopped turn ends with a `run_canceled` frame, and before each reattach the client asks whether the run still exists; it never reattaches to a finished one.
5. The app-level `useRelayEvents` client records monotonic SSE ids. On reconnect it sends `after=<cursor>` and dedupes replay overlap without trusting reset sequence numbers blindly.
6. Trace writes wake sync projection. Chat messages reach peers only as `msg:*` rows in the op log; the trace event lane carries tool calls, other events, room messages and messages whose long body was spilled to a blob, never plain workspace chat messages.
7. `mergeMessages` overlays local in-flight bubbles on the server transcript, drops accepted duplicates, carries client-only latency/token metadata onto replacement rows, and removes stale non-pending cache rows.
8. Turn completion releases the lease and publishes `run.done`; clients stop streaming, revalidate session detail, and converge on the durable transcript.

## Invariants

- Control signals never carry message bodies and never become durable facts.
- SSE ids are resume cursors within one relay process, not global truth. Replay overlap is deduped; missed durable data is healed through sync, not SSE.
- A visible lease means another device can attach to that chat or wait, but not start a competing run in it.
- Server transcript state wins over localStorage. A stale laptop cannot resurrect divergent messages.
- Only `message`, `tool_call` and `file_edit` rows decide whether a turn is still open; bookkeeping rows such as `route.decided` land after the answer and must not reopen it.
- Stream failure is distinct from turn failure; reattach/reconcile decides before showing an error.

## What Breaks If Changed

Writing deltas to the op log amplifies immutable traffic and leaks ephemeral noise into durable history. Dropping resume cursors makes every network blip lose invalidations. Letting local cache compete with server history forks the transcript across devices. Treating `run.done` as proof of successful output confuses transport control with model result truth.

Next: [turn dispatch](turn-dispatch.md), [run lease](../objects/run-lease.md), [blob lane](../objects/blob.md).

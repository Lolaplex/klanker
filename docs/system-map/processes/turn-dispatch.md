---
kind: process
name: turn-dispatch
repos: [klanker, agents-harness, agents-relay, agents-workspace]
anchors:
  - klanker:apps/web/src/hostPicker.ts:hostBinding
  - klanker:apps/web/src/hostPicker.ts:effectiveHost
  - klanker:apps/web/src/turnStream.ts:runResumableTurn
  - klanker:src/klanker/session.py:bind_session
  - klanker:src/klanker/remote_dispatch.py:remote_turn_dispatch
  - klanker:src/klanker/remote_dispatch.py:turn_lease_guard
  - klanker:src/klanker/warm_worker.py:execute_turn
  - klanker:src/klanker/interrupted_turns.py:recover_on_boot
  - klanker:src/klanker/fork.py:branch_diverged
  - agents-harness:runner/delegate.py:spawn
  - agents-harness:runner/personas.py:list_personas
  - agents-relay:src/agents_relay/run_supervisor.py:RunSupervisor
---
# Turn Dispatch

Turn dispatch chooses the execution host for a prompt, forwards only to the authoritative bound host, serializes execution with a lease, then streams trace/progress back to the caller.

## Source of Truth

- `session:host` names the one machine that owns a chat. The first turn claims it under the lease (`_claim_session`). A chat from before that has a derived owner: the machine that projected its last message, if it is one of the owner's own. Workspaces shared with other people have no chat owner; the actor's device decides there. `KLANKER_CHAT_OWNER=0` turns claims and derived owners off.
- `_fleet_route` maps a `host_id` or a replaced pairing to the machine's current device id.
- `hostPicker.ts` derives UI-visible host rows, lease holders, binding text, and the effective host from server host payloads.
- `remote_dispatch.py` owns fail-loud forwarding, hop caps, signed dispatch envelopes, actor locality, and lease integration.
- The harness owns the turn loop and session gate; klanker owns process/worker launch and relay owns HTTP/stream surfaces.

## Sequence

1. The composer submits a prompt with workspace, session, persona/provider choices, and actor context.
2. Host selection uses the explicit binding first, then the derived owner, then the workspace default host. Reads never follow the derived owner. The UI never invents a host independent of server rows.
3. If the session is new or owned here, the current serve process executes. If `session:host` names another device, dispatch forwards hub-side through channel RPC or spoke-side through the authenticated `/v1/remote/<id>/...` proxy.
4. `X-Klanker-Hop` increments per forwarding hop and refuses loops at the cap. Signed dispatch headers bind caller, action, payload digest, expiry, and nonce.
5. Actor-bound shared-workspace turns obey execution locality: if the actor plane lives on another online device, the request routes there; if offline, the failure is explicit.
6. Before execution, `turn_lease_guard` acquires the canonical lease key (`uidlease:<uid>` when identity is known). A conflict returns holder/run coordinates for attach rather than starting a second run.
7. The first host-local tool fires the harness session gate. It confirms the owner and, for a turn that starts in a git checkout, adds the session branch and worktree.
8. Execution uses a warm worker when enabled, otherwise the classic one-shot turn subprocess. stdout/stderr frames become the live turn stream and durable trace events.
9. Completion releases the lease, wakes sync projection, publishes `run.done`, and lets waiting clients reconcile the server transcript.
10. A turn that ends without an answer (stopped, failed, serve gone) is closed by `interrupted_turns`: the streamed part becomes an assistant row marked `interrupted`. After a crash or restart the next boot records it and lets a turn younger than 30 minutes continue once; a turn the user stopped is never continued.
11. A turn may start others (`persona.ask`, `specialist.delegate`). They inherit provider, model and reasoning of the starting turn through `AGENTS_TURN_*`. Specialists are found on disk and as synced `persona:*` rows, so one made on another device answers here too.

12. When a synced `session:host` names a new owner, the losing device settles it on its next sync tick (`WsSync.settle_takeovers`). Messages it wrote after the takeover move into a chat of their own (`fork.py:branch_diverged`), after a turn that still runs there has ended. Pending ones are kept on disk per peer, so a restart does not lose them. What it wrote before the takeover stays in the chat, because it owned the chat then.

## Invariants

- A chat has one history. Work done in parallel on a replaced owner becomes a branch, never an interleaved transcript and never lost.
- A bound but unreachable host is `503 host_offline` or `409 wip_unpushed`, never silent local execution.
- Takeover happens only through an explicit host switch, not inference. A refused prompt offers it in the chat ("Continue here"), which posts `host: "self"`.
- Forwarded caller role and actor tuples narrow authority; crossing a hub can never widen a guest into host execution.
- Host-local tools never run before the pre-exec session bind succeeds.
- Every accepted prompt ends with exactly one assistant row, full or marked `interrupted`.
- Hop and nonce controls are security rails, not optional telemetry.

## What Breaks If Changed

Falling back local makes two machines mutate divergent session worktrees. Skipping lease acquisition permits overlapping writes and duplicated side effects. Trusting client-supplied actor or role claims leaks private planes and guest execution authority. Treating warm workers as independent processes without resetting harness latches breaks binding correctness.

Next: [run lease](../objects/run-lease.md), [live stream](live-stream.md), [machine identity](../objects/machine.md).

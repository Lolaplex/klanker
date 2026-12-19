# Progress Animation State Machine (klanker#177)

Plan for the desktop/web shell progress animation. The machine itself is
`apps/web/src/activity/progressMachine.ts` — pure, zero dependencies, fully
tested. This doc is the concise implementation contract.

## States

```
idle ──connect──> connecting ──connected──> idle
idle ──turn-start──> thinking
thinking ──tool-start──> tool-running ──tool-end──> thinking
thinking ──delta──> streaming
tool-running ──delta──> streaming
{thinking, tool-running, streaming} ──approval-requested──> waiting-approval
waiting-approval ──approval-resolved──> thinking
any busy state ──fail──> error
any busy state ──finish──> done
{error, done} ──reset──> idle        (or turn-start/connect to restart)
```

Invalid events are dropped (the machine returns the same state) — the
animation can never enter a contradictory visual.

## Rendering contract

`frameSpecFor(state)` returns `{sprite, frames, loop, speed}`:

- **Looping busy states** (`connecting`, `thinking`, `tool-running`,
  `streaming`, `waiting-approval`) loop their segment continuously.
  `tool-running` plays at 1.4x so tool activity reads as more urgent than
  plain thinking; `waiting-approval` plays at 0.6x — a slower, attention-
  requesting pulse.
- **Terminal states** (`error`, `done`) play once and hold the last frame.
  The shell, not the machine, decides when to fire `reset`.
- Sprite sheet layout: one row per state in `PROGRESS_STATES` order,
  48x48 cells. A Lottie build uses the same segment names
  (`progress/<state>`) as layer markers.

## Wiring plan

1. The desktop shell (Tauri) and web shell feed existing turn-stream events
   into `transitionProgress` — the mapping is already canonical:
   `run.started`→`turn-start`, tool frames→`tool-start`/`tool-end`,
   text deltas→`delta`, approvals→`approval-requested`/`approval-resolved`,
   `run.done`→`finish` or `fail`.
2. The renderer reads `frameSpecFor` each time the state changes and swaps
   the sprite segment — no animation logic lives outside the machine.
3. `done`/`error` hold until the next user action fires `reset` (or a new
   turn fires `turn-start` directly — both are valid transitions).

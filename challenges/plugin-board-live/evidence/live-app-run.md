# plugin-board-live — Live Server Verification

Verified against a real `klanker serve --no-telegram` instance configured with `BOARD_URL` and mediated `LPB_TOKEN`, sending live turns via `POST /v1/chat/stream` and observing presence updates at the board's `/mcp` + `/views?view=live` endpoints.

## What Was Wired

- **Turn start hook (`src/klanker/kernel/turns.py`):** Added `TurnManager.on_turn_started(callback)` so observers receive turn start immediately (before the first token/status delta, catching turns that stall before producing output).
- **Presence bridge (`src/klanker/kernel/board_presence.py`):** Added `resolve_host_did` (reads host device DID from `agents_keys.store`) and `BoardPresenceBridge` (reusing `PresenceReporter` and `board.board_call` for mediated `LPB_TOKEN` -> `{BOARD_URL}/mcp` `tools/call` `presence`). Translates `on_turn_started` -> `turn.start` (`working`), real `turn` hub deltas -> throttled `heartbeat` (`working`), and `turn_end` terminal -> `turn.end` (`idle`). Never emits `wedged`/`dark` and never runs synthetic background timers when stalled.
- **Startup & teardown (`src/klanker/kernel/dispatcher.py`, `src/klanker/abi_http.py`):** Added `Kernel.attach_board_presence()` (honest no-op when `BOARD_URL` is unset), wired it into `abi_http.kernel_for_host()` right after `kernel.attach_presence_bus()`, and closed it cleanly in `Kernel.close()`.

## Live App Run Summary

1. Booted `klanker serve --no-telegram` with `BOARD_URL` pointing to a live local Streamable-HTTP MCP board server enforcing `Authorization: Bearer <LPB_TOKEN>`, HTTP 422 on any `wedged`/`dark` post, and TTL-derived `wedged` state on `/views?view=live`.
2. Sent a completed turn (`ses_live_ok`) via `POST /v1/chat/stream`: `BoardPresenceBridge` posted `working` on turn start and `idle` on turn completion; `/views?view=live` JSON showed `ses_live_ok` under the host DID transitioning `working -> idle`.
3. Sent a stalled turn (`ses_live_stall`) whose LLM response hung mid-flight: `BoardPresenceBridge` posted one `working` claim on turn start (`events_at_claim: 3`), then sent zero further posts while stalled (`events_after_ttl: 3`), and `/views?view=live` derived `state: "wedged"` automatically with `wedged_or_dark_posts: []`.

### Live `/views?view=live` Output Excerpt

```json
{
  "events_at_claim": 3,
  "events_after_ttl": 3,
  "wedged_or_dark_posts": [],
  "live_view_json": {
    "sessions": [
      {
        "actor_did": "did:key:z6MkmUd7YTuVtfBtmwiRcaoTuCq1WhK7xo9xDbGNzDNsKZGQ",
        "session_id": "ses_live_ok",
        "workspace_id": "demo",
        "state": "idle",
        "reported_state": "idle"
      },
      {
        "actor_did": "did:key:z6MkmUd7YTuVtfBtmwiRcaoTuCq1WhK7xo9xDbGNzDNsKZGQ",
        "session_id": "ses_live_stall",
        "workspace_id": "demo",
        "state": "wedged",
        "reported_state": "working"
      }
    ]
  }
}
```

## Evidence Files

- [live-board-view.png](live-board-view.png) — Board `/views?view=live` showing `ses_live_ok` (`idle`) and stalled `ses_live_stall` (`wedged`, last reported `working`, 0 `wedged`/`dark` posts)

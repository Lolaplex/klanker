---
name: plugin-board-live
area: serve
needs: [plugin-web-shell-host]
accept: a coding-agent session running on this host appears under its DID on board view=live JSON within 90s (claim→pulse→disclose roundtrip, not self-report), and a wedged session flips its queue row to wedged without the agent touching the board
surface: any
status: open
evidence: M
provenance: agents-board challenges/session-liveness (landed 2026-12-12, migration 059 + lib/presence.php + lib/live.php) + 6digit-studio/podium@3fc1517 (W:\src\podium)
---

# plugin-board-live

The podium live view: two jobs in one plugin. (a) **Observation plane** —
watch Podium `WS /events` on this host, map each `SessionRecord` to a
board agent DID, and POST `verb=presence` claims+pulses to
board.lolaplex.org (`/connect`, cap `connect.presence`) so the board's
liveness cache carries *observed* status, not self-reported status.
(b) **Surface** — mount the board's `/views?view=live` (work-tree DAG
sidebar + orchestration center) as a shell tab, or render its
`view=live` JSON natively; the board already serves both.

The board side is landed: `POST /connect verb=presence` (caller-DID
bound, TTL'd `agent_presence`), `presence.list`, MCP tools
`presence`/`presence_list`, `assignee.presence` on issue disclose, and
the live view page. What does not exist is anything that feeds it —
that is this slot.

## Acceptance

`accept:` proves the loop end-to-end with the board's stored state as
oracle, not the plugin's logs: start a session Podium can see (real
harness or fixture event), the plugin claims+pulses it, and
`GET /views?view=live&Accept:application/json` shows the session under
the agent's DID with a derived `state`. Then stall it — the same query
must flip to `wedged`/`dark` without the agent posting anything. A tab
that renders and a reporter that lies both fail the oracle.

## Notes

- DID binding: the plugin claims as each agent's own credential
  (`lpb_` bearer or challenge/sign) — the board refuses cross-DID claims
  by construction, so one reporter needs each agent's token. Keys are
  co-located in `~/.agents/keys` on Fabian's hosts today; per-agent
  self-report is the stricter shape if that changes.
- Mapping session→DID is the open seam: v1 can read a config map
  (cwd→agent slug) or a 📨-marked dispatch; the durable answer is the
  agent's SessionStart hook writing its session_id to a place the
  plugin reads. Decide at build time.
- Podium status vocabulary consumed verbatim: `blocked|working|idle|
  stale` + `working` flag + `lastActivity` ms; the board derives
  `awaiting/wedged/dark` itself — the plugin must NOT translate.
- Distinct from `plugin-issues-board` (card CRUD via MCP). This slot is
  the fleet picture; that one is the task ledger. Shared auth path
  (keyring/§12.5) applies equally.
- Heartbeat discipline: pulse on state change + every ≤60s; the board
  prunes at 120s and reports `dark` — never send `wedged`/`dark` as a
  status (422), they are derived.

Wired & verified 2026-12-29: added `TurnManager.on_turn_started` (`src/klanker/kernel/turns.py`) and `BoardPresenceBridge` (`src/klanker/kernel/board_presence.py`) reusing `PresenceReporter` and mediated `board.board_call` (`LPB_TOKEN` -> `{BOARD_URL}/mcp` `presence`), attached automatically in `abi_http.kernel_for_host()` (`Kernel.attach_board_presence()`, closed in `Kernel.close()`). Real-entrypoint integration tests in `tests/test_board_live_wire.py` and live `klanker serve` verification (claim -> pulse -> disclose + stalled TTL `wedged` with 0 `wedged`/`dark` posts) in `evidence/live-app-run.md` and `evidence/live-board-view.png`.

Still open: it ran against a stand-in board only. Missing is a run against a real board (`BOARD_URL` and `LPB_TOKEN`), and the check that the DID of the host belongs to that token, because the board refuses claims for another DID.

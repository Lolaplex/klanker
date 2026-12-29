# disposition — agents-board open cards

The board is no longer the place for open work — the challenges are. One
row per open card of the agents-board project; decisions made for
klanker's own missions, per the entry's guidance.

| card | decision | reason |
|---|---|---|
| #21 identity layer and sign-in for external apps | spin-out | board-product feature; belongs to the board's own repository if the product continues — klanker already has its own passkey/pairing identity plane and does not need it |
| #23 graph checks for plans | dropped | klanker tracks work as challenges with `needs:` frontmatter; a separate plan-graph checker duplicates what `scripts/board.sh` already enforces |
| #27 missing write verbs over MCP | done | partly shipped per the entry; remaining write surface is covered by the relay/store datom layer, not the board |
| #28 claim lease for ready tasks | taken-over | useful for klanker's own missions (parallel workers must not double-claim); promoted to its own challenge entry |
| #29 presence on a card | dropped | presence already exists in the Meet surface; card-level presence is board-product scope |
| #30 skill for swarms | dropped | superseded by the devin-swe-workers delegation workflow already in use; no board dependency needed |
| #31 typed hold for a person | taken-over | klanker missions need a human-wait state distinct from agent-wait; promoted to its own challenge entry |
| #32 trust level of authors | taken-over | multi-host sync and guest shares need author trust grading; promoted to its own challenge entry |
| #33 broken prerequisites and phase labels | done | challenge entries already carry `needs:` and status lifecycles; `scripts/board.sh --check` verifies consistency — the gap the card described is closed by the migration |
| #34 exact reason when a write is refused | done | klanker's fail-closed actorplane/relay already refuses loudly with reasons; the never-sync boundary is documented in `docs/ARCHITECTURE.md` |
| #35 proof view | spin-out | a proof/evidence viewer is board-product UI; klanker's evidence discipline lives in `challenges/*/evidence/` artifacts instead |
| #36 short-lived sandbox access | spin-out | sandbox lifetimes belong to agents-terminal/agents-sandbox scope, not klanker challenges; board-product card |

Summary: 3 taken-over (to be promoted into challenge entries: claim lease,
typed hold, trust level), 4 done (already covered by the migration or the
running system), 3 dropped (superseded or out of scope), 2 spin-out
(board-product cards, belong in the board's own repository if the product
continues).

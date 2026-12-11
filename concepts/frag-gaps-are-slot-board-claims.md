---
type: concept
id: frag-gaps-are-slot-board-claims
provenance: ported from klanker-desktop challenges board (same-day port as the commit-membrane install, deferred a week)
ts: 2026-11-18
evolved: 2026-12-11
---

Belief: an open gap in klanker is a recorded claim on the slot board,
not ambient knowledge. `challenges/<slot>/entry.md` names the gap, its
`needs:` ordering, and an `accept:` oracle that can fail; `landed`
requires evidence artifacts, never self-report. `scripts/board.sh`
validates the entries and regenerates `challenges/CATALOG.md`.

Why it exists: the commit membrane (installed earlier this week) records
what beliefs changed inside commits — but says nothing about which gaps
are open, blocked, or landed. klanker-desktop solved that with the
slot board; without the same ledger here, "what's left to do" stays
tribal and re-discovered per session. The two halves compose: commits
garden beliefs, the board gardens work.

Open questions: whether board slots should cite board issues
(lolaplex-board/agents-board) instead of living only in-repo, and how
the two indexes stay honest once both exist.

Evolution 2026-12-11: first half answered — slots cite cards, they do
not move. Entries mirroring a board card pin it in frontmatter
(`board: klanker#245`); the oracle/acceptance stays repo-native because
it is commit-discipline surface, the scope/status lives on the board.
Honesty mechanism: `scripts/board_mirror.py` (wired as
`bash scripts/board.sh --mirror`) DID-logs into board.lolaplex.org and
fails loud on drift in either direction — card done/canceled while the
slot is open, slot landed/waived while the card is not. One status
truth: the board. Offline the check refuses to report rather than
passing silently.

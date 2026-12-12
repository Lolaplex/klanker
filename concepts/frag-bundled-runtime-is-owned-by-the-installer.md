---
type: concept
id: frag-bundled-runtime-is-owned-by-the-installer
provenance: canary runtime-forensics 2026-12-12 — installed site-packages carried two wheel generations at once
ts: 2026-12-12
---

Belief: the bundled python runtime under `$INSTDIR\resources\runtime` is
fully owned by the installer payload — the install must leave
`site-packages` as exactly what the payload ships, never an accumulation.

NSIS `File /r` adds and overwrites but never deletes. Across installs
that left old wheel files in place: the installed serve ran
`agents_relay 0.1.0` code under a `0.2.0` dist-info, answered `/health`
with bare `{"ok":true}`, and 404'd every `/v1/` route — the desktop's
"incompatible relay" verdict was correct. The installer hook now
`RMDir /r`s `Lib\site-packages` after the kill sweep, so files a running
serve kept mapped are gone before the payload lands.

Companion invariant (workflows, not NSIS): the lockstep suite inside a
bundle must be checked out on the SAME lane as the app — canary clones
suite `dev`, release clones `main`. Canary on dev + suite on main
shipped dev klanker against relay 0.1.0 — the exact skew the lockstep
exists to prevent.

---
type: belief
id: frag-lifecycle-proofs-catch-what-unit-tests-miss
provenance: klankerd-abi-empty-shell epic Wave P2c — agents-browser
  lifecycle proof caught a reconcile race the unit suite could not see
ts: 2026-11-29
---

Belief: concurrency and residue bugs in mount/lifecycle machinery are
invisible to unit tests that exercise one call at a time; they surface
only under real lifecycle proofs — install → enable → disable →
uninstall driven end-to-end against the live graft, with DOM/resource
assertions between steps.

What happened: `plugins.js` `reconcile()` interleaved on the
`await plugin.get` window, double-mounted a plugin, and leaked the
overwritten scope's `<link>` — a stale `data-plugin-mount` node after
disable that no unit test asserted absence of. The
`incremental == recompute` law check is what made the divergence
visible: after the race, incremental state disagreed with a clean
recompute.

The law check generalizes as the oracle for this class: any
subscription/reconcile system that maintains derived state MUST be
provable by "replay deltas == recompute baseline" — that equality
catches lost updates, double-mounts, and orderings a state table
cannot enumerate.

Companion ruling: residue is part of the lifecycle contract, asserted
measurable (0 links, 0 listeners, 0 panels) — "clean teardown" is a
count, not an adjective.

Second instance (post-P6 live `tauri dev`): `next_shell.apply_flag`
rewrote `window.url()` at `setup()` — but the configured navigation
hasn't started there, so the URL is `about:blank`. Path-rewriting an
opaque `about:` URL produced `about:%2Fnext/` and a dead webview that
only the watchdog noticed. Every unit test passed a real URL — the
lifecycle phase (when the rewrite runs vs when navigation starts) was
the unmeasured input. Fix: config-derived origin (devUrl /
FrontendDist::Url / platform protocol) when the window URL is opaque.

Third instance (W8a token rebind): a CSS doc-comment containing
`lx-*/w-*` terminated early at the `*/` inside `lx-*/`, so the entire
`:root` mapping block folded into one malformed qualified rule and was
dropped — the rebind layer parsed to 21 rules instead of 22 and every
token kept its vendored hue value. Source verification passed
completely: the file greps clean, `vendor:check` green, tests green.
Only `getComputedStyle` against the live webview exposed it —
`--bg0` still resolving to `#07060f` instead of `rgb(0 0 0)`. The
generalized ruling stands: **verification must read the rendered
artifact, not the source** — a grep sees bytes, the cascade sees
parsed rules, and silent parse-drops are invisible until you ask the
renderer what it actually computed.

Fourth instance (web-shell demolition, §3.4 mediation): removing the
`secret_get` keyring IPC removed the fallback that had been masking a
cold-cache path — `localRelayFetch` sent `Bearer ""` before any serve
call warmed `secretCache`, the boot `listKlankers` took 401, and no
instance was ever selected ("no relay connected" on an otherwise
healthy backend). Every unit test injected a warm secret; the failure
mode lived in call-order at startup, the same class as the
about:blank navigation phase. Same oracle: only booting the real app
exposed it.

---
type: belief
id: frag-l1-verification-is-an-expect-hash-seam
provenance: klankerd-abi-empty-shell epic A2 research — agents-design
  inventory (docs/research/agents-design-lolaplex-inventory.md)
ts: 2026-11-29
---

Belief: `agents-design` already implements the five fail-closed rules
(`check_design`, `check/rules.py`) and computes `ir_sha256` over
canonical IR bytes, but nothing in the pipeline *verifies* a
manifest-supplied `irSha256` against a recomputed value — no
`--expect-ir-sha256` flag exists, and `derive_html_js` accepts whatever
the hook accepts (`NoopAcceptanceHook` accepts all).

Therefore L1 (`shadow-wc`, `plugin-t1`) enforcement is a **wiring task,
not a build task**: the gate is a Klanker policy object plugged into
`AcceptanceHook.verify(ir_bytes, ir_sha256, files)` that recomputes the
digest and rejects on mismatch. Klanker calls the Python API directly;
the CLI cannot inject a policy today.

Two adjacent facts that shape the L2 plugin-packaging wave:
`derive_html_js` emits `tokens.css`/`components.css`/`index.html`/
`fragments/*.html` — NOT a custom-element registration — so an L1
`shadow-wc` artifact needs a thin wrapper seam in the plugin packager,
not inside agents-design. And the spec still carries a drift to
reconcile: ABI says "zero custom JS", plugin-architecture says "zero
arbitrary inline `<script>`" — the ruling is *zero plugin-authored JS;
host-pinned first-party runtime allowed*, and the spec text should be
tightened to say so.

Open question resolved (A2b): yes — `reload()` re-verifies manifest
sha vs persisted `design.json` AND byte-equality of `dist/` against a
fresh derive, so both declaration and derived tree are bound to
verified bytes.

Second-order ruling landed with it: **the compiler's five rules verify
IR grammar, not the security boundary.** Remote-capable constructs the
grammar legitimately ignores — `on*` attrs, `javascript:`/`data:`/
`blob:` schemes, `@import`/`expression()`/`url()` inside CSS-valued
strings and token `$value`s, fragment paths escaping `fragments/` — are
a HOST markup policy walked in `kernel/compiled_ir.py`, not something
to push upstream into agents-design. The compiler stays minimal and
dependency-free; trust enforcement stays with the consumer.

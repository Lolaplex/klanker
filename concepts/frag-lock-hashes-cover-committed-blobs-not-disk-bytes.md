---
type: belief
id: frag-lock-hashes-cover-committed-blobs-not-disk-bytes
provenance: klankerd-abi-empty-shell epic Wave W8b — vendoring the svelte
  runtime surfaced CRLF-pinned hashes that only matched this machine's disk
ts: 2026-12-09
---

Belief: a sha256 lock over vendored artifacts must hash the bytes that
git will commit, not the bytes the staging tool happened to write to
disk. On Windows, `pathlib.write_text` newline translation and CRLF
sibling checkouts produce disk bytes that differ from the committed
blob under `eol=lf`; pinning the CRLF hash passes `--check` locally
while every fresh clone fails — the lock lies about integrity across
the exact boundary it exists to protect.

What happened: `vendor-shell-assets.py` staged text artifacts with CRLF
endings while `.gitattributes` pinned `eol=lf`. `ORIGINS.lock` recorded
the CRLF sha256; the committed blobs were LF. The drift was invisible
because disk and lock agreed — only clone-time comparison would diverge.
All 9 w-components files carried the latent mismatch before the svelte
vendoring leg made it obvious.

Ruling: normalize text artifacts to LF at stage time (`_stage_lf`), so
disk == committed blob == lock hash on every platform. The check that
matters is blob-vs-lock, and the only way to get it right is to make
the three identical rather than to compare them. Same epistemics as
frag-lifecycle-proofs-catch-what-unit-tests-miss: verify the artifact
that ships, not the intermediate representation.

Open question: none — the mechanism is closed; the frag records why it
exists so the next vendoring leg doesn't reintroduce platform-dependent
staging bytes.

---
name: plugin-terminal
area: serve
needs: [plugin-web-shell-host]
accept: terminal tab opens a jailed agents-terminal session in the workspace; interactive input/output works through the stream; closing the tab disposes the session lease cleanly
surface: web
status: open
evidence: D
provenance: docs/plans/klanker-plugin-architecture.md §3 + agents-terminal (jailed terminal CLI)
---

# plugin-terminal

A `tab` contribution wrapping `agents-terminal` — the jailed terminal
CLI — as a persistent workspace surface. Output rides
`stream.subscribe`; input goes through `jobs.call` / a mediated
transport key per abi/v1 §10.1. Approval-gated by
`AGENTS_APPROVAL_MODE` like every other privileged verb.

## Acceptance

Open the terminal tab → a session bound to the active workspace;
keystrokes and output round-trip live; the jail holds (no paths
outside the workspace scope the terminal already enforces). Tab close
disposes scope + lease; reopen resumes clean. Works in the Tauri
webview and the browser PWA identically (no native-only path).

## Notes

`retainWhenHidden: true` is the honest fit — a terminal should survive
tab switches (the §4 park cap applies). xterm.js (MIT) is the standard
renderer choice; bundle size lands inside the plugin, not the shell.

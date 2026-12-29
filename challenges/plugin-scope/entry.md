---
name: plugin-scope
area: serve
needs: [plugin-web-shell-host]
accept: build an app on one computer → it is there on the owner's other computers and in the scope that was decided; a program it brings starts on each computer only after a yes given for that computer
surface: web
status: open
evidence: D
provenance: src/klanker/kernel/plugins.py
---

# plugin-scope

Decided on 2026-12-28 by the maintainer: a plugin belongs to the person. It is
there in all their own workspaces and on all their computers, with what it
saved. In a workspace with other people there is only what somebody put into
it, for everybody there. Built in `src/klanker/kernel/plugin_home.py`.

Open: giving a plugin to people outside the own workspaces, free and with its
source, in a form that says who made it.

## Acceptance

The accept line holds between two real computers, not only in the test with
two host folders (`tests/test_plugin_home.py`).

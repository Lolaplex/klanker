---
name: plugin-invocation-bridge
area: serve
needs: []
accept: an installed plugin registers a capability, a chat turn calls it and gets the result, and uninstalling removes it without a restart
surface: any
status: open
evidence: V
provenance: kernel/plugins.py: a plugin provider has no invoker
---

# plugin-invocation-bridge

A plugin can bring a view and declare capabilities, but the kernel cannot run them: calling one answers `missing_capability`. So real functions still live in klanker code, and plugins stay pictures.

## Acceptance

One plugin with a tool, one with a tab, one with both. Permissions are asked once and shown.

## Notes

First step for every other plugin. Prefer an MCP server per plugin as the way to run code.

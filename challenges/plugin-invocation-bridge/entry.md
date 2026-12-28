---
name: plugin-invocation-bridge
area: serve
needs: []
accept: an installed plugin registers a capability, a chat turn calls it and gets the result, and uninstalling removes it without a restart
surface: any
status: landed
evidence: V
provenance: kernel/plugins.py: a plugin provider has no invoker
---

# plugin-invocation-bridge

A plugin could bring a view and declare capabilities, but the kernel could not run them. Now it brings one MCP server, which a person confirms once.

## Acceptance

One plugin with a tool, one with a tab, one with both. Permissions are asked once and shown.

## Notes

First step for every other plugin. Prefer an MCP server per plugin as the way to run code.

## Direction

- A repository of its own (`agents-*`) only for something that is useful without klanker. A plugin is a thin view plus a description on top of it.
- The core keeps what every plugin relies on: workspaces, storage, sync, keys, relay and the agent flow.
- A plugin brings code as one MCP server. klanker starts it, grants its tools and stops it with the plugin, so there is no second way to run foreign code.
- First real plugin: Meet. Voice is not one; it is agents-voice and agents-ears behind the chat.

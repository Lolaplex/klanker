---
type: concept
id: frag-cache-authority-follows-sync-domain
provenance: W16F persona-face review - a host-global persona:face cache shadowed newer workspace sync rows and mixed same-named personas across workspaces
ts: 2026-12-03
---

Belief: cache authority follows the sync domain. When a value is carried
by workspace sync, the workspace store is the authority; a host-level
cache is only a derived fallback and must be keyed at the same scope.
The cache may answer only when the authority has no newer row, including
a newer deletion.

A cache keyed more broadly than its authority is not a performance
shortcut. It is a second writer with stale identity. For persona faces,
one host-wide `persona:<id>` row made every same-named persona share one
face and let old local state outrank newer synced peer state. Scope the
fallback as `ws_persona:<workspace>:<persona>`, write it with the real
host HLC node identity, and compare workspace and host rows by their op
order before choosing a fallback.

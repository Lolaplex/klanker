---
name: plugin-workshop-migration
area: serve
needs: [plugin-web-shell-host]
accept: open the Workshop ribbon tab → workshop mounts via the plugin host; Open/New chat/Inbox/Share/Settings/Archive verbs and plate drag-assign all work identically to the in-tree view
surface: web
status: claimed
evidence: D
provenance: docs/plans/klanker-workshop.md + apps/web/src/components/workshop/WorkshopMap.tsx @ dev
---

# plugin-workshop-migration

First real plugin: prove the host contract by migrating the workshop —
today a hardcoded `mainView === "workshop"` swap — into `builtin.workshop`,
an L0 shadow-wc `tab` contribution. The point is not the workshop; it is
that a shell surface can leave the React tree and keep every verb. Once
this lands, "everything is a plugin" stops being a slogan: the largest
non-chat surface is the reference port.

## Acceptance

The workshop mounts only through the plugin host: ribbon icon → tab →
surface; tab strip treats it like any open plugin tab (close/MRU). All
object-actions still fire (open room, new chat, inbox, share, settings,
archive, new/join workspace, plate drag-assign `default_host`). Plate
positions persist (local pile or synced state, same rules as today).
The in-tree `mainView === "workshop"` special case is gone — workshop
is just another tab key.

## Notes

Keep it `first-party` + shadow-wc: workshop uses ws/workspace/persona
read APIs already exposed to operator-ui — no new capabilities needed.
Bridge surface it needs beyond state/stream/jobs (workspace list,
persona counts, hub links, assign verb) defines the `host.*` bridge
section — design it against what the OTHER plugins will need, not just
the workshop.

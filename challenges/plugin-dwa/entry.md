---
name: plugin-dwa
area: serve
needs: [plugin-web-shell-host]
accept: DWA pane renders the deep-work surfaces (focus/agenda/artifacts) composable alongside tabs and ribbon; state persists per workspace; agent turns can read/act through the same bridge
surface: web
status: open
evidence: D
provenance: user direction — port eureka-engine's DWA work window as a composable plugin
---

# plugin-dwa

Port of the eureka-engine DWA (deep work assistant) work window — the
pane that anchors a work session: what am I doing, what's next, what did
the agent just produce. Composable by construction: it mounts as a `tab`,
its quick actions ride `commands`, its glanceable strip can mount into
`sidebar.panel.sections` as a nativeMount.

## Acceptance

The pane mounts through the plugin host with its own per-workspace state
pile; at least one workflow end-to-end (e.g. pick task → run turn →
artifact lands in the pane). Both shell affordances exercised: a tab for
the full view AND a nativeMount strip in the right rail for the
always-visible leg — proving nativeMount slots work.

## Notes

Needs the `sidebar.panel.sections` nativeMount host slot — first plugin
to require it, so it carries the right-rail section host work. Content
sources: sessions/artifacts already on the wire; no new backend plane.

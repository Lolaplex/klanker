---
name: plugin-voxry-remote-desktop
area: serve
needs: [plugin-web-shell-host]
accept: remote-desktop surface renders a paired host's screen stream and forwards input through the mediated transport; voice channel (voxry) attaches/detaches without remounting the surface
surface: web
status: open
evidence: D
provenance: user direction — voxry + remote desktop as composable plugin surfaces
---

# plugin-voxry-remote-desktop

Two related surfaces: **voxry** (the voice channel) and the **remote
desktop** view onto a paired host. Both mount as plugin surfaces —
remote desktop as an `iframe-mcp` or `nativeMount` surface with a
mediated input path, voice as an attachable channel riding
`agents-voice` routes (web: audio through agents-relay to provider
endpoints; desktop: local engines per Rev 4 media decision).

## Acceptance

Remote-desktop surface renders the target host's screen stream and
forwards pointer/keyboard through the host-mediated transport —
plugins never get raw input injection into another surface. Voice
attach/detach is a channel toggle on the surface, not a remount.
Both degrade loud when the host is offline (`host_offline`, never a
frozen frame labeled live).

## Notes

This is the widest-capability plugin in the set (media + input +
presence) — keep capabilities enumerated per surface, not one blob
grant. Duplex audio transport is an abi/v1 non-goal today; the bridge
section for media needs an explicit spec delta first.

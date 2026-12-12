---
name: plugin-world-map
area: serve
needs: [plugin-web-shell-host]
accept: map tab renders a Leaflet view with keyless/offline tiles; a geojson artifact opens into the map via file.open affordance; a calendar event with a location plots onto the map (calendar integration proven)
surface: web
status: open
evidence: D
provenance: docs/plans/klanker-plugin-architecture.md §12.2 + eureka-engine map page (style ref)
---

# plugin-world-map

The world map (§12.2): a `tab` surface over a Leaflet (BSD-2-Clause)
engine — keyless/offline tile policy (no default API key, attribution in
the manifest, prefer keyless and offline sources). eureka-engine's map
page (Map/Terrain/Satellite switching, keyless tiles) is the cited style
reference; nextcloud/maps is the style reference for layer switching
(copy nothing, AGPL).

## Acceptance

Map tab renders with a working tile layer (keyless or offline bundle);
`file.open:application/geo+json` resolves a geojson artifact into the
map viewer through capability resolution; `file.explore:map` is
claimable by other plugins. Calendar integration: an event carrying a
location plots onto the map — the two plugins cooperate through
capabilities, not shared state.

## Notes

Provides `trigger:map.selection` so other plugins/agents can react to
map picks. Layer preference is per-workspace persisted state. Offline
tile bundle size lives in the plugin, not the shell bundle.

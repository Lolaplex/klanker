---
name: plugin-way
area: docs
needs: [plugin-invocation-bridge]
accept: docs name one way to build a plugin, Meet, Voice and Calendar follow it, and no plugin view exists that the app cannot open
surface: web
status: open
evidence: V
provenance: code check klanker@90e1e5c
---

# plugin-way

There is no common way yet. Meet, Missions and Workshop are mounted as built-ins. Nine more views (`pluginAudioBooth`, `Books`, `Canvas`, `Home`, `IssuesBoard`, `Meet`, `NodeFlow`, `Sheet`, `Studio`) are used by tests only, and `pluginMeet` duplicates the mounted `components/meet`.

## Acceptance

The way: a capability lives in its own package (`agents-ears`, `agents-voice`, `agents-calendar`), usable without klanker. The plugin is a thin view plus manifest on top. Core stays core: workspace, store, sync, keys, relay, harness, traces, memory. A new repo only for something that is useful alone.

## Notes

Eight of the unused views are groundwork for planned plugins and stay. Only `pluginMeet`, the double of the mounted view, goes. Order: Meet, Calendar, Terminal, Browser. Terminal and browser stay packages that get a view.

The way exists: a package names a folder with `plugin.json` and `dist/` under the entry point `klanker.plugins`, the plugin page offers it, and its tools run through one MCP server. The calendar follows it, `pluginMeet` is gone. Open: Voice and Meet are still built in, then Terminal and Browser.

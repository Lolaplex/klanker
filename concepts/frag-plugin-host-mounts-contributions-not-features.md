---
type: concept
id: frag-plugin-host-mounts-contributions-not-features
provenance: feat/plugin-web-host (web plugin host landing)
ts: 2026-12-13
---

A shell surface mounts through the contribution contract or it is not a
surface — never a hardcoded feature with special-case render branches.

The abi/v1 kernel landed its whole backend half first (plugin install
lifecycle, capability registry, state lanes, stream topics, jailed dist
mount) while the web app kept zero abi callers: every surface was a
React special case (`mainView === "workshop"` style). The host closes
that with mount machinery — manifest → contribution registry →
PluginScope — not with new verbs and not by moving features into
if/else chains.

Rulings that follow:

- **Contributions, not surfaces.** A plugin declares `tabs`/
  `overlays`/`sidebarItems`/`nativeMounts`; the host maps them to slots
  (ribbon, tab strip, overlay layer). Nothing in the shell names a
  plugin's purpose — the workshop migrates to `builtin.workshop` through
  the same contract as any third-party pane.
- **Trust tier is a mount dispatch, not a policy comment.** L2 gets
  `allow-scripts`-only iframes (never `allow-same-origin`); css-only
  never executes JS; shadow-wc gets the element + bridge path. The
  security boundary is enforced at mount time, not documented.
- **Scope owns teardown.** Every registration returns a disposer on the
  PluginScope stack; unload reverses everything LIFO, idempotently. A
  surface that can't fully dispose never mounts.
- **The bridge is the only wire.** state.*/synced.*/stream.subscribe/
  jobs.call/capability.invoke over `/v1/abi/*` — plugins never see
  operator credentials; the kernel derives caller class server-side.
- **First-party surfaces mount native, never rewritten.** A builtin
  plugin that needs shell internals registers a React factory
  (`registerNativeTab(pluginId, tabId)`); `PluginTabSurface` resolves it
  before touching `mountSurface`. The prop bundle keyed by tab key is
  the `host.*` bridge for native mounts — the workshop keeps all twelve
  verbs because it keeps the same component and props, only the mount
  path changed. A shadow-wc rewrite of a working React surface is a
  forked implementation, not a port.

Open questions parked for the first real plugin: `retainWhenHidden`
parking depth and the synced `ui-state` lane for chrome state (today:
localStorage, matching WorkshopMap's precedent). Native-mount tab
dispatch landed with plugin-workshop-migration; right-rail sections
land with plugin-dwa.

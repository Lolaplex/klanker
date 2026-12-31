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

- **Ours are part of the app, theirs are isolated.** Every plugin we make
  (Notes, Mail, Images, Calendar, Meet, Workshop and all to come) has its
  window as a React component in the web app
  (`apps/web/src/plugins/native`), with the look and parts of the app. It
  stays optional: the server still decides whether it is there, what it may
  do and where its data lies, and the component speaks only through the
  bridge of that plugin. `PluginTabSurface` mounts native only when the
  server says `packaged`; an id alone proves nothing. What a person built
  stays in the sandboxed iframe, dressed with the app's look through
  `ui.context` and the plugin kit. The `dist/` of our four plugins stays for
  apps older than this ruling.
- **Three separate things: have it, see it, its data.** Add and remove is one
  step (`plugin.install`/`enable`, `plugin.uninstall`). Being in the bar is
  another, on this device. Data goes only with `plugin.uninstall {data: true}`,
  on all devices of the person. Klanker's own apps without a package
  (`BUILT_IN`) are there until the person removes them.
- **Klanker is not rebuilt by its users' code.** Look and layout become data
  one day (`challenges/custom-look`, `challenges/custom-layout`), never code
  that runs inside the app. Whoever wants that has the source.

Open questions parked for the first real plugin: `retainWhenHidden`
parking depth and the synced `ui-state` lane for chrome state (today:
localStorage, matching WorkshopMap's precedent). Native-mount tab
dispatch landed with plugin-workshop-migration; right-rail sections
land with plugin-dwa.

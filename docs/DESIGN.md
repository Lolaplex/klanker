# DESIGN — Klanker chrome

Design contract for the Klanker desktop/web surface: what the chrome is,
what it looks like, and the rules new work must satisfy. State, not
history — rejected paths live in `docs/plans/` and `concepts/`, not here.

## Surfaces

| Surface | Lives at | Serves |
|---|---|---|
| Workbench | `apps/web/` (React 19 + Tailwind), bundled `tauri://localhost/` and `/` over `klanker serve` | The product. Sidebar tree, header chrome, hash-routed views, panels. |
| Quick-ask overlay | `index.html?view=quick-ask` → `apps/web/src/components/QuickAskApp.tsx` | Frameless always-on-top prompt window (`overlay.rs` / `quick_ask.rs`). |
| Plugin surfaces | `/plugins/<id>/dist/*` | Installed plugin bundles — strict CSP, path-jailed, no `allow-same-origin` on L2 iframes. |

### Workbench anatomy

- `App.tsx` — view host, lazy panel mount, splash handoff (`closeSplash`).
- `Header.tsx` — custom window chrome for the frameless window (`decorations:
  false`): persona presence, status, **min/max/close controls**. No surface
  may drop window controls — a frameless window without them cannot be
  dismissed.
- `KlankerList` — the sidebar tree: workspaces → sessions → personas. It is
  the app's spine; surfaces hang off it.
- Panels — `SettingsPanel`, `NotificationCenter`, `CommandPalette`,
  `ToastStack`, `UpdateBanner`: lazy overlay panels, not routes.
- Routing — launch params consumed once at mount
  (`src/launchDeepLink.ts`): `?view=inbox|workshop`, `?session`, `?persona`,
  `?ws`; stripped after read. `klanker://<surface>` deep links map onto the
  same contract (`deep_link.rs`): `workshop`/`inbox` → `?view=`, `chat` is
  the default view, unknown surfaces are dropped.

## Visual identity

**Monochrome.** Zero hue in any token — the accent is ink-on-paper, never
a color. The only hues allowed anywhere are the three semantic status
colors (`--danger`, `--warn`, `--success`). `[data-theme="light"]`
inverts the same slots; no surface hardcodes a palette.

Token source of truth: `apps/web/src/index.css` —

```yaml
colors:
  bg-main:     "#0a0a0a"   # app background
  bg-surface:  "#141414"   # panels, cards
  bg-elevated: "#1c1c1c"   # raised chrome
  bg-hover:    "#262626"   # hover/active fill
  border-subtle: "rgba(255,255,255,0.08)"  # hairlines
  border-strong: "rgba(255,255,255,0.16)"  # focused/active edges
  ink-primary: "#f4f4f4"
  ink-secondary: "#b8b8b8"
  ink-muted:   "#8a8a8a"
  ink-dim:     "#5c5c5c"
  accent:      "{colors.ink-primary}"      # ink on paper, never hue
  danger / warn / success: status-only hues
typography:
  ui:   '"Geist", "Segoe UI", sans-serif'
  mono: '"Geist Mono", "Cascadia Code", monospace'
density:
  grid:    4px
  borders: 1px hairlines
  radius:  compact (dumbo scale, not marketing-page rounding)
```

Fonts ship bundled or fall back — never a runtime fetch (CSP). Density is
the dumbo/React scale: compact rows, tight metrics, hairline separators.
The overlay uses the same token family at its denser elevation set.

## Wire contract

- All surface↔daemon traffic is **abi/v1** (`docs/spec/daemon-abi-v1.md`):
  `POST /v1/abi/call`, `GET /v1/abi/stream`, `PUT|GET /v1/abi/blobs/*`, and
  the measured `/v1/*` compatibility adapters.
- **§3.4 secret mediation:** the webview never reads keyring values.
  `secret_status` returns presence only; the managed serve's bearer
  arrives scoped on `ServeStatus.token`; `secret.get` is catalogued
  `forbidden`.
- Plugin grants are `cap:<id>`-shaped and enforced kernel-side; a surface
  may not render a control that hides a refused verb — dead affordances
  render `missing_capability`, loudly.
- Per-session state rides the state taxonomy: synced `chat:<ws>` /
  `shell:chrome` keys for selections/drafts/cursors, `dev:*` for
  widths/positions/geometry.

## Extension direction

New affordances land **inside the React workbench**, not beside it:

- **Plugin hosting** — `/plugins/<id>/dist/*` is already served and
  jailed; the host surface (install, enable, view, tier gating) lands as
  workbench views/panels over `plugin.*` + `capability.invoke`.
- **Tabs** — multi-surface tabs in the workbench chrome (herdr-style),
  not a second window paradigm.
- Sidebar ordering/hosting improvements land in `KlankerList`, same tree.

Every added surface must: consume the verb layer only, carry window
controls where it owns a frameless window, honor the token table, and
write chrome state into the taxonomy above.

## Rejected paths (frozen, not re-litigated)

- `apps/web-shell` (`/next/*`, lx-*/plates paradigm, hand-rolled Svelte
  substrate) — retired; the experiment lives on the
  `epic/klankerd-abi-empty-shell` branch as archaeology. Do not re-add a
  parallel chrome tree.

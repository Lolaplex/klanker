Subagent agent_id=a46b858c completed successfully:

# Inventory report

## Snapshot

Read-only inspection only; no files were modified and no test/build commands were run.

| Repo | Branch / commit | Relevant state |
|---|---:|---|
| `agents-design` | `main` @ `5c1cf89e` | Working `agents-design` 0.0; zero runtime deps; checker, deterministic `html_js` derive, CLI, MCP, `AcceptanceHook` all present. |
| `klanker` | `epic/klankerd-abi-empty-shell` @ `28c4fe8e` | ABI kernel exists, including caller classes, capability registry, state/blob verbs, and stream topics; all `plugin.*` verbs still fail closed to `missing_capability`. |
| `agents-workspace` | `feat/workspace-plugin-ui-blob-domains` @ `d8a09852` | `ui`, `plugins`, and `blobs` directory domains are already present. |
| `lolaplex-ui` | `main` @ `650f434c` | 33 Svelte-compiled `lx-*` custom elements plus six plain-JS `w-*` elements. No committed browser bundle. |
| `web-engine` | local checkout inspected | Runtime kernel 0.0 exists and is pinned by `lolaplex-ui`; it still uses `new Function` for directive expressions/statements. |

---

# Part 1 — `agents-design`, compiled IR, and Klanker L1

## 1. Does `agents-design` exist and work today?

Yes. It is a real Python package, not merely a design note.

- Package: `agents-design` version `0.0`, Python `>=3.10`, no runtime dependencies.
  - `agents-design/pyproject.toml:5-20`
- Public API exports `parse_design`, `check_design`, `derive_html_js`, `ir_sha256`, and `AcceptanceHook`.
  - `agents-design/src/agents_design/__init__.py:5-40`
- CLI:
  - `agents-design check <design.json>`
  - `agents-design derive <design.json> --out <dir>`
  - `agents-design/src/agents_design/cli.py:16-66`
- Optional stdio MCP server:
  - `design_get_tokens`
  - `design_inspect_box`
  - `design_check`
  - `design_derive`
  - `agents-design/src/agents_design/mcp/server.py:16-65`
- CI runs:
  - `pytest`
  - vendored-runtime SHA-256 verification
  - CLI check + two deterministic derives + byte-for-byte `diff`
  - Playwright showcase parity
  - `agents-design/.github/workflows/ci.yml:32-58`, `60-93`

## 2. What “compiled-ir” means concretely

A `design.json` document is parsed into a `DesignDocument` containing:

```python
@dataclass(frozen=True, slots=True)
class DesignDocument:
    name: str
    tokens: dict[str, Token]
    mechanisms: dict[str, Mechanism]
    boxes: dict[str, Box]
    page: PageSpec
    fragments: dict[str, FragmentSpec]
    raw: dict[str, Any]
```

Source: `agents-design/src/agents_design/ir/model.py:103-114`.

The concrete shape is:

- `tokens`: W3C DTCG token groups and values.
- `mechanisms`: opaque runtime custom elements. Each declares:
  - `runtime`: arbitrary script URL
  - `tag`
  - allowed `attrs`
  - `slot`
  - optional styles  
  Parsed at `agents-design/src/agents_design/ir/model.py:241-263`; model at `54-64`.
- `boxes`: SADT-style components with:
  - `inputs`
  - `controls.tokens`
  - `controls.state`
  - `outputs.events`
  - `outputs.transitions`
  - `outputs.view`  
  Model at `agents-design/src/agents_design/ir/model.py:68-80`; parsing at `265-305`.
- `page`: root box plus `fonts`, `runtime_scripts`, and base styles.
  - `agents-design/src/agents_design/ir/model.py:83-93`, `307-327`
- `fragments`: named HTML fragments rooted at boxes.
  - `agents-design/src/agents_design/ir/model.py:95-101`, `329-336`

The showcase IR is a real ~1,800-line example:
`agents-design/examples/web-engine-showcase/design.json`.

## 3. The five fail-closed rules are implemented

They are not just documented; `check_design()` runs them all before derivation.

### Rule 1 — tokens

Checks:

- DTCG flattening and `$type` inheritance
- `{alias}` resolution and alias cycles
- every `$token` reference exists
- no raw visual literals outside `tokens`

Implementation:

- `agents-design/src/agents_design/check/rules.py:662-690`
- `agents-design/src/agents_design/ir/tokens.py:13-21`

The raw-literal scanner forbids raw:

- `#hex`
- `rgb()/rgba()/hsl()/oklch()/oklab()/lab()/lch()`
- `px`, `rem`, `vw`, `vh`, `dvh`

`ch` and `em` are allowed by the actual code and tests, even though the stale module docstring still says `em` is forbidden:

- Actual regex/comments: `agents-design/src/agents_design/ir/tokens.py:13-21`
- Test: `agents-design/tests/test_engine.py:325-349`

### Rule 2 — inputs

Checks:

- required inputs are supplied
- unknown inputs are rejected
- values match `string`, `bool`, `int`, `number`, `enum`, and declared ranges
- state initializers match their declared type

Implementation:

- `agents-design/src/agents_design/check/rules.py:474-529`
- `agents-design/src/agents_design/check/rules.py:730-747`

### Rule 3 — state and events

Checks:

- wired events exist in `outputs.events`
- every wired event has a transition
- `match` over finite `bool`/`enum` values is exhaustive
- no unknown match cases

Implementation:

- Match validation: `agents-design/src/agents_design/check/rules.py:179-275`
- Event validation: `agents-design/src/agents_design/check/rules.py:412-443`
- Transition validation: `agents-design/src/agents_design/check/rules.py:749-769`

### Rule 4 — composition

Checks:

- page and fragment root boxes exist
- child boxes exist
- mechanisms exist
- mechanism attributes match declared attrs
- `slot=false` mechanisms reject children
- `w-get` fragment swaps point at declared fragments
- no cyclic box composition

Implementation:

- `agents-design/src/agents_design/check/rules.py:445-459`
- `agents-design/src/agents_design/check/rules.py:543-592`
- `agents-design/src/agents_design/check/rules.py:617-657`
- `agents-design/src/agents_design/check/rules.py:692-712`

### Rule 5 — SADT boundary

Checks:

- each box can only use tokens explicitly listed in `controls.tokens`
- each box can only read/write identifiers declared in `inputs` or `controls.state`

Implementation:

- `agents-design/src/agents_design/check/rules.py:727-789`
- view-node boundary checks at `298-615`

Tests exercise each rule family:

- `agents-design/tests/test_engine.py:177-325`

`derive_html_js()` refuses output on any violation:

```python
checked = check_design(doc)
if not checked.ok:
    raise DeriveRefused(checked.violations)
```

Source: `agents-design/src/agents_design/derive/html_js.py:492-500`.

## 4. `irSha256` exists, but it is only a digest today

The canonical IR bytes are sorted-key compact JSON of the raw design object:

```python
def canonical_ir_bytes(doc: DesignDocument) -> bytes:
    return json.dumps(
        doc.raw,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")


def ir_sha256(doc: DesignDocument) -> str:
    return hashlib.sha256(canonical_ir_bytes(doc)).hexdigest()
```

Source: `agents-design/src/agents_design/ir/model.py:356-365`.

The digest is surfaced through:

- CLI `check`: `agents-design/src/agents_design/cli.py:39-43`
- CLI `derive`: `agents-design/src/agents_design/cli.py:56-63`
- MCP `design_check`: `agents-design/src/agents_design/mcp/tools.py:151-170`
- MCP `design_derive`: `agents-design/src/agents_design/mcp/tools.py:173-223`

Important distinction: nothing compares a manifest-provided `irSha256`/`ir_sha256` against a recomputed value. There is no `--expect-ir-sha256` flag or Klanker-side verification call.

The derived result does already expose deterministic per-file SHA-256 hashes:

- `agents-design/src/agents_design/derive/html_js.py:63-77`

That is a useful seam for an artifact manifest, but Klanker does not consume it yet.

## 5. What derivation emits

`derive_html_js()` emits:

```python
files = {
    "tokens.css": ...,
    "components.css": ...,
    "index.html": ...,
    "fragments/*.html": ...,
}
```

Source: `agents-design/src/agents_design/derive/html_js.py:506-513`.

It does **not** emit:

- an ES module
- a custom-element registration file
- `dist/index.js`
- the runtime script itself

`index.html` injects arbitrary page and mechanism runtime URLs:

```python
scripts = list(doc.page.runtime_scripts)
for mech in doc.mechanisms.values():
    if mech.runtime not in scripts:
        scripts.append(mech.runtime)
for script_url in scripts:
    head_lines.append(f'<script src="{...}" defer></script>')
```

Source: `agents-design/src/agents_design/derive/html_js.py:453-458`.

## 6. AcceptanceHook is the right seam, but currently accepts everything

`AcceptanceHook.verify()` receives:

- canonical IR bytes
- IR SHA-256
- the derived file map

Source: `agents-design/src/agents_design/acceptance.py:39-49`.

The default is `NoopAcceptanceHook`, which accepts:

- `agents-design/src/agents_design/acceptance.py:52-66`

The hook is invoked after checks and derivation:

- `agents-design/src/agents_design/derive/html_js.py:515-522`

This is a clean place for a Klanker L1 policy object, but the CLI does not expose a way to inject one; Klanker should call the Python API directly or agents-design needs a policy-aware CLI entry.

## 7. What Klanker’s L1 spec says

The strict ABI text says:

> **L1 (workspace agent-generated `shadow-wc`):** strictly `agents-design` `compiled-ir` with verified `irSha256`, 5 fail-closed rules passed, zero custom JS. Caller class `plugin-t1`.

Source: `klanker/docs/spec/daemon-abi-v1.md:84-86`; repeated at `klanker/docs/plans/megaplan.md:198-201`.

Plugin architecture Rev 4 says:

> Deterministic `agents-design` output (`provenance.source === "compiled-ir"`, `irSha256` verified, 5 fail-closed rules passed, zero arbitrary inline `<script>`)  
> Shadow DOM + strict CSP (`script-src 'self'`, no `eval`)

Source: `klanker/docs/plans/klanker-plugin-architecture.md:321-325`.

There is a semantic drift:

- ABI/megaplan/schema say **zero custom JS**.
- Plugin architecture says **zero arbitrary inline `<script>`** and permits “`iframe-mcp` if custom JS”.
- It does not clearly state whether host-pinned runtime JS is allowed under L1.

The best interpretation is: **zero plugin-authored JS; host-pinned first-party runtime JS is allowed and digest-pinned.** That needs to be written explicitly.

## 8. Where Klanker consumes `agents-design`

Nowhere in `klanker/src`.

A source search for `agents_design`, `agents-design`, `ir_sha256`, and `irSha256` under `klanker/src` returns no matches.

`klanker/pyproject.toml:15-29` also has no `agents-design` dependency.

The real dispatcher registers plugin verbs:

- `klanker/src/klanker/kernel/dispatcher.py:45-51`
- mutating verbs at `72-76`

but every `plugin.*` call is stubbed:

```python
if verb.startswith("plugin."):
    raise missing_capability(
        "plugin lifecycle/install/render mediation is owned by wave A2/P2",
        wave="A2/P2",
        surface=verb,
    )
```

Source: `klanker/src/klanker/kernel/dispatcher.py:330-335`.

The real-backend conformance adapter explicitly declares all seven plugin verbs unimplemented:

- `klanker/tests/abi/harness/backend_inproc_real.py:201-210`

The reference harness does implement `plugin.install/list/get/enable/disable/uninstall/reload`, including same-id/different-shape `provides` collision handling:

- `klanker/tests/abi/harness/reference/dispatcher.py:1167-1247`
- transcript: `klanker/tests/abi/transcripts/plugin-lifecycle.jsonl`

But it performs no:

- IR parse/check
- `ir_sha256` recompute-and-compare
- derived-file verification
- dist-byte hashing
- runtime-script allowlist check

## 9. ABI manifest drift must be fixed before implementation

The schema and architecture document disagree materially.

Schema:

- `trust_tier`
- `render`
- top-level `ir_sha256`
- `source` as an install param
- `additionalProperties: false`

Source: `klanker/docs/spec/schemas/abi-v1/plugin.schema.json:7-30`, `43-49`.

Architecture document:

- `tier`
- `entry`
- `element`
- `contributions`
- `capabilities`
- `state`
- `configSchema`
- `csp`
- `provenance.irSha256`
- `provenance.bundleSha256`

Source: `klanker/docs/plans/klanker-plugin-architecture.md:139-149`, `151-195`.

Under the current JSON Schema, the architecture examples are invalid because almost all of those fields are disallowed by `additionalProperties: false`.

Recommendation: make the ABI schema the source of truth and update the architecture doc, not the other way around. At minimum define:

- `trust_tier`
- `render`
- `id`, `name`, `version`
- `entry`
- optional `element`
- `provides`
- `needs`
- `approved_capabilities`
- `state`
- `csp`
- `provenance.source`
- canonical `ir_sha256`
- an explicit `artifacts`/`files` digest map

## 10. Current compiled output is not directly an L1 `shadow-wc` artifact

The plugin architecture expects L1 mounting to:

- `import("/plugins/<id>/dist/index.js?v=<rev>")`
- create a declared custom element
- call `setConfig(config)`
- call `setInitialState(state)`
- wire WCCG `context-request`

Source: `klanker/docs/plans/klanker-plugin-architecture.md:225-229`; also `docs/research/klanker-ui-review.md:205-208`.

`agents-design` currently emits a complete HTML document, not a custom-element ES module. So there are two mismatches:

1. **Artifact shape:** `index.html` vs expected `index.js` + custom element. **Runtime shape:** current output assumes document-level `web-engine` initialization; `web-engine` does not yet provide a clean plugin-local ShadowRoot scope.

A malicious or careless `index.js` also cannot be proven from `irSha256` alone. The manifest must bind the actual emitted bytes, or Klanker must generate them itself.

## 11. The five rules are correctness checks, not a security sandbox

Several concrete gaps mean “passed all five rules” does **not** prove zero JS or safe output:

### Arbitrary script URLs

- `page.runtime_scripts` accepts arbitrary strings.
- every mechanism requires arbitrary `runtime`.
- all are emitted as `<script src=... defer>`.

Sources:

- `agents-design/src/agents_design/ir/model.py:248-250`, `314-327`
- `agents-design/src/agents_design/derive/html_js.py:453-458`

### Arbitrary HTML tags

`tag` is emitted raw:

- `agents-design/src/agents_design/derive/html_js.py:300-313`

A malicious IR could name `script`, `iframe`, `object`, `meta`, `link`, or an injection-shaped tag string.

### Arbitrary attribute names

Node attrs are copied into the render list:

- `agents-design/src/agents_design/derive/html_js.py:333-340`

`_render_attrs` escapes values but not names:

- `agents-design/src/agents_design/derive/html_js.py:188-198`

So `attrs` can carry `onclick`, `srcdoc`, `href="javascript:..."`, or an attribute-name injection such as `"x onclick"`.

### Mechanism `style` attr bypass

`_STANDARD_MECH_ATTRS` includes `style`:

- `agents-design/src/agents_design/check/rules.py:35`

Mechanism attr checks validate placeholders and bind targets, but do not run Rule 1 style scanning on that `style` value:

- `agents-design/src/agents_design/check/rules.py:555-583`

### Unrestricted resources

`page.fonts` accepts arbitrary URLs and emits stylesheet links:

- `agents-design/src/agents_design/derive/html_js.py:444-449`

Selectors and token values can carry arbitrary CSS strings. Rule 1 controls raw literals outside `tokens`; it is not a full CSS policy layer.

## 12. Runtime/CSP mismatch with the stated L1 policy

The current web-engine runtime evaluates generated expressions and statements with `new Function`:

```js
new Function(...keys, '$state', '$event', `return (${trimmed});`)
new Function('$s', '$event', `with ($s) { ${stmt} }`)
```

Source:

- `web-engine/runtime/src/core.js:53-73`
- fallback `w-state` evaluation at `81-93`
- `w-on:*` dispatch at `263-270`

A strict CSP of `script-src 'self'` without `unsafe-eval` will block this. So the current generated interactive output is incompatible with the plugin-architecture CSP claim unless either:

- web-engine gets a safe interpreter / generated non-eval handlers, or
- the CSP explicitly allows eval, which would weaken the stated model.

There is also a Shadow DOM mismatch:

- `findScope()` walks `parentElement` up to `document.body`.
- `initDirectives(document.body)` uses `querySelectorAll`, which does not traverse into shadow roots.

Sources:

- `web-engine/runtime/src/core.js:101-115`
- `web-engine/runtime/src/core.js:160-177`
- generated bundle auto-boots on `document.body`: `web-engine/runtime/web-engine.runtime.js:1605-1641`

So compiled `w-state`/`w-*` behavior inside an L1 ShadowRoot needs a scoped runtime change.

## 13. Runtime-version drift

`agents-design` pins an old monolithic vendored runtime:

- `web-engine 0.0-vendored`
- ref `e0102f6...`
- SHA-256 `747f...`
- `agents-design/vendor/origins.lock:5-13`

`lolaplex-ui` pins the newer runtime-only 0.0 kernel:

- ref `882d7e1...`
- artifact `runtime/web-engine.runtime.js`
- SHA-256 `5341843f...`
- `lolaplex-ui/vendor/origins.lock:5-11`

The newer kernel deliberately contains zero UI components; `w-*` elements now live separately in `lolaplex-ui/packages/w-components`.

That means Klanker must decide whether L1 mechanisms target:

- the legacy monolithic runtime, or
- web-engine 0.0 + separately pinned `w-components`.

The latter matches the intended repository split.

## 14. Existing substrate already available for A2

Some pieces are already present even though plugin lifecycle is stubbed:

- `plugin-t1`/`plugin-t2` caller classes:
  - `klanker/src/klanker/kernel/callers.py:8-30`
- plugin callers only retain explicit `cap:*` grants:
  - `klanker/src/klanker/kernel/callers.py:74-98`
- capability registry/resolver:
  - `klanker/src/klanker/kernel/capabilities.py:14-150`
- `plugin` stream topic:
  - `klanker/src/klanker/kernel/events.py:16`
- plugin-local `local-ui` state path:
  - `<workspace>/plugins/<plugin_id>/state.json`
  - `klanker/src/klanker/kernel/state.py:125-137`
- `synced-store` still fails explicitly as A2 work:
  - `klanker/src/klanker/kernel/state.py:128-133`
- workspace domains include `ui`, `plugins`, `blobs`:
  - `agents-workspace/src/agents_workspace/workspace.py:111-127`
  - `domain()` maps them under the workspace dir at `1945-1949`

Missing:

- `/next/*` shell serving
- `/plugins/<id>/dist/*` path-jailed serving
- `apps/web-shell/`
- HostBridge / `context-request`
- plugin manifest persistence/registry
- compiled-IR verification
- CSP headers
- `vendor-web.py` support for the new shell  
  Current `vendor-web.py` only copies `apps/web/dist` to `src/klanker/_web`: `klanker/scripts/vendor-web.py:1-24`.

For desktop, `secret_get` is still exposed to the Tauri webview:

- `klanker/apps/desktop/src-tauri/src/lib.rs:113-119`
- registered at `224`

That must be removed or mediated before any L1 plugin loads in desktop.

## 15. Recommended L1 verification path

Do **not** implement L1 as “agent uploads `plugin.json` + arbitrary `dist/`; host runs `agents-design check`.” That verifies nothing about the served bytes.

The stronger path is:

1. Freeze `plugin/v1` manifest fields in `plugin.schema.json`. For `trust_tier === "L1"`:
   - require `provenance.source === "compiled-ir"`
   - require lowercase `ir_sha256`
3. Install input should carry the canonical `design` object or a blob reference to `design.json`, not trusted `dist/`. Kernel parses with `parse_design`. Kernel recomputes `ir_sha256(doc)` and requires exact equality. Kernel calls `derive_html_js()` with a Klanker-specific `AcceptanceHook`, not `NoopAcceptanceHook`. The acceptance hook enforces:
   - allowed file paths/extensions
   - no plugin-supplied script bytes
   - host-pinned runtime artifact IDs/digests
   - allowed HTML/CSS subset
   - no external fonts/resources unless explicitly approved
   - expected generated-file hashes if a manifest digest map exists
8. Kernel writes host-generated `dist/` atomically under:
   - `<workspace>/plugins/<id>/dist/`
9. Serving layer enforces:
   - canonical path jail
   - no symlinks/reparse points
   - strict MIME and CSP
   - only enabled plugin IDs
10. Emit `plugin` stream deltas and make enable/disable/uninstall reversible.

For the literal “zero custom JS” interpretation, the cleanest mount is a **host-owned generic compiled-IR loader**:

- L1 bundle contains generated HTML/CSS/fragments and `design.json`, no plugin JS.
- A first-party L0 `kl-compiled-ir` element fetches the verified generated markup into a ShadowRoot.
- web-engine is extended to initialize a plugin-local scope inside that ShadowRoot.
- HostBridge is injected only through `context-request`.

That avoids pretending a plugin-supplied `index.js` is “not custom JS.”

---

# Part 2 — `lolaplex-ui` inventory

## 1. Packages present

### `packages/lx-components`

Svelte 5 custom-element library:

- package name `@lolaplex/lx-components`
- version `0.0`
- `private: true`
- ES module output
- Svelte spec `^5.16.0`; lockfile resolves Svelte `5.58.0`
- Vite spec `^6.3`; lockfile resolves Vite `6.6`
- `packages/lx-components/package.json:1-20`
- `packages/lx-components/package-lock.json:15-18`, `2389-2391`, `2464-2466`

No Zag or other headless component framework is present.

### `packages/w-components`

Plain ES-module custom elements:

- `@lolaplex/w-components`
- version `0.0`
- no build step
- exports `./src/index.js` and `./styles/w-components.css`
- `packages/w-components/package.json:1-10`

### Pinned runtime dependency

`w-components` does not vendor `web-engine`; it expects `window.WebEngine`.

- `packages/w-components/src/index.js:7-8`
- `packages/w-components/src/w-bionic.js:122-132`
- pinned runtime: `vendor/origins.lock:5-11`

CI verifies the pinned runtime SHA when a private `REPO_READ_TOKEN` can check out `Lolaplex/web-engine`:

- `.github/workflows/ci.yml:69-123`
- verification script: `scripts/verify-origins-lock.mjs:17-45`

## 2. `lx-*` component inventory

`src/main.js` registers 33 tags:

- `lx-callout`
- `lx-collapsible`
- `lx-tabs`
- `lx-toc`
- `lx-divider`
- `lx-quote`
- `lx-pros-cons`
- `lx-properties`
- `lx-code`
- `lx-diff`
- `lx-commit`
- `lx-concept`
- `lx-pr`
- `lx-timeline`
- `lx-mermaid`
- `lx-dag`
- `lx-sequence`
- `lx-equation`
- `lx-table`
- `lx-chart`
- `lx-scatter`
- `lx-heatmap`
- `lx-stat`
- `lx-usage-bar`
- `lx-status`
- `lx-todo`
- `lx-checklist`
- `lx-link-card`
- `lx-image`
- `lx-gallery`
- `lx-video`
- `lx-swatch`
- `lx-calendar`

Registry: `packages/lx-components/src/main.js:6-74`.

The happy-dom smoke test verifies all 33 are defined and render open shadow roots:

- `tests/lx-components/smoke.test.mjs:15-49`
- `tests/lx-components/smoke.test.mjs:248-274`

## 3. How `lx-*` components are built

Representative implementation:

- `<svelte:options customElement={{ tag: "lx-status", shadow: "open", props: ... }}>`
- Svelte runes (`$props`, `$state`, `$derived`, `$effect`)
- reflected attributes
- optional light-DOM `<script type="application/json">` payloads
- open Shadow DOM

Example: `packages/lx-components/src/components/LxStatus.svelte:1-31`.

Data conventions:

- `readJsonSlot()` reads a `script[type="application/json"]` child.
- `customElementHost()` gets the outer host from inside the shadow tree.
- `packages/lx-components/src/lib/json-slot.js:1-29`

Theme conventions:

- host sets `data-theme` or relies on `prefers-color-scheme`
- `observeTheme()` watches document and host theme changes
- `packages/lx-components/src/lib/host-theme.js:10-16`, `63-100`

Vite library build:

- ES bundle
- entry `src/main.js`
- output root `dist/lx-components/`
- entry file `lx-components.js`
- lazy chunks under `chunks/`
- copied `katex.min.css`
- stub `lx-components.css`

Source: `packages/lx-components/vite.config.js:9-44`.

Consumer usage is a normal static module:

```html
<link rel="stylesheet" href="/lx-components.css" />
<script type="module" src="/lx-components.js"></script>
```

Example catalog:

- `examples/lx-catalog/src/layouts/Base.astro:11-12`, `90-92`
- Astro serves `.../dist/lx-components` as publicDir:
  - `examples/lx-catalog/astro.config.mjs:7-16`

Node is build/test tooling only; browser consumption needs only static files.

## 4. `--lx-*` theming contract

Every `lx-*` shadow root maps host-owned `--lx-*` variables to internal aliases with neutral light/dark fallbacks:

- `packages/lx-components/src/lx-theme.css:1-35`, `37-105`
- documented token table at `docs/lx-components.md:38-66`

Tokens:

- `--lx-ink`
- `--lx-muted`
- `--lx-paper`
- `--lx-surface`
- `--lx-border`
- `--lx-accent`
- `--lx-success`
- `--lx-warning`
- `--lx-danger`
- `--lx-cat-1` … `--lx-cat-8`
- `--lx-heat-low`
- `--lx-heat-mid`
- `--lx-heat-high`

## 5. `w-*` component inventory

`registerWComponents()` registers:

- `w-matrix`
- `w-bionic`
- `w-slider`
- `w-segmented`
- `w-spotlight`
- `w-scramble`

Source: `packages/w-components/src/index.js:11-46`.

They are:

- plain `HTMLElement` classes
- light-DOM components, not Shadow DOM
- zero-build source modules
- dependent on `globalThis.WebEngine.findScope` for reactive state where needed
- styled by global `styles/w-components.css`

Example `w-slider`:

- `packages/w-components/src/w-slider.js:8-88`

The stylesheet uses its own dark palette and global reset:

- `packages/w-components/styles/w-components.css:1-37`

It does **not** follow the `--lx-*` contract. It sets tokens such as `--bg0`, `--ink`, `--cyan` and global `*` styles. That is fine for the showcase, but should not be blindly loaded globally inside the new shell without scoping.

There is also no WCCG `context-request`, `setConfig`, `setInitialState`, or `HostBridge` implementation in `lolaplex-ui`, `web-engine`, or `agents-design`.

## 6. Distribution/consumption state

`lx-components` browser output is generated, not committed:

- `docs/lx-components.md:7-8`
- output list at `18-25`

There is no release workflow currently attaching the bundle; docs suggest either deploy-time build or a future release tarball:

- `docs/lx-components.md:81-105`

Package is `private: true`, so npm publication is not currently the consumption path.

`w-components` has no build artifact at all; consumers must serve all source modules or add a bundle step.

`web-engine` is also `private: true` and marked `UNLICENSED`, so Klanker should vendor/pin artifacts rather than assume npm availability:

- `web-engine/package.json:1-20`, `30-31`

Minor documentation drift:

- `docs/lx-components.md` still shows an `agents-design` clone/path even though the package now lives in `lolaplex-ui`.
- root README mentions `lx-katex`; registry tag is `lx-equation`.
- root README smoke text references an older `web-engine@648df40` while `origins.lock` pins 0.0 at `882d7e1`.

## 7. What is reusable for a Klanker chat/session surface?

Useful existing pieces:

| Chat need | Existing reusable piece | Caveat |
|---|---|---|
| Code output | `lx-code` | Plain slot/pre block; no syntax highlighting or copy action. |
| Diffs | `lx-diff` | Unified line classification exists; no full file-card behavior. |
| Tool args/results | `lx-properties`, `lx-table` | Static attribute/JSON data. |
| Tool history | `lx-timeline` | Good visual primitive, but data is static JSON-slot driven. |
| Thinking/details | `lx-collapsible` | Useful accordion primitive. |
| Status | `lx-status` | Good approval/tool status pill. |
| Tabs | `lx-tabs` | Static JSON slots. |
| Checklists/tasks | `lx-checklist`, `lx-todo` | Static state. |
| Metrics/usage | `lx-stat`, `lx-usage-bar` | Good usage cards. |
| Links/artifacts | `lx-link-card`, `lx-image`, `lx-gallery`, `lx-video` | Useful attachment renderers. |
| Controls | `w-segmented`, `w-slider`, `w-spotlight` | Light DOM, global styles, web-engine scope coupling. |
| Streaming plumbing | `w-stream`, `w-delta-stream` in web-engine | These are runtime primitives, not chat components. Prefer typed `w-delta-stream` JSON for session state; `w-stream` injects trusted HTML fragments. |

Missing entirely:

- chat shell / message list
- message bubbles
- composer/textarea
- attachment tray
- markdown renderer
- streaming markdown handling
- tool-call card
- approval card
- model/provider picker
- mention/autocomplete UI
- branch/fork/regenerate controls
- end-follow/jump-to-latest behavior
- ABI client / HostBridge integration
- cleanup/disposer lifecycle suitable for plugin scopes

The existing React implementation is the best behavioral oracle, not something to port literally:

- `klanker/apps/web/src/components/ChatConsole.tsx`
- `PowerComposer.tsx`
- `MarkdownMessage.tsx`
- `MarkdownRenderer.tsx`
- `ToolTimeline.tsx`
- `ApprovalReview.tsx`
- `ThinkingAccordion.tsx`
- `UnifiedDiffView.tsx`

`ChatConsole` already demonstrates streaming status, thinking extraction, tool timeline, approval UI, auto-scroll/end-follow, fork/regenerate, and composer integration:

- `ChatConsole.tsx:405-516`
- message rendering around `567-739`

The React markdown renderer uses `react-markdown`, GFM, Prism, and lazy KaTeX:

- `apps/web/src/components/MarkdownRenderer.tsx:1-97`
- dependencies at `apps/web/package.json:17-28`

`lolaplex-ui` itself only has KaTeX and Mermaid, so a real markdown/session component package is still needed.

---

# Bottom line

`agents-design` provides most of the *compiler/checker/digest* primitives L1 needs, and Klanker already has useful state/capability/caller substrate. But current `agents-design html_js` is a document target, not a verified `shadow-wc` plugin artifact, and its five rules are not a complete untrusted-IR safety policy.

The critical work before claiming L1 is:

1. Reconcile `plugin/v1` schema with the architecture document. Add real `plugin.*` handlers to the kernel. Make install host-derived and digest-bound, never trusted-`dist/`. Add a strict L1 IR/HTML/CSS policy. Replace arbitrary `runtime` URLs with host-pinned runtime IDs. Make web-engine safe under Shadow DOM and CSP/no-eval, or keep current interactive IR out of L1. Implement `/plugins/<id>/dist/*` serving, `PluginScope`, `setConfig`, `setInitialState`, `context-request`, and HostBridge. Build the greenfield chat/session custom elements; current `lx-*`/`w-*` inventory supplies display primitives, not the session surface itself.
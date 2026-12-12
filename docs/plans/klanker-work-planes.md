# Eureka work planes → klanker plugin map

Status: scoped 2026-12-12. Reference: `phenomenon0/eureka-engine` shipped web
bundle (`web/app/`, live at phenomenon0.github.io/eureka-engine) — the plane
inventory is enumerated from its compiled assets, not guessed:
`dash`, `desk`/`deskcore`/`deskVoice`, `calendar`, `map`+`places`, `notes`,
`books`+`epub`+`covers`+`BookCover`, `canvas`, `VisualSheet`,
`AudioDawPanel`, `creativeStudioIsland`+`studio-swatches`, `NodeFlowPanel`,
`ThreeSplatViewport`+`threeIsland`, `MaskPaintModal`, plus support surfaces
(`routines`, `schedule`, `digest`, `senses`, `voiceshade`, `models`,
`WidgetView`, `JsonRenderView`, `memlog`, `registry`, `resolve`).

Architecture contract for every plane: **klanker-plugin-architecture.md**
— plugin = UI, capabilities = kernel verbs resolved through the registry
(§10), state in `state.json` + workspace `blobs/`, triggers on the §13.7
bus, weights instance-global (§13.9).

## Coverage

| Eureka plane | Eureka asset | klanker entry | Status |
|---|---|---|---|
| Calendar | `calendar` | `plugin-calendar-view` | scoped (§12.1) |
| Map | `map`, `places` | `plugin-world-map` | scoped (§12.2) |
| Notes | `notes`, `noteTitle` | `plugin-notes` | scoped |
| Work (desk) | `desk`, `deskcore`, `deskVoice` | `plugin-dwa` | scoped |
| Design canvas | `creativeStudioIsland` (UI-gen leg) | `plugin-design-studio` | scoped (§8) |
| Home / dash | `dash`, `digest`, `levels`, `near` | `plugin-home` | **new** |
| Canvas (pinboard) | `canvas`, `canvas.pin` verbs | `plugin-canvas` | **new** |
| Sheet | `VisualSheet` | `plugin-sheet` | **new** |
| Books / library | `books`, `epub`, `covers`, `library` | `plugin-books` | **new** |
| Audio-booth (DAW) | `AudioDawPanel`, `senses/` audio | `plugin-audio-booth` | **new** |
| Studio: image/video/3D | `creativeStudioIsland`, `studio-swatches`, `ThreeSplatViewport`, `MaskPaintModal` | `plugin-studio` | **new** |
| Nodes (flow editor) | `NodeFlowPanel` | `plugin-node-flow` | **new** |
| Meeting suite | (n/a — klanker-native) | `plugin-meet` | **new** (§14.9) |

## Plane specs

### `plugin-home` — dash
Landing surface: workspace digest, open sessions, triggers due, ambient
clock/near state. Tier `shadow-wc` (agents-design IR over store rows).
Provides `file.explore:home` (rank low — it's the fallback surface, not an
opener). Needs nothing beyond core planes in §15. The eureka `digest` and
`levels` assets map to runner.schedule care flows, not to this plugin.

### `plugin-canvas` — spatial pinboard
Infinite canvas pinning notes, artifacts, images, map cards as positioned
cards. Tier `shadow-wc` if IR-expressible, else `iframe-mcp` (pan/zoom perf).
Provides `file.explore:canvas`, `canvas.pin`, `trigger:canvas.card.due`?
(no — pins aren't scheduled; drop that). `canvas.pin` affordances:
`pin`, `unpin`, `arrange`. Needs `file.explore:notes` to resolve pinned
note cards; consumes any `artifact.card` providers. State: `state.json`
`{ cards[{id, ref, x, y, w, h, z}], viewport }`. Eureka `canvas.pin` verb
set is the model.

### `plugin-sheet` — VisualSheet
Spreadsheet-style view over `agents-store` table projections — same
view-over-store contract as calendar (§12.1): it does not own a second
data store. Tier `shadow-wc` for cell grid from IR; a heavy grid may need
`nativeMount`. Provides `file.open:application/x-sheet+json` (`view`,
`edit`), `file.explore:sheet`, `sheet.cell.write`. Needs store projection
read/write. Trigger: `trigger:sheet.row.added` for flow consumers.
State: `state.json` view chrome `{ activeTable, filters, colWidths }`.

### `plugin-books` — library + reader
Eureka ships epub + pdf.js (`web/app/books/vendor/pdf.min.mjs`) reading
public-domain samples with generated covers. klanker version: library tab
over the workspace `blobs` domain — drop epubs/pdfs in, they index into
the suite's docs retrieval (agents-docs leg: conversion + big-doc RAG).
Provides `file.open:application/epub+zip` (`view`), `file.open:application/pdf`
(`view`), `file.explore:library`, `trigger:book.progress`. Needs
`docs.index` (the conversion/RAG capability) for search-inside. Tier
`iframe-mcp` (pdf.js/epub.js is custom JS). OSS refs: epub.js (BSD-2),
pdf.js (Apache-2.0). Covers: optional `media.gen.image` call, never
required.

### `plugin-audio-booth` — DAW-lite
Eureka's `AudioDawPanel`: multitrack capture/edit/stems over the local
audio engines. klanker version sits on the ears/voice stack:
record (mic + WASAPI loopback via agents-ears), clip edit, stem/preview,
export to `blobs/`. Provides `media.audio.record`, `media.audio.edit`,
`file.open:audio/*` (`view`, `edit`). Needs `media.capture`,
`media.gen.audio` (optional), `speech.recognize` for transcript lane.
Tier `iframe-mcp` (WebAudio graph). Desktop surface — this is the desk
companion to `klanker listen`, not a web feature.

### `plugin-studio` — creative suite (image / video / 3D / audio gen)
One plugin, four panels, all behind the same kernel capability contract —
this is where "media players register codecs" lands for generation:

| Capability | Eureka engine ref | Panels |
|---|---|---|
| `media.gen.image` | FLUX.2 / Z-Image (`creative/`) | image gen + MaskPaintModal-style inpaint |
| `media.gen.video` | Wan 2.2 / LTX-2.3 joint A/V | video gen |
| `media.gen.3d` | TRELLIS.2 / IDOL splats | ThreeSplatViewport-style splat/3D view |
| `media.gen.audio` | ACE-Step stems | music/stem gen (booth also consumes) |

Resolution: the host binds each `media.gen.*` to a provider — local engine
on desktop (weights instance-global per §13.9) or a remote jobs endpoint —
and fails loud when unbound (`missing_capability`), never silent-degrades.
Tier `iframe-mcp` (three.js viewport, mask painting). Provides additionally
`file.open:model/gltf-binary`+`splat` view via the 3D panel, and
`media.edit.image` affordances (`inpaint`, `upscale`). State:
`state.json` `{ activePanel, presets[] }`; outputs land in `blobs/` and are
referenced as artifact cards. OSS refs: three.js (MIT), gsplat viewers.

### `plugin-node-flow` — node graph editor
The `flow/v1` DAG editor: `@xyflow/react` canvas, triggers → media/llm/
store nodes → outputs, `{{var}}` interpolation. Editor is pure UI; the
executor is kernel-side, compiling declared triggers to `runner.schedule`
+ event subscriptions. Flows are documents in a `flows/` workspace domain
→ op-log sync for free. Provides `file.open:application/x-flow+json`
(`edit`, `run`), `flow.run`, `file.explore:flows`. Consumed by
`plugin-meet` and any plugin that wants attachable workflows. Tier
`iframe-mcp`. This is the nodes plane AND the AnythingLLM-style workflow
builder — same surface, one entry.

### `plugin-meet` — meeting suite
§11 manifest + the detection work in
`.agents/memory/research/local-media-voice-stack.md`: ConsentStore mic
watcher + process allowlist → `meeting.detected` → configurable popup →
capture (mic + loopback) → streaming STT → transcript/summary/artifacts.
Provides `meeting.detect`, `audio.capture`, `stt.transcribe`,
`meeting.summarize`, `file.explore:meetings`. Needs `media.capture`,
`media.audio.record`, `speaker.diarize` (optional, degrades honestly),
`flow.run` (attachable workflows via node-flow). Surfaces: tab = meeting
browser, overlay = recording HUD + detection popup. Blobs in workspace,
weights instance-global.

## Build order (proposed)

1. `plugin-node-flow` — it unlocks attachable workflows for everything else.
2. `plugin-meet` — exercises the most capabilities; the spike stack is proven.
3. `plugin-home` — cheap IR surface, gives the shell a landing page.
4. `plugin-sheet`, `plugin-canvas` — both store-projection views, share the
   calendar entry's pattern.
5. `plugin-books` — needs the agents-docs conversion leg first.
6. `plugin-studio`, `plugin-audio-booth` — need `media.gen.*` provider
   bindings and desktop capture; heaviest, last.

## Open items for Fabian

- Whether `home` absorbs `digest`/`levels` (eureka's routines/levels
  assets) or those stay care-flow-only in the kernel.
- `media.gen.*` provider binding on this box: no GPU eureka-scale engines
  locally — the honest first binding is a remote jobs endpoint or
  `missing_capability`; name it, don't fake it.
- Eureka's `voiceshade`/`SurfaceVoice` shade assets (idle/hearing/thinking/
  speaking barged error states, day+night) are the ready-made frame set for
  the klanker-desktop ASCII/voice overlay states — license not yet checked.

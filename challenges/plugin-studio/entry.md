---
name: plugin-studio
area: serve
needs: [plugin-web-shell-host]
accept: studio tab generates an image through media.gen.image resolved to a bound provider; with no provider bound the same call returns missing_capability; a generated artifact lands in workspace blobs and opens in the 3D/image viewer panels
surface: any
status: open
evidence: D
board: klanker#309
provenance: docs/plans/klanker-work-planes.md + eureka-engine creative/ (FLUX.2, Wan 2.2, TRELLIS.2, IDOL, ACE-Step) + web/app creativeStudioIsland/ThreeSplatViewport/MaskPaintModal
---

# plugin-studio

The eureka creative suite: one plugin, four panels — image (gen +
inpaint/mask), video, 3D (splat viewport), audio stems — all behind one
capability contract: `media.gen.image | video | 3d | audio`. The host
binds each to a provider (desktop local engine, weights instance-global
per §13.9; or a remote jobs endpoint) and fails loud when unbound. This
is the codec-registry pattern applied to generation.

## Acceptance

With a provider bound: prompt in the image panel → artifact lands in
`blobs/` as a viewable card. Unbind it → the same call returns
`missing_capability`, stated in the surface — no silent remote fallback.
A `.splat`/`.glb` blob opens in the 3D panel; an image artifact opens for
`inpaint`/`upscale` via `media.edit.image`.

## Notes

Tier `iframe-mcp` (three.js viewport, mask painting are custom JS).
On this box there is no local eureka-grade GPU engine — the honest first
binding is a remote jobs endpoint or `missing_capability`; that is a
named limitation, not a bug. `state.json` holds `{ activePanel, presets[] }`
— eureka's `studio-swatches` style presets are the model for preset cards.

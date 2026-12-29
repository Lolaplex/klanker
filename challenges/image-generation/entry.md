---
name: image-generation
area: serve
needs: [plugin-invocation-bridge]
accept: a prompt for a picture yields an image artifact in the chat, and a follow-up edits that same image, with two different providers
surface: any
status: landed
evidence: V
provenance: code check klanker@90e1e5c: no image generation path
---

# image-generation

No path creates images today. The capability registry can already bind one capability to several providers, which fits here: `image.generate` and `image.edit`.

## Acceptance

Generated files appear as artifacts, survive a reload and sync. Without a provider the turn says which setting is missing.

## Notes

Capability plus plugin, no code in the chat core.

Reopened 2026-12-29: `image_gen.py` is a tested library. No capability, tool or chat calls it, so a prompt yields no picture yet. Next: bind `image.generate` and `image.edit` and show the artifact in the chat.

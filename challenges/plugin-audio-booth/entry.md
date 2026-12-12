---
name: plugin-audio-booth
area: serve
needs: [plugin-web-shell-host]
accept: booth tab records mic (desktop: + WASAPI loopback), shows the take on a timeline, cuts/exports a clip to workspace blobs; media.audio.record resolves through the registry and refuses cleanly when capture permission is denied
surface: any
status: open
evidence: D
board: klanker#308
provenance: docs/plans/klanker-work-planes.md + eureka-engine web/app AudioDawPanel; capture stack proven in agents-sandbox/voice-spike (sherpa-onnx + pyaudiowpatch)
---

# plugin-audio-booth

The eureka `AudioDawPanel`: a DAW-lite desk — record, timeline, cut,
export. klanker version sits on the ears/voice stack: capture via
agents-ears (mic + whole-mix WASAPI loopback on Win10; per-app loopback
gated behind OS detection), edit in a WebAudio timeline, export to
`blobs/`. Desk companion to `klanker listen`, not a web-only feature.

## Acceptance

Record a take → waveform appears on the timeline → cut a range → export
writes a real wav into `blobs/` and registers it for `file.open:audio/*`.
Deny capture permission → `media.audio.record` fails loud with the
approval reason, never a silent empty take. `speech.recognize` bound →
the take gains a transcript lane.

## Notes

Tier `iframe-mcp` (WebAudio graph is custom JS). `media.gen.audio`
(stems) is an optional need consumed from plugin-studio's capability set.
Whole-mix loopback captures notification bleed on Win10 — that is stated
in the UI, not hidden.

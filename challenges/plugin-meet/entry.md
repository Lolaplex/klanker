---
name: plugin-meet
area: serve
needs: [plugin-web-shell-host]
accept: a detected mic-hold by an allowlisted meeting process raises the configurable popup; confirming captures mic+loopback, streams a transcript onto the meeting tab, and a summary+artifacts land in the workspace; declining records nothing
surface: any
status: claimed
evidence: M
board: klanker#302
provenance: docs/plans/klanker-plugin-architecture.md §11 + §14.9 + .agents/memory/research/local-media-voice-stack.md (ConsentStore detection, pyaudiowpatch capture, sherpa-onnx spike-proven)
---

# plugin-meet

The meeting notes + recording/transcription/summary suite — the plugin
that exercises nearly every capability. Detection: ConsentStore mic
registry (`LastUsedTimeStop == 0` while an app holds the mic — survives
mute) + process allowlist (Teams/Zoom/Slack/Discord), window titles only
for browser meets. Detection raises a configurable popup; the user
decides. Surfaces: tab = meeting browser (transcript/speakers/summary),
overlay = recording HUD + the popup.

## Acceptance

Hold the mic from an allowlisted binary → `meeting.detected` fires →
popup shows → confirm → mic+loopback capture writes real audio, the
streaming STT lane emits `transcript.delta` onto the tab, and a
summary + artifact cards land in the workspace. Decline → nothing is
captured (no buffer retention). `speaker.diarize` unbound → speaker
labels degrade to honest `SPEAKER` placeholders, never invented names.

## Notes

Tier `iframe-mcp`. Provides `meeting.detect`, `audio.capture`,
`stt.transcribe`, `meeting.summarize`, `file.explore:meetings`. Needs
`media.capture`, `media.audio.record`, `flow.run` (attachable workflows
from plugin-node-flow: e.g. on `meeting.ended` → summarize → note).
Win10 has no per-app loopback — whole-mix captures notification bleed;
that is stated in the HUD, not hidden. Weights instance-global (§13.9),
blobs in the workspace.

---
name: agents-ears
area: cli
needs: []
accept: agents-ears MCP server answers voice.state; ConsentStore watcher emits meeting.detected for a mic-holding process; sherpa KWS fires HEY KLANKER on a wav fixture; a recorded wav transcribes through the streaming ASR lane — all on Windows, stdlib-first, zero cloud
surface: daemon
status: claimed
evidence: M
board: klanker#301
provenance: .agents/memory/research/local-media-voice-stack.md + agents-sandbox/voice-spike bench.py/kws.py (measured 2026-12-12)
---

# agents-ears

The ears package, symmetric to agents-voice (the mouth). Owns the local
media/voice input stack as one suite package: mic + WASAPI loopback
capture (pyaudiowpatch), ConsentStore mic watcher (meeting detection),
sherpa-onnx engine (KWS wake, VAD, streaming + offline ASR, diarization,
punctuation), RapidOCR, sqlite-vec index. Exposes MCP tools + abi stream
topics: `voice.state`, `meeting.detected`, `transcript.delta`,
`screen.ocr`. Zero-cloud posture, stdlib-first like the rest of the suite.

## Acceptance

- `python -m agents_ears serve` answers MCP `voice.state` with engine +
  permission truth.
- ConsentStore watcher: a process holding the mic (LastUsedTimeStop==0)
  emits `meeting.detected` with the binary name; release clears it.
- KWS lane: `out/koice_keywords.txt` (`▁HE Y ▁K LA N K ER`) on the fp32
  gigaspeech-3.3M pack fires on the SAPI `hey_klanker.wav` fixture and
  stays silent on negatives — the measured spike contract.
- A wav file transcribes end-to-end through streaming ASR and emits
  `transcript.delta` rows.

## Notes

Spike already measured: KWS 0.23s detection, MeloTTS RTF ~0.44, streaming
ASR clean — see research note. **Use the fp32 KWS pack**; the `-mobile`
int8 encoder dies on an onnxruntime Reshape bug on Windows. Piper TTS
voice packs fail on the Windows wheel (`no frontend available`) — MeloTTS
packs are the working baked-voice path. Whole-mix loopback only on Win10
(per-app needs Win 20348+). Custom work (voice.state topics, ConsentStore
watcher, keyword authoring UX) is the first-session focus per Fabian.

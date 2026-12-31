---
name: voice-transcript-cleanup
area: web
needs: []
accept: "opt-in post-STT transcript cleanup removes filler words and fixes punctuation via an existing cheap/fast helper model without extra key setup, preserves code identifiers verbatim, and adds zero latency when disabled"
surface: web
status: open
evidence: D
provenance: 1094811
---

# voice-transcript-cleanup

Raw voice dictation arrives messy: filler words ("äh", "ähm", "um", "uh",
"like"), false starts, missing punctuation and broken capitalization. Sending
that straight into the chat makes the model parse noise and makes transcripts
hard to read. A light cleanup pass would help — but every extra step in the
voice chain risks the effortless setup that makes dictation worth using at
all: nobody wants to configure a separate model or API key just to clean up
what they said. The tradeoff is value of light cleanup versus keeping setup
friction at zero.

## Scope

- **Opt-in toggle in Voice/Composer settings:** off by default, or automatic
  only when a cheap helper model is already configured.
- **Reuse the existing helper model pick (`helperPick`)** rather than adding
  another credential — no new key, no new provider setup.
- **Strict minimal-edit system prompt:** strip fillers, fix punctuation and
  capitalization only. Never paraphrase intent, never alter code, file or
  command identifiers — technical terms pass through verbatim.
- **Single-tap undo to raw transcript:** the uncleaned STT text is always one
  tap away before sending.
- **Zero latency and zero cost when disabled:** the toggle-off path is
  bit-identical to today.

## Acceptance

1. Toggle off: zero extra model calls, transcript identical to raw STT output.
2. Toggle on with a cheap helper configured: German and English fillers are
   removed, punctuation and capitalization are fixed, and technical terms,
   file names and code identifiers survive verbatim.
3. Undo restores the raw STT text exactly as captured.
4. When no helper model exists, the feature never blocks dictation and never
   forces extra API key configuration — it degrades to the raw transcript.

## Notes

- Cleanup is strictly post-stop: it runs once on the final transcript after
  recording ends, never during live streaming partials, so streaming stays
  instant and cheap.

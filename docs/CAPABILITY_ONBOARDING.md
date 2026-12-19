# Capability Onboarding Contract (#210)

One contract for how a capability is registered, probed, and surfaced
during first-contact onboarding and later in Settings. A capability is
**never silently absent**: every entry answers with a honest status —
`ready`, `missing`, or `unknown` — plus a remediation hint.

## Registration

Each capability registers one row in the onboarding inventory:

| field | meaning |
| --- | --- |
| `id` | stable machine id (`llm`, `stt`, `tts`, `vectordb`, `mcp`, `wake-word`, `local-models`) |
| `label` | human label for the checklist |
| `status` | `ready` \| `missing` \| `unknown` — never assumed |
| `hint` | one-line remediation (exact install command or settings pane) |
| `resolver` | what answers the probe (see below) |

## Capabilities

### LLM provider

- **Registered**: provider id + optional model name (never the API key —
  keys live in the host vault only).
- **Resolver answers**: provider probe (`/v1/onboarding` probe endpoint)
  → `ok`/`configured`/`unreachable` plus optional model count.
- **Lifecycle events**: `provider.configured`, `provider.tested`.

### STT (`agents-ears`)

- **Registered**: STT provider choice (`groq`, `openai`, `local-whisper`,
  `faster-whisper`).
- **Resolver answers**: whether `agents_ears` is importable and the
  sherpa-onnx/faster-whisper model artifacts are installed
  (`agents-compute downloads --verify`).
- **Lifecycle events**: `stt.ready`, `stt.model_downloaded`.

### TTS (`agents-voice`)

- **Registered**: TTS provider choice (`groq`, `openai`, `azure`, `local`).
- **Resolver answers**: whether `agents_voice` is importable and a local
  voice pack is present when `local` is selected.
- **Lifecycle events**: `tts.ready`, `tts.voice_installed`.

### Vector DB

- **Registered**: vector provider choice (`off`, `local-http`, `fastembed`).
- **Resolver answers**: embedding endpoint reachability / fastembed
  availability.
- **Lifecycle events**: `vectordb.ready`, `vectordb.indexed`.

### MCP servers / skills

- **Registered**: MCP server entries in the host config (name, command
  or url).
- **Resolver answers**: per-server health (`ok` vs unreachable) — the
  same inventory `klanker doctor` prints.
- **Lifecycle events**: `mcp.registered`, `mcp.healthy`, `mcp.unreachable`.

### Wake Word

- **Registered**: wake-word enablement + chosen engine (sherpa-onnx KWS
  or Vosk).
- **Resolver answers**: keyword-spotting model artifact presence
  (`sherpa-onnx-kws` / `vosk-wake-word` downloads in agents-compute).
- **Lifecycle events**: `wakeword.ready`, `wakeword.model_downloaded`.

### Local Model Download Manager

- **Registered**: nothing — the manager itself is the registry
  (agents-compute `#202` catalog).
- **Resolver answers**: per-artifact install state (`idle` /
  `downloading` / `installed` / `failed`) and `check_runnable` verdicts.
- **Lifecycle events**: `model.download_started`, `model.downloaded`,
  `model.verified`, `model.failed`.

## Status semantics

- `ready` — the capability works right now (probed, not assumed).
- `missing` — positively absent (import failed, key absent, artifact
  not installed). Remediation hint is mandatory.
- `unknown` — the OS or host cannot answer without a side effect
  (permissions, reachability). The UI offers a probe/test action rather
  than guessing.

## Wizard integration (#88)

The First-Contact & Capability Setup Wizard renders exactly this
inventory in step 2 (`capabilities`) after naming the primary Herder
(1 User-Klanker default, renameable) in step 1, and summarizes
`ready/total` before launching into the Continuum in step 3. Nothing in
the checklist is a hard blocker — missing capabilities are honest rows
with remediation, never dead ends.

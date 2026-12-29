# deepseek-chat-demo-harvest parity checklist

Source: deepseek-ai/chat-demo (open-sourced DeepSeek chat product).
License check note: verify license in the upstream repo before lifting
any code verbatim (reported MIT, unmeasured at time of writing).
Patterns are fair game regardless.

## Parity rows: chat-demo vs klanker

| area | chat-demo pattern | klanker status | decision | reason | landed artifact |
| --- | --- | --- | --- | --- | --- |
| Streaming | token-level SSE streaming with incremental markdown re-render; abort controller per stream | partial — harness streams, web surface renders coarsely | adopt | incremental render is the polished-path expectation; abort-per-stream maps onto klanker's turn cancellation | unmeasured |
| Message rendering | markdown + syntax-highlighted code blocks, copy-per-block buttons, latex | partial | adopt | copy-per-block and highlighting are mechanical wins, independent of skin | unmeasured |
| Session history | sessions list with server-side persistence, rename, delete, resume | partial — klanker has session bindings + worktrees, web surface history thin | adopt | adjacent to unified-session-history; chat-demo supplies the oracle for what "resume" should feel like | unmeasured |
| Retry / edit | retry regenerates last turn in place; edit rewrites a user message and forks the branch | missing | adopt | branch-on-edit is the honest model for klanker's datom-backed history — no mutation, new branch | unmeasured |
| Model switch | per-conversation model picker, switchable mid-thread | partial — klanker turns pin model per loop spawn | skip for now | klanker's actor-plane + harness spawn model makes mid-thread switch a harness decision, not a UI one; revisit after harness exposes it | n/a |
| Artifacts / intent-ui | structured tool-result rendering (code, files, tables) as first-class blocks instead of raw text | missing | adopt | directly adjacent to intent-ui — chat-demo's block renderer is a concrete oracle for what intent-ui should output | unmeasured |
| Input box | multiline auto-growing input, slash commands, file drag-drop attach | partial | adopt | slash-command surface overlaps goblin-harvest pill grammar — adopt one grammar, not two | unmeasured |
| Stop / regenerate controls | stop button bound to the stream's abort controller | partial | adopt | klanker already has turn cancellation plumbing; the surface control is missing | unmeasured |
| Citations / web results | rendered as inline cards | missing | skip | klanker has no search-provider integration yet; premature | n/a |
| Account/billing UI | login, quota display | n/a | skip | klanker is owner-fleet self-hosted; no billing surface exists or is planned | n/a |

## License check note

Before copying any file verbatim: confirm upstream license in
`deepseek-ai/chat-demo` (LICENSE file at repo root). Patterns and UX
flows documented here are license-independent. Status of verification:
unmeasured — read-through session pending.

## Falsifiability

Rows claiming "chat-demo does X" can be falsified by reading the upstream
repo; rows claiming klanker status can be falsified against
`apps/web/` and the harness loop. Any row may be corrected in place with
a provenance note.

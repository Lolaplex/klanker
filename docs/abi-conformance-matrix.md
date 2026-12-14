# abi/v1 declared-verb conformance matrix

<!-- GENERATED FILE — do not edit by hand.
Regenerate: `py -3.11 -m tests.abi.matrix_report`
Gate: `tests/abi/test_matrix_report.py` fails when a declared verb
has no cell, a cell fails, or a pass cell has no evidence. -->

Every declared verb gets a cell on every measured surface.  Cell
vocabulary: `pass` (evidence-counted), `missing` (declared absent,
reasoned), `forbidden` (declared denied, reasoned), `deferred`
(declared for a later wave, tagged), `unmeasured` (bound but
unexercised).  `pass (n)` counts the evidence pointers (transcripts
and/or test files) pinned in the JSON report.

Backends: `inproc-fake` / `http-fake` are the reference oracle;
`inproc-real` is the shipped kernel.  Surfaces: `http-serve` is the
real relay graft (`/v1/abi/*`); `cli` is the in-process `klanker`
projection; `desktop-rpc` covers the Tauri reverse-RPC `host.*`
providers (the desktop webview renders the React workbench, whose
bindings ride `http-serve`); `mcp` is the planned inbound MCP
projection.

## Summary

| column | deferred | fail | forbidden | missing | pass | unmeasured |
|---|---|---|---|---|---|---|
<<<<<<< HEAD
<<<<<<< HEAD
| inproc-fake | 12 | 0 | 2 | 9 | 78 | 0 |
| http-fake | 12 | 0 | 2 | 9 | 78 | 0 |
| inproc-real | 12 | 0 | 2 | 11 | 73 | 3 |
| http-serve | 12 | 0 | 2 | 4 | 11 | 72 |
| cli | 12 | 0 | 2 | 84 | 0 | 3 |
| desktop-rpc | 7 | 0 | 2 | 4 | 0 | 88 |
| mcp | 0 | 0 | 0 | 101 | 0 | 0 |
| TOTAL | 67 | 0 | 12 | 222 | 240 | 166 |

Declared verbs: **101**.  Real-kernel probe:
32 kernel verbs,
15 verb packs,
53 capability ids across
53 providers.
=======
| inproc-fake | 12 | 0 | 1 | 8 | 78 | 5 |
| http-fake | 12 | 0 | 1 | 8 | 78 | 5 |
| inproc-real | 12 | 0 | 1 | 12 | 76 | 3 |
| http-serve | 12 | 0 | 1 | 5 | 11 | 75 |
| cli | 12 | 0 | 1 | 88 | 0 | 3 |
| desktop-rpc | 7 | 0 | 1 | 5 | 0 | 91 |
| mcp | 0 | 0 | 0 | 104 | 0 | 0 |
| TOTAL | 67 | 0 | 6 | 230 | 243 | 182 |
=======
| inproc-fake | 12 | 0 | 1 | 12 | 78 | 6 |
| http-fake | 12 | 0 | 1 | 12 | 78 | 6 |
| inproc-real | 12 | 0 | 1 | 16 | 77 | 3 |
| http-serve | 12 | 0 | 1 | 9 | 11 | 76 |
| cli | 12 | 0 | 1 | 93 | 0 | 3 |
| desktop-rpc | 7 | 0 | 1 | 9 | 0 | 92 |
| mcp | 0 | 0 | 0 | 109 | 0 | 0 |
| TOTAL | 67 | 0 | 6 | 260 | 244 | 186 |
>>>>>>> 5d2f173 (voice.speak: pack=tts-llbspeak routes to the native worker lane)

Declared verbs: **109**.  Real-kernel probe:
32 kernel verbs,
16 verb packs,
<<<<<<< HEAD
56 capability ids across
56 providers.
>>>>>>> 9d21af6 (feat(ears): agents-ears kernel pack + builtin.meet — detection, capture, transcript)
=======
57 capability ids across
57 providers.
>>>>>>> 5d2f173 (voice.speak: pack=tts-llbspeak routes to the native worker lane)

## Backend matrix (provider × verb)

| pack | verb | declared | inproc-fake | http-fake | inproc-real |
|---|---|---|---|---|---|
| board | `board.issues` | missing | missing | missing | missing |
| board | `board.pin` | ok | missing | missing | unmeasured |
| board | `board.status` | ok | missing | missing | unmeasured |
| board | `board.unpin` | ok | missing | missing | unmeasured |
| docs | `docs.artifacts` | ok | pass (1) | pass (1) | pass (2) |
| ears | `ears.capture` | ok | unmeasured | unmeasured | pass (1) |
| ears | `ears.status` | ok | unmeasured | unmeasured | pass (1) |
| ears | `ears.wake` | missing | missing | missing | missing |
| ears | `meeting.archive` | ok | unmeasured | unmeasured | pass (1) |
| ears | `meeting.events` | ok | unmeasured | unmeasured | pass (1) |
| ears | `meeting.status` | ok | unmeasured | unmeasured | pass (1) |
| ears | `meeting.watch` | ok | unmeasured | unmeasured | pass (1) |
| ears | `speaker.diarize` | missing | missing | missing | missing |
| ears | `stt.listen` | missing | missing | missing | missing |
| ears | `stt.transcribe` | missing | missing | missing | missing |
| files | `files.git` | ok | pass (1) | pass (1) | pass (2) |
| files | `files.grep` | ok | pass (1) | pass (1) | pass (2) |
| files | `files.list` | ok | pass (1) | pass (1) | pass (2) |
| files | `files.read` | ok | pass (1) | pass (1) | pass (2) |
| host | `host.hotkey.*` | deferred @P3+ | deferred | deferred | deferred |
| host | `host.media.*` | deferred @P3+ | deferred | deferred | deferred |
| host | `host.notification.*` | deferred @P3+ | deferred | deferred | deferred |
| host | `host.overlay.hide` | deferred @P3b | deferred | deferred | deferred |
| host | `host.overlay.query` | deferred @P3b | deferred | deferred | deferred |
| host | `host.overlay.show` | deferred @P3b | deferred | deferred | deferred |
| host | `host.overlay.toggle` | deferred @P3b | deferred | deferred | deferred |
| host | `host.selection.read` | deferred @P3 | deferred | deferred | deferred |
| kernel | `approval.get` | ok | pass (1) | pass (1) | pass (1) |
| kernel | `approval.list` | ok | pass (1) | pass (1) | pass (1) |
| kernel | `approval.respond` | ok | pass (1) | pass (1) | pass (2) |
| kernel | `blob.get` | ok | pass (1) | pass (1) | pass (1) |
| kernel | `blob.put` | ok | pass (1) | pass (1) | pass (1) |
| kernel | `blob.stat` | ok | pass (1) | pass (1) | pass (1) |
| kernel | `capability.invoke` | ok | pass (7) | pass (5) | pass (12) |
| kernel | `capability.list` | ok | pass (2) | pass (2) | pass (4) |
| kernel | `capability.pin` | ok | pass (1) | pass (1) | pass (2) |
| kernel | `capability.resolve` | ok | pass (8) | pass (5) | pass (11) |
| kernel | `capability.unpin` | ok | pass (1) | pass (1) | pass (1) |
| kernel | `jobs.call` | ok | pass (1) | pass (1) | pass (2) |
| kernel | `jobs.cancel` | ok | pass (1) | pass (1) | pass (1) |
| kernel | `jobs.catalog` | ok | pass (1) | pass (1) | pass (2) |
| kernel | `jobs.get` | ok | pass (1) | pass (1) | pass (2) |
| kernel | `plugin.disable` | ok | pass (1) | pass (1) | missing |
| kernel | `plugin.enable` | ok | pass (2) | pass (2) | missing |
| kernel | `plugin.get` | ok | pass (1) | pass (1) | missing |
| kernel | `plugin.install` | ok | pass (2) | pass (2) | missing |
| kernel | `plugin.list` | ok | pass (1) | pass (1) | missing |
| kernel | `plugin.reload` | ok | pass (1) | pass (1) | missing |
| kernel | `plugin.uninstall` | ok | pass (2) | pass (2) | missing |
| kernel | `state.get` | ok | pass (2) | pass (2) | pass (4) |
| kernel | `state.patch` | ok | pass (1) | pass (1) | pass (2) |
| kernel | `state.set` | ok | pass (5) | pass (5) | pass (7) |
| kernel | `stream.subscribe` | ok | pass (8) | pass (8) | pass (7) |
| kernel | `system.describe` | ok | pass (2) | pass (2) | pass (4) |
| kernel | `system.health` | ok | pass (2) | pass (3) | pass (2) |
| kernel | `trigger.emit` | ok | pass (1) | pass (1) | pass (1) |
| kernel | `turn.cancel` | ok | pass (2) | pass (2) | pass (2) |
| kernel | `turn.steer` | ok | pass (1) | pass (1) | pass (1) |
| kernel | `turn.submit` | ok | pass (6) | pass (6) | pass (5) |
| keyring | `keyring.list` | ok | pass (1) | pass (1) | pass (2) |
| mcp | `mcp.agents` | ok | pass (1) | pass (1) | pass (2) |
| mcp | `mcp.call` | ok | pass (1) | pass (1) | pass (2) |
| mcp | `mcp.describe` | ok | pass (1) | pass (1) | pass (2) |
| mcp | `mcp.list` | ok | pass (1) | pass (1) | pass (2) |
| mcp | `mcp.mail` | ok | pass (1) | pass (1) | pass (2) |
| mcp | `mcp.peers` | ok | pass (1) | pass (1) | pass (2) |
| memory | `memory.add` | ok | pass (1) | pass (1) | pass (2) |
| memory | `memory.delete` | ok | pass (1) | pass (1) | pass (2) |
| memory | `memory.list` | ok | pass (2) | pass (1) | pass (3) |
| memory | `memory.query` | ok | pass (1) | pass (1) | pass (2) |
| memory | `memory.read` | ok | pass (1) | pass (1) | pass (2) |
| memory | `memory.recall.get` | ok | pass (1) | pass (1) | pass (2) |
| memory | `memory.recall.set` | ok | pass (1) | pass (1) | pass (2) |
| memory | `memory.write` | ok | pass (1) | pass (1) | pass (2) |
| onboarding | `onboarding.apply` | ok | pass (1) | pass (1) | pass (2) |
| onboarding | `onboarding.get` | ok | pass (1) | pass (1) | pass (2) |
| onboarding | `onboarding.providers` | ok | pass (1) | pass (1) | pass (2) |
| secret | `secret.delete` | ok | pass (1) | pass (1) | pass (2) |
| secret | `secret.detect` | ok | missing | missing | pass (1) |
| secret | `secret.get` | forbidden | forbidden | forbidden | forbidden |
| secret | `secret.mediate` | ok | pass (2) | pass (1) | pass (4) |
| secret | `secret.mediate.revoke` | ok | pass (2) | pass (1) | pass (4) |
| secret | `secret.redact` | ok | missing | missing | pass (1) |
| secret | `secret.set` | ok | pass (2) | pass (1) | pass (3) |
| secret | `secret.substitute` | forbidden | forbidden | forbidden | forbidden |
| session | `session.archive` | deferred @P6 | deferred | deferred | deferred |
| session | `session.create` | deferred @P6 | deferred | deferred | deferred |
| session | `session.fork` | ok | pass (1) | pass (1) | pass (2) |
| session | `session.get` | ok | pass (1) | pass (1) | pass (2) |
| session | `session.list` | ok | pass (1) | pass (1) | pass (2) |
| session | `session.notifications` | ok | pass (1) | pass (1) | pass (2) |
| session | `session.switch` | ok | pass (1) | pass (1) | pass (2) |
| skills | `skills.delete` | ok | pass (1) | pass (1) | pass (2) |
| skills | `skills.disable` | ok | pass (1) | pass (1) | pass (2) |
| skills | `skills.enable` | ok | pass (1) | pass (1) | pass (2) |
| skills | `skills.get` | ok | pass (1) | pass (1) | pass (2) |
| skills | `skills.list` | ok | pass (1) | pass (1) | pass (2) |
| skills | `skills.reload` | deferred @P6 | deferred | deferred | deferred |
| skills | `skills.write` | ok | pass (1) | pass (1) | pass (2) |
| usage | `usage.sessions` | ok | pass (1) | pass (1) | pass (2) |
| usage | `usage.stats` | ok | pass (1) | pass (1) | pass (2) |
| voice | `voice.duplex` | missing | missing | missing | missing |
| voice | `voice.speak` | missing | missing | missing | missing |
| voice | `voice.status` | ok | pass (2) | pass (1) | pass (3) |
| voice | `voice.synthesize` | missing | missing | missing | missing |
| voice | `voice.transcribe` | missing | missing | missing | missing |
| workshop | `workshop.hosts` | ok | pass (1) | pass (1) | pass (3) |
| workshop | `workshop.map.get` | ok | pass (1) | pass (1) | pass (3) |
| workshop | `workshop.map.remove` | ok | pass (1) | pass (1) | pass (3) |
| workshop | `workshop.map.set` | ok | pass (2) | pass (1) | pass (5) |
| workshop | `workshop.snapshot` | ok | pass (2) | pass (1) | pass (4) |
| workspace | `workspace.*` | deferred @rev1-review | deferred | deferred | deferred |

## Surface matrix (surface × verb)

| pack | verb | http-serve | cli | desktop-rpc | mcp |
|---|---|---|---|---|---|
| board | `board.issues` | missing | missing | missing | missing |
| board | `board.pin` | unmeasured | missing | unmeasured | missing |
| board | `board.status` | unmeasured | missing | unmeasured | missing |
| board | `board.unpin` | unmeasured | missing | unmeasured | missing |
| docs | `docs.artifacts` | unmeasured | missing | unmeasured | missing |
| ears | `ears.capture` | unmeasured | missing | unmeasured | missing |
| ears | `ears.status` | unmeasured | missing | unmeasured | missing |
| ears | `ears.wake` | missing | missing | missing | missing |
| ears | `meeting.archive` | unmeasured | missing | unmeasured | missing |
| ears | `meeting.events` | unmeasured | missing | unmeasured | missing |
| ears | `meeting.status` | unmeasured | missing | unmeasured | missing |
| ears | `meeting.watch` | unmeasured | missing | unmeasured | missing |
| ears | `speaker.diarize` | missing | missing | missing | missing |
| ears | `stt.listen` | missing | missing | missing | missing |
| ears | `stt.transcribe` | missing | missing | missing | missing |
| files | `files.git` | unmeasured | missing | unmeasured | missing |
| files | `files.grep` | unmeasured | missing | unmeasured | missing |
| files | `files.list` | unmeasured | missing | unmeasured | missing |
| files | `files.read` | unmeasured | missing | unmeasured | missing |
| host | `host.hotkey.*` | deferred | deferred | deferred | missing |
| host | `host.media.*` | deferred | deferred | deferred | missing |
| host | `host.notification.*` | deferred | deferred | deferred | missing |
| host | `host.overlay.hide` | deferred | deferred | unmeasured | missing |
| host | `host.overlay.query` | deferred | deferred | unmeasured | missing |
| host | `host.overlay.show` | deferred | deferred | unmeasured | missing |
| host | `host.overlay.toggle` | deferred | deferred | unmeasured | missing |
| host | `host.selection.read` | deferred | deferred | unmeasured | missing |
| kernel | `approval.get` | unmeasured | missing | unmeasured | missing |
| kernel | `approval.list` | unmeasured | missing | unmeasured | missing |
| kernel | `approval.respond` | unmeasured | missing | unmeasured | missing |
| kernel | `blob.get` | unmeasured | missing | unmeasured | missing |
| kernel | `blob.put` | pass (1) | missing | unmeasured | missing |
| kernel | `blob.stat` | unmeasured | missing | unmeasured | missing |
| kernel | `capability.invoke` | pass (3) | missing | unmeasured | missing |
| kernel | `capability.list` | pass (1) | missing | unmeasured | missing |
| kernel | `capability.pin` | unmeasured | missing | unmeasured | missing |
| kernel | `capability.resolve` | pass (2) | missing | unmeasured | missing |
| kernel | `capability.unpin` | unmeasured | missing | unmeasured | missing |
| kernel | `jobs.call` | unmeasured | missing | unmeasured | missing |
| kernel | `jobs.cancel` | unmeasured | missing | unmeasured | missing |
| kernel | `jobs.catalog` | unmeasured | missing | unmeasured | missing |
| kernel | `jobs.get` | unmeasured | missing | unmeasured | missing |
| kernel | `plugin.disable` | unmeasured | missing | unmeasured | missing |
| kernel | `plugin.enable` | unmeasured | missing | unmeasured | missing |
| kernel | `plugin.get` | unmeasured | missing | unmeasured | missing |
| kernel | `plugin.install` | unmeasured | missing | unmeasured | missing |
| kernel | `plugin.list` | unmeasured | missing | unmeasured | missing |
| kernel | `plugin.reload` | unmeasured | missing | unmeasured | missing |
| kernel | `plugin.uninstall` | unmeasured | missing | unmeasured | missing |
| kernel | `state.get` | pass (1) | missing | unmeasured | missing |
| kernel | `state.patch` | unmeasured | missing | unmeasured | missing |
| kernel | `state.set` | pass (1) | missing | unmeasured | missing |
| kernel | `stream.subscribe` | unmeasured | unmeasured | unmeasured | missing |
| kernel | `system.describe` | pass (1) | missing | unmeasured | missing |
| kernel | `system.health` | pass (1) | missing | unmeasured | missing |
| kernel | `trigger.emit` | unmeasured | missing | unmeasured | missing |
| kernel | `turn.cancel` | pass (2) | unmeasured | unmeasured | missing |
| kernel | `turn.steer` | pass (1) | missing | unmeasured | missing |
| kernel | `turn.submit` | pass (2) | unmeasured | unmeasured | missing |
| keyring | `keyring.list` | unmeasured | missing | unmeasured | missing |
| mcp | `mcp.agents` | unmeasured | missing | unmeasured | missing |
| mcp | `mcp.call` | unmeasured | missing | unmeasured | missing |
| mcp | `mcp.describe` | unmeasured | missing | unmeasured | missing |
| mcp | `mcp.list` | unmeasured | missing | unmeasured | missing |
| mcp | `mcp.mail` | unmeasured | missing | unmeasured | missing |
| mcp | `mcp.peers` | unmeasured | missing | unmeasured | missing |
| memory | `memory.add` | unmeasured | missing | unmeasured | missing |
| memory | `memory.delete` | unmeasured | missing | unmeasured | missing |
| memory | `memory.list` | unmeasured | missing | unmeasured | missing |
| memory | `memory.query` | unmeasured | missing | unmeasured | missing |
| memory | `memory.read` | unmeasured | missing | unmeasured | missing |
| memory | `memory.recall.get` | unmeasured | missing | unmeasured | missing |
| memory | `memory.recall.set` | unmeasured | missing | unmeasured | missing |
| memory | `memory.write` | unmeasured | missing | unmeasured | missing |
| onboarding | `onboarding.apply` | unmeasured | missing | unmeasured | missing |
| onboarding | `onboarding.get` | unmeasured | missing | unmeasured | missing |
| onboarding | `onboarding.providers` | unmeasured | missing | unmeasured | missing |
| secret | `secret.delete` | unmeasured | missing | unmeasured | missing |
| secret | `secret.detect` | unmeasured | missing | unmeasured | missing |
| secret | `secret.get` | forbidden | forbidden | forbidden | missing |
| secret | `secret.mediate` | unmeasured | missing | unmeasured | missing |
| secret | `secret.mediate.revoke` | unmeasured | missing | unmeasured | missing |
| secret | `secret.redact` | unmeasured | missing | unmeasured | missing |
| secret | `secret.set` | unmeasured | missing | unmeasured | missing |
| secret | `secret.substitute` | forbidden | forbidden | forbidden | missing |
| session | `session.archive` | deferred | deferred | deferred | missing |
| session | `session.create` | deferred | deferred | deferred | missing |
| session | `session.fork` | unmeasured | missing | unmeasured | missing |
| session | `session.get` | unmeasured | missing | unmeasured | missing |
| session | `session.list` | unmeasured | missing | unmeasured | missing |
| session | `session.notifications` | unmeasured | missing | unmeasured | missing |
| session | `session.switch` | unmeasured | missing | unmeasured | missing |
| skills | `skills.delete` | unmeasured | missing | unmeasured | missing |
| skills | `skills.disable` | unmeasured | missing | unmeasured | missing |
| skills | `skills.enable` | unmeasured | missing | unmeasured | missing |
| skills | `skills.get` | unmeasured | missing | unmeasured | missing |
| skills | `skills.list` | unmeasured | missing | unmeasured | missing |
| skills | `skills.reload` | deferred | deferred | deferred | missing |
| skills | `skills.write` | unmeasured | missing | unmeasured | missing |
| usage | `usage.sessions` | unmeasured | missing | unmeasured | missing |
| usage | `usage.stats` | unmeasured | missing | unmeasured | missing |
| voice | `voice.duplex` | missing | missing | missing | missing |
| voice | `voice.speak` | missing | missing | missing | missing |
| voice | `voice.status` | unmeasured | missing | unmeasured | missing |
| voice | `voice.synthesize` | missing | missing | missing | missing |
| voice | `voice.transcribe` | missing | missing | missing | missing |
| workshop | `workshop.hosts` | unmeasured | missing | unmeasured | missing |
| workshop | `workshop.map.get` | unmeasured | missing | unmeasured | missing |
| workshop | `workshop.map.remove` | unmeasured | missing | unmeasured | missing |
| workshop | `workshop.map.set` | unmeasured | missing | unmeasured | missing |
| workshop | `workshop.snapshot` | unmeasured | missing | unmeasured | missing |
| workspace | `workspace.*` | deferred | deferred | deferred | missing |

## Notes

- `secret.get` is catalogued `forbidden`: no secret read-back verb
  exists; `pack-verbs.jsonl` pins `resolve → missing` and
  `invoke → missing_capability` on every backend.
- `voice.duplex` is catalogued `missing` forever over abi/v1 SSE —
  the transport cannot carry live browser microphone upstream.
- `voice.transcribe` / `voice.synthesize` are env-measured `missing`
  here: the probe kernel runs a no-credential relay config, matching
  the CI truth (no `GROQ_API_KEY`).
- `host.*` ids are device-supplied over reverse-RPC §9.  The plane
  is proven by `host-rpc-targeting.jsonl` / `host-rpc-plugin-grants.jsonl`
  and `test_e2e_host_rpc.py`; concrete provider ids live in
  `apps/desktop/src-tauri/src/host_rpc.rs` whose Rust suite is not
  runnable in this env (no cargo).
- `unmeasured` cells are intentional and reason-bearing — this file
  is a gate, not a report.

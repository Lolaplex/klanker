# Klankerd Daemon ABI — `abi/v1` (normative)

**Status:** Rev 1.1 — Wave A0 oracle output, corrected by P0 conformance-harness findings (state write schemas, blob params, 416 projection, response invariant, terminal sequencing/`jobs` topic, hop limit 8, strict host-only wire boundary). Pinned against `klanker` @ `9ff47304019a55a3d77eee0f55dfd89bac29c21f` and `agents-relay` @ `e2aff3f0ae6f11eb49f1025eca406f43e819d72e`.
**Machine-readable schemas:** [`schemas/abi-v1/`](schemas/abi-v1/) (JSON Schema draft 2020-12).
**Canonical architecture context:** [`../plans/megaplan.md`](../plans/megaplan.md) Rev 1; this file is the normative wire/verb contract for Wave A1+ implementation. Where prose and schema disagree, the schema files win.

---

## 1. Scope, versioning, non-goals

- The protocol token family is **`abi/v1`** — no product prefix. `schema` fields carry `"abi/v1"`, the plugin manifest carries `"plugin/v1"`, the route inventory carries `"abi/v1/route-inventory"`.
- `klankerd` is initially an **in-process kernel module and dispatcher inside `klanker serve`**, not a separate daemon process (megaplan §3.1). The ABI is written as if the process boundary already existed, so that extraction later is mechanical: no verb may depend on in-process shared memory, ambient caller identity, or Python object identity.
- **Terminology:** "quick-ask overlay" / "window overlay" means the floating UI surface (Dumbo lineage). It never refers to the Cordis *module overlays* installed by `src/klanker/overlay.py` into `AGENTS_MODULES_DIR`.
- **Non-goals for v1:** duplex audio transport, JSONL stdio binding (allowed later without verb changes), REST resource elegance, total cosmetic parity with the legacy React shell.

## 2. Transport and the HTTP ownership seam

Canonical transport: local HTTP + SSE, matching the existing stdlib relay, browser shell, reverse proxies, and tests. The ABI itself is transport-independent.

For waves A1–P5 the ABI mounts through **`klanker`'s existing `mgmt.py` graft onto `agents-relay`'s HTTP server** (`adapter.TurnHandler` subclassing, `src/klanker/mgmt.py:1609-1647`). Existing `/v1/*` routes keep working untouched. The dispatcher itself stays transport-agnostic so `klanker serve` can later invert ownership (owning the front door, mounting relay handlers underneath) without changing any verb contract.

### 2.1 Canonical HTTP binding

| Wire route | Binding |
|---|---|
| `POST /v1/abi/call` | Unary verb invocation. Body = request envelope; response = response envelope. Long-running verbs return `operation_id` immediately. |
| `GET /v1/abi/stream` | `stream.subscribe` SSE binding. Query params select topics, cursor, optional operation filter. |
| `PUT /v1/abi/blobs` | `blob.put` binary upload. Response carries the content-addressed `sha256`. |
| `GET /v1/abi/blobs/{sha256}` | `blob.get` binary download with `Range` request support: satisfiable ranges answer 206; an unsatisfiable range answers **HTTP 416 carrying the abi error envelope with code `invalid_request`** and `details.range` echoing the offending range (binding-level projection refinement of the §4 table). |
| `GET /v1/abi/host-rpc/stream` | Authenticated reverse-RPC SSE downstream for desktop hosts (§9). |
| `POST /v1/abi/host-rpc/respond` | Reverse-RPC upstream `rpc-res`/`rpc-register` POST channel. |
| `GET /v1/abi/health` | `system.health` GET-shortcut, unauthenticated probe shape. |
| `GET /v1/abi/describe` | `system.describe` GET-shortcut. |
| `/next/*` | Greenfield web shell static serving behind the `KLANKER_WEB_SHELL=next` flag (vendored `apps/web-shell/dist` → `src/klanker/_web_next`). |
| `/plugins/<id>/dist/*` | Plugin bundle serving with strict CSP headers and canonical path-jailing inside `<ws>/plugins/<id>/dist/`; symlinks/reparse points denied; no `allow-same-origin` for L2 iframes. |

Legacy `/v1/*` endpoints become **measured compatibility adapters** over the same dispatcher (§10). Adapter behavior is conformance-tested, not assumed.

## 3. Envelope, scope, caller auth, attenuated grants

Schema: [`schemas/abi-v1/envelope.schema.json`](schemas/abi-v1/envelope.schema.json).

### 3.1 Request envelope

```json
{
  "schema": "abi/v1",
  "verb": "turn.submit",
  "scope": {"workspace_id": "ws-…", "session_id": "…", "host_id": "…", "device_id": "…", "persona_id": "…"},
  "params": {},
  "idempotency_key": "optional-but-required-for-retryable-mutations",
  "caller": {"id": "…", "class": "operator-ui", "grants": ["…"]}
}
```

- `scope.workspace_id` is mandatory. `session_id`, `host_id`/`device_id`, `persona_id` are verb-dependent. Projections may infer conveniences but must pass explicit scope to the daemon — no ambient scope.
- `idempotency_key` is required for retryable mutating operations; replays of a key return the original operation handle/result.
- Every invocation emits one `trace_id` (receipt id) regardless of outcome.

### 3.2 Response envelope

```json
{"schema": "abi/v1", "ok": true, "result": {}, "operation_id": "…", "trace_id": "…"}
```

or on failure:

```json
{"schema": "abi/v1", "ok": false, "trace_id": "…", "error": {"code": "missing_capability", "message": "…", "details": {}, "retryable": false}}
```

Potentially long-running verbs return an operation handle (`operation_id`/`turn_id`/`job_id`); unary results are reserved for reads and deliberately short operations. This makes cancellation, progress, reconnect, auditing, and UI projections uniform.

### 3.3 Caller classes

`caller.class` is one of `operator-ui`, `cli`, `mcp-agent`, `remote-device`, `plugin-t1`, `plugin-t2`. The class plus the authenticated identity determine the default grant ceiling; grants only ever attenuate downward from that ceiling. The legacy `ws_member` device-role gates in `agents-relay` (deny workdir/policy fields, acp-only provider scrubbing, workspace allowlists) are the precedent the kernel generalizes.

**`caller` is never client-asserted.** On authenticated transports (HTTP, reverse-RPC) the kernel derives identity, class, and grant ceiling from the transport credential (bearer token, cookie session, device key) and MUST overwrite any client-supplied `caller` field before dispatch. The field exists in the envelope schema because in-process bindings (CLI, MCP, tests) pass it explicitly and audit records carry it — it is kernel-injected metadata, never caller-controlled input.

### 3.4 Trust tiers and the webview security boundary

Enforced literally (megaplan §4.8, plugin-architecture Rev 4 §7):

- **L0 (`css-only` or first-party bundled `shadow-wc`):** CSS themes/assets, or Svelte-compiled custom elements bundled with klanker/lolaplex-ui (e.g. built-in Chat, `ws.dumbo-prompt`).
- **L1 (workspace agent-generated `shadow-wc`):** strictly `agents-design` `compiled-ir` with verified `irSha256`, 5 fail-closed rules passed, zero custom JS. Caller class `plugin-t1`.
- **L2 (third-party, MCP app, any custom-JS workspace plugin):** mandatory `<iframe sandbox="allow-scripts">` — opaque `null` origin, NEVER `allow-same-origin` — strict CSP (`default-src 'none'; connect-src 'none'` by default), `AppBridge` `postMessage` JSON-RPC. Caller class `plugin-t2`.

Hard requirements:

1. **`secret_get` is removed from Tauri webview IPC** before any Tier-1 plugin loads in desktop. Rust mediates the OS keyring on behalf of the host vault/daemon directly; only non-secret status/set/delete flows are exposed through operator-authenticated mediation.
2. **Plugins never receive operator bearer tokens** (`RELAY_WEB_TOKEN`/`RELAY_SECRET`). Every plugin call passes a scoped grant bound to `(plugin_id, workspace_id, approved_capabilities)` enforced server-side.
3. Plugins never receive raw private keys, provider tokens, unrestricted filesystem, shell, network, microphone, or loopback audio. First use of permission-gated providers prompts once per workspace and persists the decision.

## 4. Error taxonomy and HTTP status projection

HTTP status is a **projection** of the error code, never the source of truth. SSE error events carry the same shape. Schema: `envelope.schema.json#/$defs/error`.

| code | HTTP | retryable default | meaning |
|---|---|---|---|
| `unauthorized` | 401 | false | missing/invalid credentials |
| `forbidden` | 403 | false | authenticated but grant does not cover the verb/scope |
| `not_found` | 404 | false | scoped object does not exist |
| `invalid_request` | 400 | false | schema/semantic rejection |
| `conflict` | 409 | false | optimistic-concurrency or generic state conflict (`expected_rev` mismatch) |
| `missing_capability` | 503 | false | no provider satisfies the capability/affordance — honest absence, never a fake fallback |
| `ambiguous_capability` | 409 | false | multiple providers, no explicit pin/target; structured candidates attached |
| `provider_unavailable` | 503 | true | provider resolved but unreachable/failed |
| `host_offline` | 503 | true | `session:host` target host is offline; fail loud, never silently local |
| `wip_unpushed` | 409 | false | host switch would strand unpushed work; requires explicit `force` |
| `lease_conflict` | 409 | true | run-lock lease for (workspace, session) held by another run |
| `hop_limit` | 508 | false | `X-Klanker-Hop` loop guard tripped during multi-host forwarding |
| `cancelled` | 409 | false | operation was explicitly cancelled (also the terminal stream state) |
| `timeout` | 504 | true | operation or reverse-RPC deadline exceeded |
| `internal` | 500 | false | kernel bug; always emits a trace receipt |

SSE framing: an `event: error` frame carries `{"event":"error","error":{…same shape…}}` and never silently terminates the stream without a terminal frame when an operation was in flight.

## 5. Kernel verbs (10 areas)

The kernel ABI is small, stable, mandatory. Every conforming daemon implementation must understand these. Schemas live in `schemas/abi-v1/<area>.schema.json`.

**Unknown or malformed verbs fail with `invalid_request`** — `missing_capability` is reserved for provider-resolution absence on `capability.invoke`, never for an unrecognized kernel verb.

### 5.1 `system.*` — [system.schema.json](schemas/abi-v1/system.schema.json)
- `system.health` → `{status: warming|ready|degraded, checks[], host_id}`. Readiness truth; subsumes `/health` and `klanker doctor`.
- `system.describe` → `{abi_version, kernel_verbs[], verb_packs[], host_id, device_id, capabilities_summary}`. The discovery verb; subsumes `/v1/discover` and `/v1/capabilities`.

### 5.2 `turn.*` — [turn.schema.json](schemas/abi-v1/turn.schema.json)
- `turn.submit` — long-running by default; returns `{operation_id, turn_id, host_id, stream_cursor}` immediately. Honors `session:host` forwarding, run-lock leases, hop-count loop guard. Retryable submits must carry `idempotency_key`.
- `turn.steer` — mid-run injection (supersedes `/v1/inject`).
- `turn.cancel` — explicit cancel by `turn_id`/`operation_id`/`session_id` (supersedes `/v1/chat/stop`). Closing an EventSource is never the only cancellation mechanism.

### 5.3 `stream.subscribe` — [stream.schema.json](schemas/abi-v1/stream.schema.json)
One multiplexed typed event stream; see §8 for the full contract.

### 5.4 `jobs.*` — [jobs.schema.json](schemas/abi-v1/jobs.schema.json)
`jobs.catalog` (schema introspection mandatory, no hidden shell execution), `jobs.call` (returns `job_id`+`operation_id`; subsumes legacy `/v1/jobs` creation and klanker routines/bg sessions), `jobs.get` (status + bounded log tail), `jobs.cancel` (explicit; today cancellation only rides chat-stop/steer files — the ABI closes that gap). Terminal state streams as `job_end`.

### 5.5 `capability.*` — [capability.schema.json](schemas/abi-v1/capability.schema.json)
`capability.list`, `capability.resolve` (side-effect free), `capability.invoke` (resolution + permission checks + workspace overrides + secret/media/device mediation + dispatch), `capability.pin`/`capability.unpin` (workspace-scoped overrides). Resolution results are exactly `ok|missing|ambiguous|forbidden` — `ambiguous` is a picker in UI projections and structured candidates for non-UI callers.

### 5.6 `state.*` — [state.schema.json](schemas/abi-v1/state.schema.json)
`state.get`/`state.set`/`state.patch` with explicit `storage_class`, `expected_rev` optimistic concurrency (`conflict` on mismatch), atomic writes, and `strip` ephemeral-rule metadata. See §7.2 for the storage-class table.

### 5.7 `blob.*` — [blob.schema.json](schemas/abi-v1/blob.schema.json)
`blob.put`/`blob.get`/`blob.stat`; content-addressed sha256; HTTP binding supports byte ranges. Distinct from workspace files/docs/uploads and turn artifacts (those are `files.*`/`docs.*`).

### 5.8 `plugin.*` — [plugin.schema.json](schemas/abi-v1/plugin.schema.json)
`plugin.list`/`get`/`install`/`enable`/`disable`/`uninstall`/`reload`. Core-owned even when rendered through plugin mechanics. Install validates `plugin/v1`, verifies provenance/grants, atomically registers `provides` rows; verb/capability collision (same id, different shape) aborts install loud **before** side effects — identical declarations dedupe. Teardown is reversible: DOM, CSS, listeners, subscriptions, network work all disappear (disposer semantics).

### 5.9 `approval.*` — [approval.schema.json](schemas/abi-v1/approval.schema.json)
`approval.list`/`get`/`respond` (+ `remember`/pattern for persistent allowlist). The approval inbox is core control plane; harness-side request ingress stays an internal authenticated channel, never an operator/plugin verb.

### 5.10 `trigger.emit` — [trigger.schema.json](schemas/abi-v1/trigger.schema.json)
Declared external event input; delivery at-least-once and workspace-local. Subsumes `/v1/webhook/<hook>`, `/v1/alert`, `/webhook/alert`. The trigger catalog/scheduler is core infrastructure even when payloads originate from plugins.

## 6. Versioned domain verb packs

Core control-plane capabilities are catalogued with schemas and availability, and invoked through `jobs.call` or `capability.invoke` rather than endlessly expanding the kernel dispatcher. Initial packs:

| pack | coverage | notes |
|---|---|---|
| `session.*` | list/get/create/archive/fork, `session:host` binding, failover/takeover, inbox/handoffs, notifications inbox | subsumes `/v1/workspaces/<ws>/personas/*/sessions*`, `/v1/klanker/sessions/fork`, inbox + notification routes |
| `memory.*` | typed memory query/write (agents-memory), recall config | subsumes `/v1/klanker/memory*`, `/v1/klanker/recall` |
| `skills.*` | list/get/write/delete/reload | subsumes `/v1/klanker/skills*`; delete is destructive → approval-gated |
| `mcp.*` | list/describe/call external connectors, ACP install/auth flows, a2a mail/peers | subsumes `/v1/providers/agents*`, `/v1/a2a/*` |
| `usage.*` | instance ledger, traces, stats | subsumes `/v1/traces`, `/v1/klanker/stats` |
| `keyring.*` / `secret.*` | status and **host-mediated use only** — never raw private key or bearer disclosure | subsumes `/v1/providers/secret` writes; no read-back verb exists |
| `files.*` / `docs.*` | workspace files/docs/uploads, git projections, turn artifacts | distinct from content-addressed `blob.*`; subsumes `/v1/klanker/files*`, `/v1/klanker/git`, `/v1/workspaces/<ws>/artifacts*` |
| `onboarding.*` | first-run readiness, provider choices, initial host/workspace setup | subsumes `/v1/onboarding`, `/v1/model`, `/v1/providers*` |
| `voice.*` | `voice.transcribe`, `voice.synthesize`; later duplex session operations | **`voice.duplex` stays honestly `missing` over SSE** — SSE cannot carry live browser microphone upstream; v1 voice is push-to-talk/batch. `voice.duplex | (speech.recognize & speech.synthesize)` remains an explicit disjunction: absence of duplex does not imply the pair. |
| `host.*` | selection/clipboard/overlay/hotkey/notification/media operations, device/hub/pairing/remote-mount administration, presence | supplied by the active host projection over reverse-RPC (§9); also absorbs the hub/device/pairing control plane |
| `workshop.*` | aggregate map/presence projections, synced `map:*` arrangement | lands with wave A5 |
| `workspace.*` | workspace lifecycle (create/list/get/patch/archive/restore/delete), sharing/membership, sync policy | gap flagged by the A0 inventory — workspace CRUD is too large for `session.*` or `files.*`; absorbed into megaplan §4.2 at Rev 1 review |

**Resolved gap (A0 oracle output):** the inventory showed workspace lifecycle had no pack in megaplan §4.2's initial list; the megaplan now carries the `workspace.*` core pack above.

## 7. Multi-host forwarding, leases, storage classes

### 7.1 Forwarding and leases

- Every session carries a **`session:host` binding**. Turn dispatch resolves the binding; when the target host is not this daemon, the kernel forwards the invocation and increments the hop counter.
- The **`X-Klanker-Hop`** wire header (mirrored as `hop_count` in verb params) is the loop guard: the limit is **8 hops**; `hop_count > 8` fails with `hop_limit` (508). This preserves the `/v1/remote/<id>/<path>` proxy behavior.
- A bound host that is unreachable fails with **`host_offline` (503)** — fail loud, never silently fall back to local execution.
- Host switches checkpoint first; unpushed work fails the switch with **`wip_unpushed` (409)** unless the caller explicitly passes `force` (workspace-owner-gated). Failover/takeover is always explicit, never automatic.
- Concurrent runs on one (workspace, session) pair hold a **run-lock lease**; contention fails with **`lease_conflict` (409)**. Lease acquire/renew/release rides the sync fabric, not the ABI verb surface.

### 7.2 Storage classes

| class | backing store | cross-host sync | examples | plugin access |
|---|---|---|---|---|
| `local-ui` | `<ws>/ui/workspace-state.json`, `<ws>/plugins/<id>/state.json` (atomic rename) | never synced by default | open tabs, ribbon order, overlay bounds, favorites, view chrome | own scope only |
| `synced-store` | `<ws>/store.db` datoms (agents-store + agents-sync op-log) | synced under `workspace.json` `sync_policy` | session/message projections, `map:*` positions, calendar, `board:project` pins | explicitly granted projections only |
| `host-only` | `<host>/…` never-sync boundary | strictly forbidden across the wire | vault secrets, `keys/`, `users.json`, pairing/hubs, provider manifests, `<ws>/run/`, `host_paths.json` repo-paths | none — ever |

`state.*` requires the caller to name the storage class; there is no ambient third state pile. Ephemeral keys marked by `strip` rules never persist into synced-store.

**`host-only` never crosses the wire, for any caller class, in either direction.** The strictest reading is deliberate: network transports (HTTP, reverse-RPC) fail closed with `forbidden` on `host-only` state access even for operator credentials — the never-sync boundary is meaningless if the same secrets are one authenticated HTTP call away. In-process local bindings (CLI, control-plane mediation running inside the daemon host) may access `host-only` state because they already execute within the trust boundary that owns the vault. Plugin caller classes are denied `host-only` on every binding, in-process included.

## 8. Streaming, cancellation, reconnect

Schema: [stream.schema.json](schemas/abi-v1/stream.schema.json).

1. `stream.subscribe` opens one multiplexed SSE stream with per-topic filters (`turn`, `ui-state`, `plugin`, `presence`, `workshop`), an optional resume `cursor`, and an optional operation filter.
2. Each topic opens with a **baseline** carrying `(generation, seq, cursor)` plus a full snapshot; subsequent frames are typed **deltas** (`append|insert|remove|patch|replace`) with monotonically increasing `seq` per generation.
3. A sequence gap, generation mismatch, overflow, or expired cursor causes an **explicit baseline replace** — never a silent patch attempt.
4. `turn_end`/`job_end` compaction may omit already-streamed payload but **must** emit a terminal settled event. Terminals ride their **owning topic** (`turn_end` → `turn`, `job_end` → `jobs`) and carry `generation`/`seq`/`cursor` like every frame, so gap detection covers terminals — a client can always tell whether it missed a terminal event. Cancellation surfaces as a terminal event with the `cancelled` error code.
5. **The law: `incremental == recompute`** — DOM/state after delta application must equal a fresh render of final persisted state. This is a conformance-tested differential property.
6. Topic rollout is incremental: `turn`+`jobs` in A1/P1, `ui-state`+`plugin` in A2/P2, `presence`+`workshop` in A5.
7. Multi-host reconnect: attaching to a run follows the run's **executing host** (the legacy `/v1/runs/stream` behavior), not the local empty active table.

## 9. Desktop reverse-RPC wire spec (`host.*`)

Schema: [reverse-rpc.schema.json](schemas/abi-v1/reverse-rpc.schema.json).

`klankerd` is the HTTP server; Tauri desktop is a client. Host-provided capabilities (`host.selection.read`, `host.overlay.*`, `host.hotkey.*`, notifications, local desktop media) must be invocable **without** a second unauthenticated callback bridge — `dumbo/server.rs` is retired, not ported.

Wire protocol, patterned after the proven `agents-relay` `channel.py` SSE-downstream + POST-upstream design:

1. Desktop opens one authenticated SSE connection to `GET /v1/abi/host-rpc/stream`, then immediately sends `rpc-register` (upstream POST) listing its `host.*` capability providers tagged with its `device_id`.
2. The daemon dispatches invocations as **`rpc-req`** frames on the SSE downstream, keyed by `(device_id, req_id)`, carrying `capability_id`, `params`, `timeout_ms`.
3. Desktop answers with **`rpc-res`** via `POST /v1/abi/host-rpc/respond` — `ok`+`result` or the shared abi/v1 error shape.
4. **`rpc-heartbeat`** runs in both directions; a missed heartbeat window marks the device's providers `missing` until reconnect. On reconnect the desktop re-registers; stale `req_id`s are answered with `timeout` or dropped.
5. **`rpc-cancel`** (daemon→desktop) cancels an in-flight request; the desktop must still answer `rpc-res` with the `cancelled` error code.
6. **Targeting rules:** callers pass an explicit `device_id`, or resolution targets the sole active local desktop. Zero connected desktops → resolution `missing`; multiple untargeted matches → `ambiguous`. Plugins cannot invoke host capabilities without a grant covering them.

## 10. Legacy route migration summary

Full machine-readable inventory: [`schemas/abi-v1/route-inventory.json`](schemas/abi-v1/route-inventory.json) — **149 wire routes**, every one classified. Counts:

| owner | kernel | adapter | core-pack | reject | total |
|---|---|---|---|---|---|
| klanker (mgmt graft + hooks) | 9 | 1 | 25 | 0 | 35 |
| agents-relay | 18 | 17 | 77 | 2 | 114 |
| **total** | 27 | 18 | 102 | 2 | 149 |

Summary of the classification logic:

- **kernel (27):** verbs the kernel dispatcher owns directly — turns/streams/jobs/approvals/state/blobs, the multi-host forwarding+lease fabric, and the wire-internal sync/host-switch fabric (kernel-owned machinery that never becomes a verb).
- **adapter (18):** wire routes kept as measured compatibility shims over kernel verbs — `/v1/turn`, `/v1/stream`, `/v1/chat/stream|stop`, `/v1/inject`, `/v1/events`, `/v1/runs/stream`, `/health`, auth/session routes, discovery/capability probes, trigger ingress, CORS. Conformance-tested, retired or versioned at P6 cutover.
- **core-pack (102):** domain surfaces migrating into versioned verb packs — workspace/persona/session CRUD, providers/model/onboarding, voice, notifications, push, hub/device/remote administration, memory/skills/files/git/stats, artifacts, store access.
- **reject (2):** the React static shell at `/` and its asset fallthrough (superseded by `/next/*`, retired at cutover) — dropped as ABI surface, kept only as the temporary compatibility oracle.

P1a turn-adapter invariant: legacy turn routes keep their outer wire behavior (validation, auth/ws-member denial, remote forwarding, lease acquisition, response shapes, SSE replay/ping/grace rules) in agents-relay, while admitted executions are submitted into the same in-process kernel turn registry as `turn.submit`. `turn.cancel`/`turn.steer` and `/v1/chat/stop`/`/v1/inject` are therefore bidirectional control projections, not parallel registries. `/v1/runs/stream` deliberately remains a legacy replay projection because its 2000-event per-run buffer, attach frame, ping cadence, client run id, and post-completion grace semantics are not the `stream.subscribe` topic contract; its contents are fed from the kernel execution stream on the executing host. Legacy-only execution fields (provider/model/workdir/turn mode/ACP options, empty-session/empty-workspace resolution, buffered unary behavior) are an abi/v1 Rev 1.1 contract gap. During the migration they ride as explicit in-process adapter mediation, accepted only on the daemon-internal legacy binding, never as client-extensible abi/v1 input; P6 must either specify them or retire them with the legacy surface.

Notable migration nuances recorded per-route in the inventory: ws-member attenuation precedents, spoke/hub degraded-presence honesty (klanker#183), operator-only gates (jobs, ACP install, pairing), the `/v1/ws/invite` dual-implementation hazard (relay-native mint vs klanker spoke proxy), duplicate push subscribe/unsubscribe aliases, and the absence of any wire-level job-cancel route today.

---

*End of abi/v1 Rev 1. Wave A0 acceptance: every existing wire route has an explicit mapping (§10 + inventory); no unowned state (§7.2), no unaddressed reverse-call path (§9), no hidden ambient scope (§3.1).*

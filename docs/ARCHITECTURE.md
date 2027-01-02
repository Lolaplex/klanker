# Suite architecture

Canonical layering of the Lolaplex agent suite. Ground truth is the
running code; this file names the modules that own each contract so a
claim can be re-verified with `git grep`.

```
 surface   klanker            CLI / Web (apps/web) / Desktop (apps/desktop)
 gate      agents-harness     runner.loop + session_gate (pre-exec bind)
 hub       agents-relay       channel, pairing, leases, /v1/remote proxy
 transport agents-sync        opdist op-log envelopes + peer cursors
 log       agents-store       store.db: datoms, HLC ord, v_current views
 root      agents-workspace   Host/Workspace split, workspace.json, vault
 contract  agents-wire  pure-stdlib op-log wire contract, canonical JSON, HLC, signing profile
```

A turn flows top-down: klanker resolves the workspace, the harness runs
the loop, host-local tools bind the session to this host, and state
moves between machines only as store op-log envelopes over the relay
hub channel. Nothing else crosses the wire.

## Execution devices

`ownership.project_user_fleet` separates a user's machines, historical
bindings and channel credentials. `fleet.compile_fleet_projection` is the
pure projection. A machine can have several credentials; the local host
can execute without any. `sync_hosts` represents channel membership, not
the list of machines to display. Never copy the picker back into the ACL.

Relay combines scoped transport rows. Klanker projects those rows for the
workspace hosts endpoint, sidebar and `workshop.hosts`. `device_id` is the
switch target; optional `aliases` describe older spellings of that target.
An alias is not a grant. Dispatch checks the binding against the current
fleet and workspace before choosing a channel. An offline target remains
visible; a rejected binding must not silently run on another machine.

Upgrade `agents-workspace` and `agents-relay` before Klanker. The Python
and desktop config writers coordinate on `run/agents.json.lock`. If host
config is malformed, preserve it and recover the known identity rather
than minting a replacement. The fleet projection does not require deleting
historical machine rows or revoking every credential on a machine.

## Wire, attestation, A2A, and control-plane contracts

### agents-wire — signed bytes at the boundary

`agents-wire` owns the canonical cross-repo wire contracts: canonical JSON,
hybrid-logical-clock ordering, signed op-log frames, signed workspace grants,
Ed25519 signer ACL/trust rules, revocation envelopes, snapshots, A2A message /
claim envelopes, keywrap, and E2E frame sealing. Klanker verifies op-log auth
at the receiving ingest gate; the relay/hub remains frame fan-out and never
becomes the semantic trust authority. `oplog_auth.py` is the current klanker
integration shim for that contract, including mixed-fleet grace counting,
strict `KLANKER_REQUIRE_SIGNED_OPS=1`, and post-cutoff signer refusal without
rewriting pre-cutoff history.

### agents-attest — identity claims, never authorization

`agents-attest` is the signed identity-graph statement layer: attestation v1,
subject assertions, and predicates such as `vouch`, `knows`, `operates`, and
`member-of`. It deliberately contains zero authorization logic. Relay pairing
currently mints/verifies `operates` statements for paired host devices (#378);
board/sync/policy consumption is Wave-0 follow-up (#379). A grant that gates
bytes or workspace membership stays in `agents-wire`/relay — it is not an
attestation predicate.

### Inter-persona A2A lane

The A2A lane is split by responsibility:

- `src/klanker/a2a_store.py` — append-only signed `a2a_msg:*` / `a2a_claim:*`
  datoms; immutable envelopes are facts, flat attrs are projections, and
  every write enters the ordinary op log in one ingest transaction.
- `src/klanker/a2a_dispatch.py` — autonomous wake execution: pending
  discovery, workspace/conversation pause state, fenced claim leases,
  untrusted-input fencing, hop caps, retries, dead letters, reply minting,
  and routing to the computer where the message was written. On by default, `KLANKER_A2A_DISPATCH=0` stops it.
- `src/klanker/a2a_ops.py` — shared operator semantics and validation for
  send/list/pause/resume/retry/failure operations.
- `src/klanker/a2a_http.py` — workspace-scoped authenticated HTTP surface
  under `/v1/workspaces/<ws>/a2a/*`.
- `src/klanker/a2a_cli.py` — `klanker persona` operator commands.
- `apps/web` — Agent Threads UI, workspace and per-thread Kill-Switch,
  retry affordances, and thread inspection.

The dispatcher executes replies through the owning harness/session plane but
the signed envelope remains the durable cross-device fact. A2A input is
untrusted data until policy and session execution accept it; signatures prove
origin and integrity, not permission to act.

### LoopGovernor — adaptive harness control

`agents-harness` owns `runner/loop_governor.py` and integrates it in
`runner/loop.py`. Productive tool rounds auto-extend in quanta; repeated
invocations, cache hits, repeated observations, or no-progress rounds raise
the stall score; consecutive error rounds trip a circuit breaker; explicit
caps and the unbounded emergency cap remain hard stop rails. The governor
emits checkpoint sideband state instead of hiding continuation inside prompt
prose. Klanker surfaces this state but must not reimplement the control loop.

### Slimming ownership boundaries

Several modules currently living in klanker are extraction candidates, not
permanent product-shell scope. Directional ownership:

- `agents-workspace` — `actorplane.py`, `userplane.py`, `linkguard.py`, and
  git identity/path-root primitives.
- `agents-store` — `store_domains.py`, inbox/artifact/memory file→datom
  projection logic, and A2A store-domain registration.
- `agents-sync` — `oplog_auth.py`, `e2e_plane.py`, blob/oplog/user/workspace
  sync runtimes and transport reconciliation.
- `agents-relay` — `remote_dispatch.py`, notification delivery, leases, hub
  RPC, device pairing, grants, and relay channel policy.
- klanker — adaptive shell, CLI/prompt/serve composition, onboarding,
  routines, plugin host, thin management glue, `apps/web`, `apps/desktop`.

Move code in vertical slices with temporary re-export shims. Do not fork
semantics during extraction: one implementation moves, callers keep working,
and tests pin the boundary before the shim is deleted.

## agents-workspace — the host/ws boundary (repo `agents-workspace`, package `agents_workspace`)

- One host root per machine: `AGENTS_HOST_DIR`, default `~/.agents`.
  It holds infrastructure only — `keys/`, `secrets/`, `run/`, `cache/`,
  `logs/`, `clients/`, `providers/`, `mcp/`, `agents.json`,
  `users.json`, `host_paths.json`.
- Every data workspace lives at `<host>/workspaces/<id>` and is
  selected by id (`AGENTS_WORKSPACE`), never by a process-global root.
- The user plane is orthogonal to workspaces: `<host>/users/<uid>/`
  holds one human's memory, rules, skills, persona templates, calendar,
  `user.json`, and user `store.db`. User `sync_policy` is only
  `local | synced` (never `shared`); `sync_hosts` is the non-empty
  host-device allowlist when syncing. `AGENTS_USER`/`AGENTS_USER_DIR`
  reach turns only for solo, non-container workspaces — shared or
  multi-member workspaces and containers never receive them, and
  `denied_paths` blocks user stores accordingly.
- Dir domains inside a workspace: `memory`, `rules`, `skills`,
  `modules`, `schedules`, `traces`, `routine-runs`, `relay`,
  `personas`, `content`, `work`, `browser`. File domains:
  `config.json`, `members.json`, `sync_config.json`, `mcp.json`,
  `calendar.json`, `workspace.json`, `store.db`.
- `workspace.json` carries the ownership contract:
  - `sync_policy`: `local | synced | shared`. Reads are fail-closed —
    a missing, empty, or unknown value resolves to `local` (`workspace.py`
    `_read_sync_policy`); `local` never emits ops. `synced` fans the
    op-log out to `sync_hosts`; `shared` is reserved multi-user.
  - `sync_hosts`: hub device ids (the channel's ids, not
    `Host.host_id()`); the hub fan-out allowlist. Strict write-side
    validation — a malformed shape fails closed to `()`. `local` with a
    non-empty list is a `ValueError`.
  - `default_host`: host-picker id used when a session is unbound.
  - `repos`: `[{slug, url, checkout_mode}]`, `checkout_mode` =
    `shared | worktree`. Paths stay host-local.
  - `execution`: `{owner, failover: standby | none, lease_sec}` —
    `owner` is the peer id that owns execution (or `""`),
    `lease_sec` an int in `[15, 3600]`.
  - `ws:announce` carries the portable workspace-metadata desired state:
    `repos` (strictly without checkout paths), `default_host`, the
    execution triple `owner/failover/lease_sec`, `default_persona`, and
    `isolation`. One canonical metadata digest participates in the
    announce fingerprint, so metadata-only edits re-gossip. In mixed
    fleets, a frame with none of these keys is a legacy announce and
    leaves existing metadata alone; if any key is present, all parts are
    required and malformed/partial metadata rejects the whole announce
    before provisioning. The wire `execution.owner` is a claim for
    dispatch/UX; hub ownership guards, explicit succession, leases, and
    409 conflict resolution remain the authority — gossip never by
    itself licenses execution.
  - The remaining execution knobs are host-local hardening/capability
    overrides and never enter the wire blob: `allow_host_git`,
    `container_net`, `container_pids_limit`, `container_memory`,
    and `container_cpus`.
    Likewise `workdir`, attached-folder paths, browser profile, and
    approval mode stay host-local.
- `secrets.py` owns the host vault: `<host>/secrets/host.json` and
  `<host>/secrets/ws-<id>.json` (0700/0600). `resolve_secret` default
  order for workspace/provider secrets is `ws-<id>.json` > legacy
  `<ws>/secrets.json` > keyring > `host.json` > legacy
  `<host>/secrets.json` > `ENV` (`AGENTS_SECRETS_ORDER=env-first`
  flips `ENV` + `/run/secrets` to the front); `scope="host"` and
  `INFRA_SECRET_KEYS` follow `ENV > /run/secrets > keyring >
  host.json` and never read workspace files, while
  `scope="workspace"` reads only the target ws vault files.
  `INFRA_SECRET_KEYS` (`RELAY_SECRET`,
  `GATEWAY_SECRET`, `RELAY_WEB_TOKEN`, `TELEGRAM_BOT_TOKEN`, …) are
  stripped from every env the resolver hands to a turn.
- `migrate.py` moves a legacy flat `~/.agents` layout into
  Host/Workspace form (see `docs/RUNBOOK.md`).

### The never-sync boundary

Host-local by contract — no sync path may carry them:

- `<host>/secrets/host.json`, `<host>/secrets/ws-*.json` (the vault)
- `<host>/keys/*.ed25519` (private key material)
- `<host>/users.json`, `<host>/host_paths.json`, `<host>/agents.json`
- hub tokens / pairing secrets (vault-resident), `<host>/clients/hubs.json`
- provider manifests `<host>/providers/*` and ACP config
- notification delivery host state: global channel switches, chat targets,
  bot tokens, webhook URLs, VAPID keys/subscriptions (only the portable
  category matrix and quiet hours may become `notif_pref:*` datoms)
- ephemeral `<ws>/run/` state (delegates, procs, lockfiles)
- schedule runtime state: `schedules/tick-state.json`, schedule
  `*.lock`/`*.json.last` sidecars, and `<ws>/routine-runs/`. Only direct
  `schedules/*.json` manifests replicate; execution evidence is host-local
  because it is a machine-local audit chain, not portable routine truth.
- `<ws>/modules/`: module manifests carry executable command/Cordis/MCP
  configuration (`verb`, tool action and trust metadata). They are therefore
  host-approved execution configuration, not inert owner-curated documents,
  and have no automatic sync lane.
- `<ws>/.local/` per-device UI state — the `local-ui` file piles and
  `dev:*` chrome keys (window geometry, overlay flags). A dotted dir
  fails `agents_sync.is_path_safe` and sits outside the file-sync
  domain allowlist, so the pile is per-device by construction; synced
  UI state lives as `state:*` datoms in `<ws>/store.db` instead (ops
  sync, raw .db never does).

Enforcement is at two ends: `agents_sync/domains.py` blocks names,
parts and extensions (`FORBIDDEN_*`, `is_path_safe`) before collection,
and `agents_store.ingest` refuses unknown attrs on the receiving host —
so a hostile or buggy payload dies as a refusal, never a partial apply.

## agents-store — the op-log (repo `agents-store`, package `agents_store`)

- One SQLite `store.db` per workspace (`<ws>/store.db`; raw
  `.db`/`.db-wal`/`.db-shm` never file-sync — only ops move).
- Append-only `datom` rows `{e, a, v, added}`; no UPDATE or DELETE.
  Current state is the `v_current` view keyed by `ord`
  (`db.py`: "datom.ord + tx origin/hlc + ord-keyed v_current").
- `hlc.py` assigns hybrid-logical-clock ord keys so txs merge into one
  total order across hosts; dedupe identity is `(origin_actor,
  origin_seq)` — a re-broadcast tx collapses instead of replaying.
- `ingest.py` is the only write path for remote ops: schema-checked
  attrs (`unknown_attr` refusals), `ops_since(cursor)` is the tail a
  sync worker drains, `cursor()` is the resume point.
- `scrub.py` is the privileged physical redaction path — the only
  code that can delete datom rows (GDPR/accident removal). It drops
  the append-only triggers inside a guarded section, deletes, and
  restores them; an append-only refusal row audits the scrub first,
  and a PII-free `scrubbed(e,T)` tombstone tx makes synced peers
  replay the same scrub and drop late-arriving datoms for `e`.
  Operator tooling only — never reachable through `transact()`.
  Credential hygiene is a different concern, handled at the
  projection boundary: klanker's `migrate --to-store` redacts
  secret-shaped keys/values before anything becomes a datom
  (`src/klanker/migrate.py`).
- **v1 is bounded-full-history (klanker#326).** No producer in the
  suite ever compacts, so `floor_tx` stays `0` and `ops_since(0)`
  serves the complete log — measured live workspaces sit around
  27–33 MB / ~30k datoms, well inside the bounded-history budget. If a
  future compaction lane ever advances `floor_tx` past a peer's acked
  cursor, that gap is **unbridgeable** by cursor reset (the missing
  segment is physically gone); the sync workers therefore halt loudly
  with a `sync.floor_blocked` event and `snapshot_required` instead of
  looping a broken resync, and closing the gap requires the future
  snapshot-transfer protocol rather than any cursor manipulation.

## agents-sync — distribution (repo `agents-sync`, package `agents_sync`)

- `opdist.py` is the wire carrier: `pack_ops` turns a store's
  `ops_since` tail into envelopes
  `{v:1, actor, seq, hlc, op:"assert", note, datoms:[]}`.
- Dedupe is `(actor, seq)`: locally minted ops get the sender's node id
  stamped at send, re-broadcast ops keep their true origin — echo and
  re-delivery collapse in `BoundedSeen`.
- `PeerBook` persists per-peer cursors in `sync_peers.json`
  (`cursor`/`acked`/`advance`/`ack`/`resync`). Delivery is ack-gated:
  a peer's cursor advances only on `ack`, so re-delivery after loss is
  automatic. `deliver`/`receive` hand envelopes to a caller-supplied
  ingest callback — agents-sync owns transport, agents-store owns
  semantics.
- Plane 1 (file-bundle domain sync: `sync`/`push`/`pull`/`serve`,
  `bundle.py`, `merge.py`, `tombstones.py`) is the legacy path, being
  deprecated in favour of the op-log plane above; workspaces under
  `sync_policy="local"` must never emit Plane 1 transfers either.

## agents-relay — the hub (repo `agents-relay`, package `agents_relay`)

`channel.py` is the hub-side channel manager: one connected device =
one channel = one seq space. Downstream is a per-device SSE stream
(`GET /v1/hub/stream`), upstream is batched envelopes
(`POST /v1/hub/send`). Kinds: `hello`, `presence`, `op`, `rpc-req`,
`rpc-res`, `ack`, `resync`, `ws:announce`, `ws:revoke`,
`approval-req`, `approval-res`, `user:op`, `user:ack`; a replay ring
feeds `?since=` resume. `ws:*` frames are workspace control traffic
routed to the hub's `set_ws_handler` and the spoke's
`ChannelClient.on_ws` (never through `op`); `approval-*` frames mirror
host approvals across devices. `user:*` frames carry the private user
plane and have no broadcast fallback: the relay rejects non-host device
ingress before application, and klanker's hub handler re-checks the
user's `sync_hosts` ACL for every frame and recipient.
`channel_client.py` is the spoke-side client klanker's `WsSync` and
`UserSync` use.

Hub surface (`http_adapter.py`):

- `POST /v1/pair/create` + `POST /v1/pair/redeem` (`pairing.py`) —
  pair-once device enrolment; redemption yields a device credential.
- `GET/DELETE /v1/hub/devices[/<id>]` (`devices.py`) — paired-device
  list and per-device revocation.
- `POST /v1/hub/lease`, `GET /v1/hub/leases` (`leases.py`) — session
  run-lock leases: acquire/renew/release with fencing; one live run
  per (ws, session).
- `GET|POST|DELETE /v1/remote/<id>/<path>` — authenticated proxy into a
  paired device's local API (remote mounts `/v1/remotes`).
- `/v1/workspaces[...]` (`workspaces.py`) — workspace CRUD, members,
  personas, sessions, `store/append`, `store/items`, `store/pane`,
  `inbox` (`store_api.py`, `providers_api.py` for provider manifests).
- `presence` frames carry device liveness on the channel.

## agents-harness — the pre-exec gate (repo `agents-harness`, package `runner`)

- `runner.loop` runs one turn per process: catalog modules become
  tools, `call_job` executes Cordis jobs, approvals gate mutating
  calls. No harness state crosses machines.
- `session_gate.py` binds a session to a host the first time a
  host-local tool executes in a loop process. Host-local = canonical
  module names in `HOST_LOCAL_TOOLS`, manifests flagged
  `host_local: true`, or stdio `mcp_remote` servers; ws-data tools
  (memory, calendar, traces, persona, schedule, skills) and HTTP/SSE
  remotes stay portable.
- The gate fires `AGENTS_SESSION_BIND_CMD` once per process
  (`{session}`/`{tool}`/`{workspace}` placeholders) — klanker maps that
  to the `session:host` datom. It runs after approval, before the tool
  executes, and fails closed: a bind failure aborts the call
  (`SessionGateError`) instead of running unbound.
  `AGENTS_PARENT_SESSION` makes delegate/persona children bind the
  root session, never `ses_dlg_*`.
- `workspace_config.py` / `workspace_tree.py` read the workspace
  contract (`workspace.json`, domain dirs) for the loop.

## klanker — the surface (`src/klanker/`)

CLI + Web (`apps/web`) + Desktop (`apps/desktop`, thin shell over the
web bundle). `klanker serve` is where the layers join:

- `wssync.py` `SyncRuntime`: one `WsSync` per workspace per channel
  peer. Spoke side drains local ops upstream (`origin_only`), ingests
  incoming batches, acks cursors; hub side `attach_hub` lazily creates
  a `WsSync` per `(ws, device)` to ingest spoke ops and fan every ws's
  tail out to connected devices. Delivery is ack-gated; local push
  fires on `notify()` (turn writes) plus a 60s tick
  (`KLANKER_SYNC_TICK_SEC`).
- `usersync.py` `UserSyncRuntime`: the same ack-gated op-log shape for
  `<host>/users/<uid>/store.db`, carried on `user:op`/`user:ack` frames.
  A spoke drains only when its own channel device id is admitted by that
  user's `sync_hosts`; the hub additionally requires the paired-device
  registry role `host`, re-reads `user.json` for every frame, retires
  workers when admission disappears, and fans out only to connected
  listed host devices. Older relay builds without the user-frame API are
  feature-detected and leave the user plane local. The tick projects
  live user memory files into `mem:*` datoms and adopts legacy
  onboarding/notification-pref mirrors once; inbound batches materialize
  memory projections, portable prefs, and replicated onboarding identity
  without workspace fan-out.
- `ufilesync.py` — the generalized file-collection lane for inert,
  owner-curated documents. One entity is `ufile:<domain>/<posix-path>` with
  content, hash, byte encoding, host ownership, mtime and delete facets in
  one transaction, so whole-file versions resolve by HLC rather than
  attribute-by-attribute interleaving. Workspace-plane `rules/`, `skills/`,
  and direct `schedules/*.json` manifests ride workspace op-log sync;
  user-plane `rules/`, `skills/`, and `persona-templates/` ride only
  `user:op`/`user:ack`. Source dirs are the only file-edit write surface.
  Replicated state materializes byte-exactly under `<domain>/projection/` plus
  `index.json`; that tree is generated, read-only, one-way store→disk state
  and consumers use the source+projection union (`agents_workspace.fileoverlay`).
  A newer source edit wins immediately, while a tombstone hides stale older
  or same-age source bytes. Deletes propagate only for versions the deleting
  host actually projected; a peer must not tombstone a newer remote-owned
  file merely because it can see a generated copy. LWW is deliberately
  whole-file and silent at same-path concurrency: simultaneous independent
  edits are not merged, and the higher HLC wins. Millisecond ties initially
  prefer an unprojected editable source; once the exact source hash/mtime
  pair has entered the HLC race and lost, the projection manifest carries
  that evidence and the read union follows the store winner. Replicated
  routine manifests are enumerable everywhere but remain execution-owner-bound:
  ownerless replicated-capable workspaces and non-owner failover/copy hosts
  refuse to claim or perform them. Claims, locks, minute stamps, and
  routine-run evidence stay beside the canonical source filename, never in
  the generated tree. Successful one-shot execution on an owner failover host
  consumes the exact hash-pinned replicated version through a distinct
  `ufile-exec` tombstone; it never unlinks generated state by hand and never
  deletes a newer peer edit it did not run. `modules/` is excluded as
  executable/trust-bearing configuration. Source files over 1 MiB are skipped
  loudly rather than partially replicated (`KLANKER_UFILE_MAX_BYTES` is the explicit escape
  hatch for oversized document bundles).
- `session.py` — `session:host` is a card-one datom: sessions stay
  unbound (`""`) until a host-local tool needs a host; hosts switch
  between prompts. Writes go through `ingest` with actor
  `bind@<node>:<session>` — LWW-correct, replay-idempotent. Code moves
  by Git, never by file sync: each session gets a worktree on branch
  `klanker/s-<session-id>` under `$KLANKER_WORKTREE_DIR` or
  `<host>/worktrees`, outside the user's repo; checkpoints commit only
  inside the session worktree.
- `remote_dispatch.py` — remote turn/query dispatch on `session:host`
  (or ws `default_host`): hub → `channel.hub().rpc_call`, spoke →
  `<hub>/v1/remote/dev-<host><path>` under the device credential.
  `X-Klanker-Hop` caps at 2 (508) so a bounced request can't loop.
  Fail-loud: unreachable host = `503 host_offline` (or
  `409 wip_unpushed`), never silent local execution; takeover only via
  explicit `switch_host`/`failover`. `turn_lease_guard` acquires one
  live run per (ws, session), renews every `lease_sec // 3`; spokes
  POST `/v1/hub/lease`, a dead hub falls back to a local lockfile in
  `<ws>/run/` — never to running twice.
- `mgmt.py` — hooks wired into `agents_relay.http_adapter`:
  `hub_links` (hubs.json rows + live state, never tokens),
  `hub_connect` (redeem pair code → hubs.json row + vault token; a running
  `SyncRuntime` attaches a `ChannelClient` immediately via
  `_attach_new_hubs` — no serve restart, no next-tick wait),
  `hub_disconnect`,
  `session_host_switch` (checkpoint → rebind → cleanup). The mgmt surface
  also exposes operator-only user-plane memory/profile routes and the
  workspace member-profile card route; ws guests can read/write only
  their own bounded card, while device tokens are denied the broader
  `/v1/klanker` admin surface.
- `msgsync.py` — derived read/index projection: folds trace message
  events into `msg:*` datoms (`entity msg:<session>:<key>` where `key`
  is a content hash, never a local ordinal; origin
  `proj@<node>:<session>` with per-actor `origin_seq`; `msg:host`/
  `msg:ts` carry provenance). `session:*` entities (`session:host`,
  `session:title`, `session:last_active`, `session:branch`,
  `session:repo`, `session:wip_unpushed`) and content-addressed
  `frame:*` entities maintained the same way. Incremental: per-file
  byte offsets in `<ws>/msg_cursors.json`. Demoted from canonical: the
  authoritative record of first-party chat events stays in
  `agents-traces` (`origin_class="first_party"`, replicated via opdist
  v2 `op="events"` envelopes); these store rows are a queryable
  overlay only — dropping or regenerating them loses nothing durable.
  Spilled message projections stop at the replicated inline prefix plus a
  canonical `<ref digest>` address; hydrating the body is a read-time blob
  fetch, never projection-time eager replication.
- `artifactsync.py` + `blobfetch.py` — artifact indexes and large content
  bodies split at the op-log boundary. `artifacts/index.json` rows project
  as small allowlisted one-row `artifact:*` datoms with portable
  workspace-relative paths; trace-spill, harness-clip, artifact, and
  cached blob **bytes** never enter datoms.
  Bytes move only on demand:
  a reader/downloader resolves the digest through the workspace member set
  (`blob.fetch` channel RPC on a hub, authenticated upstream-hub HTTP on a
  spoke, or the turn-scoped local relay route inside a sandbox), pins a
  short read reference to the replicated full SHA-256 when the reference
  carries one, verifies that complete digest before use, and caches the
  re-derivable object under `<ws>/blobs`. Missing/corrupt bodies are named
  errors, never empty reads.
  Producers that omit `sync_scope` (notably harness `tool_call` evidence)
  remain local under the fail-closed trace boundary; the lane resolves
  clip/spill digests carried by events that did explicitly replicate.
- `notifsync.py` — notification projection plus portable preference sync.
  Workspace notifications still project into their workspace store. Relay
  `save_prefs` hooks project one canonical `notif_pref:user_prefs`
  entity into the owner user's store after `extract_portable_prefs`
  allowlisting — never into workspace stores. Inbound user-plane replicas
  pick the newest semantic `updated_at` snapshot from the op log and
  merge through `merge_portable_prefs` without touching host-local
  channels, targets, vault secrets, or re-firing the save hook.
- `migrate.py` — `klanker migrate --to-store`: folds `personas/` and
  `memory/` into `persona:<id>` / `mem:<slug>` datoms
  (`origin_actor="import@<host>:store"`). The store copy is scrubbed —
  secret-named keys, credential-shaped values and embedded credentials
  are redacted; only env-indirection names survive. `--archive` moves
  sources to `<ws>/archive/pre-store/` unchanged. `config.json` is
  deliberately not projected (agents-board #272): the runtime reads the
  file, nothing consumed cfg:* datoms, and projecting them broadcast
  topology data to every peer for zero function. The cfg attrs stay
  registered so historical ops never hit unknown_attr refusals.
- `usermigrate.py` — automatic user-plane migration, run once per
  serve boot inside the init thread strictly BEFORE
  `sync_rt.start()`/`user_rt.start()` (a `project_memory` tick during
  the file move could re-datom moved memory; sequencing eliminates the
  race). Per workspace, entry/default first: (1) files leg —
  `agents_workspace.migrate.execute_user_split` moves USER.md,
  PROJECTS.md, scan.json, chats-index.md, ingest.json,
  active_skills.json, LAYOUT.md, the memory subdirs (concepts/,
  entities/, workflows/, notes/, projects/, staging/, orphans/,
  rituals/, ingest/) plus `<ws>/rules`, `<ws>/skills` and
  `calendar.json` into `<host>/users/<uid>/` — conflicts are
  quarantined under `<host>/conflicts/<stamp>/`, never overwritten,
  byte-identical dupes are dropped; (2) scrub leg — every live `mem:*`
  entity whose `mem:file` (or slug-derived fallback path) is one of
  those entries is physically redacted via
  `agents_store.scrub.scrub_entity` (tombstoned: peers replay the scrub,
  late datoms with `ord <= T` die). Before any scrub the entity's full
  datom history is dumped to `<host>/logs/user-split-scrub-*.json`
  (host-local) — no data loss is possible. Custom workspace memory
  outside those paths is never scrubbed. Shared workspaces
  (`ws.is_shared()`) are never touched. The scrub set also includes legacy
  workspace-plane `ufile:rules/…` and `ufile:skills/…` entities across the
  append-only datom history, because post-split rules/skills are user-plane
  data. The same host-local backup precedes that redaction; generated
  `<domain>/projection/` trees are cache material and never migrate as source
  truth, and scrubbed ufile scan cursors are reset so the next tick cannot
  mint a redundant ordinary delete on top of the stronger scrub tombstone.
  Post-cutoff writes are legitimate new data and may replicate again. Guarantees:
  per-workspace isolation (one
  failure never blocks others or serve), cross-process lock
  `<host>/run/user-split.lock` (a live holder means silent skip), state
  in `<host>/run/user-split-state.json` — a scrub failure after a
  successful file move records `"scrub": "failed"` and retries next
  boot; the files leg is naturally idempotent. CLI:
  `klanker migrate --user-split [--workspace <id>] [--dry-run]`.
  Notes a workspace gets in those folders afterwards are its own. They are
  stored as `mem:workspace-notes/<path>`, a name the resurrection scrub of
  no release matches, unless the note once moved out or the person has a
  personal note of that name (`usermigrate.project_workspace_memory`).
- `store_domains.py` — `ensure_domains` registers the full attr set
  (`MSG_ATTRS + MIGRATE_ATTRS + NOTIF_ATTRS + NOTIF_PREF_ATTRS + MAP_ATTRS
  + BOARD_ATTRS + STATE_ATTRS + INBOX_ATTRS + UFILE_ATTRS + ARTIFACT_ATTRS`) on hub
  AND spokes before any sync or import runs; `ingest` refuses unknown
  attrs, so a half-registered host turns remote datoms into
  `unknown_attr` refusals.

## Op-log signing & revocation (DID-D3/D4)

- `oplog_auth.py` implements Ed25519 op-log envelope signing and verification under `agents-wire`'s `oplog-sig-ed25519/1` profile, scope-bound to `ws:<id>` (signed by `<host>/keys/device.ed25519`) or `user:<uid>` (signed by `<host>/keys/user-<uid>.ed25519`). Verification runs at each receiving peer's ingest gate, recording auditable refusal rows without touching dedupe so healed redeliveries still apply.
- **Anti-downgrade & fail-loud signers:** a device with a registered `pubkey_did` can never downgrade to unsigned (`unsigned_downgrade`). Losing `<host>/keys/device.ed25519` after pairing intentionally bricks sync until the device is re-paired via D2 — keys never auto-rotate and a broken key file raises rather than degrading to unsigned.
- **Hub privileged-op gate:** on hubs (`is_hub=True`), privileged ops (`op='scrub'` and `signer_rev:*`) fail closed unless both the signing pubkey and the authenticated transport peer are registered with `role="host"`.
- **Monotonic signer revocation (`signer_rev:<did>`):** revocations replicate as ordinary datoms and are read directly from append-only `datom` assertions (`added=1`) taking the minimum `after_ord` cutoff per DID. Pre-cutoff history stays valid; later writes or retractions can never loosen an established cutoff. Unsigned `signer_rev:*` frames refuse as `unsigned_privileged` even in grace mode.
- **Fan-out signature integrity:** unmodified txs preserve original-author `origin_signer`/`origin_sig` end-to-end through hub fan-out. Whenever stored datoms diverge from signed wire datoms (ingest collapse/partial refusal/tombstone drop, or post-ingest physical `scrub`), `agents-store` clears `origin_signer`/`origin_sig` on the affected tx so the hub re-signs the redacted/canonicalized subset cleanly instead of deadlocking peers on `bad_signature`. Non-exact signed `signer_rev:*` ops refuse atomically (`non_exact_privileged`).
- **Wave-3 boundary:** spoke-side `trusted_signers` distribution (`klanker#339`) and user-plane `expected_did` pinning (`klanker#340`) follow in Wave 3; unsigned legacy grace closes in D8 (`KLANKER_REQUIRE_SIGNED_OPS=1`).

## Lifecycle invariants

- Pair once, share per workspace: device enrolment is a hub concern
  (`/v1/pair/*` → hubs.json + vault); access is a workspace concern
  (`sync_hosts` member list → ws frames).
- Fail closed everywhere: `sync_policy` unreadable → `local`; a bound
  host unreachable → `503`, not local execution; unknown attrs →
  refusal; bind failure → the tool does not run.
- Code moves by Git (`klanker/s-<id>` worktrees); state moves by
  op-log; secrets never move.

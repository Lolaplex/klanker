# Two-host verification

E2E proof that a `klanker serve` hub + two owner-fleet spokes behave as
one system: pairing isolation, owner-fleet workspace convergence, offline
divergence with scrub replay, session bind/switch with worktree
checkpointing, and device revocation — all over real HTTP processes, real
channels, real `store.db` files. No mocks, no sockets faked, no silent
skips.

## The automated gate

```bash
python scripts/gate-two-host.py            # all five scenarios
python scripts/gate-two-host.py --list     # scenario names
python scripts/gate-two-host.py --scenario pair-isolation --scenario revocation
python scripts/gate-two-host.py --keep     # keep the scratch dir for inspection
```

Exit: `0` all checks pass, `1` any check failed (each FAIL line prints
measured evidence), `2` environment refuse (missing agents-relay /
agents-store install). The gate spawns three real `klanker serve`
processes on loopback free ports, each with its own `AGENTS_HOST_DIR`,
then drives the same CLI/HTTP surface an operator uses.

Env knobs (all optional; nothing is hardcoded):

| Env | Default | Meaning |
| --- | --- | --- |
| `KLANKER_GATE_DIR` | fresh tempdir | scratch root for hosts + git fixture |
| `KLANKER_GATE_TICK` | `4` | `KLANKER_SYNC_TICK_SEC` for the serves |
| `KLANKER_GATE_TIMEOUT` | `120` | per-assertion poll budget (seconds) |
| `KLANKER_GATE_LOG_DIR` | `<dir>/logs` | serve stdout/stderr logs |
| `KLANKER_GATE_KEEP` | unset | `1` keeps the scratch dir |

### Scenario map

| Scenario | Proves |
| --- | --- |
| `pair-isolation` | Fresh-pair A→hub: a `local` policy ws and its datoms never cross the channel — the hub never provisions it, no sync worker exists, the local datom stays put. |
| `fleet-sync` | Both spokes pair as `role=host` owner-fleet devices of one person. `alpha` flips `synced` with A+B in `sync_hosts` and converges over ws:announce on all three nodes. Two `/v1/turn`s on A + one on B land in all three `store.db`s — B's own msgs sync upstream; B has *no trace files* — `store.db` is the history. `mem:*` file→datom→`memory/projection/*.md` and `persona:*` converge. `v_current` byte-identical on all three. |
| `divergence-scrub` | B serve stopped → A and B write divergent datoms (LWW by hlc) → `scrub_entity` + attr/value `scrub_datoms` on A (`removed>0`, tombstone notes `entity`/`attr-hash:<sha>` on the wire, never the plaintext). On rejoin: tombstone replays everywhere (entity purged on all three, `scrubbed` row held), exactly one scrub tx per node (no echo storm), B's later write wins on all three. Wire-level probes: same-ord multi-value op → `card_one_same_ord` refusal + `max(v)` converged; backdated datom below the scrub cutoff never resurrects; scrub of a non-syncable attr → `scrub_forbidden_attr` refusal — all logged as physical `refusal` rows. |
| `bind-switch` | `PUT /v1/workspaces/<ws>/repo-paths` maps slug→checkout on B. Unbound chat leaves `session:host` empty; first mutating `mcp.terminal` tool binds host+worktree+branch (`bind@` actor, `session:repo` = slug only) and writes WIP inside the worktree; a second turn is idempotent (`already_bound`). `chat/stream` first delta <1s. On B with `AGENTS_APPROVAL_MODE=ask`: mutating call → pending file + lease held → concurrent turn 409 `lease_held`, host switch 409 `lease_held` → ask mirrored to the hub → `POST /v1/approvals/<id>` on the hub → `approval-res` back to B (`record_decision`) → bind lands → `chat/stop` cancels mid-run → lease released. Hub-routed `POST .../sessions/<sid>/host` remote-checkpoints A (commit+push, branch fetchable on B), rebinds, prepares a worktree on B, cleans A's orphan via a `cleanup` RPC. A turn on A then dispatches over the channel to B (`msg:host` = B). Dirty B worktree + dead origin → 409 `wip_unpushed` + `session:wip_unpushed` flag; `force:true` rebinds. |
| `revocation` | B holds a live ws lease. `DELETE /v1/hub/devices/<dev>` → B's link flips `revoked:true` in ~1s (`device revoked (401)`), `/v1/hub/send`/`stream`/`lease`/`/v1/turn` RPC all 401, leases released, registry row dropped. A's writes still reach the hub; B receives nothing, and nothing from B reaches the hub — zero new rows except the legit A→hub hop. |

## Manual two-host runbook

Same flow on real machines. Placeholders: `klanker-hub.example` (hub),
host `A` (compute spoke), host `B` (second spoke).

### 1. Hub

```bash
klanker serve                 # RELAY_HOST/PORT env as needed
klanker pair --remote         # single-use code + pair URL (TTY only)
```

### 2. Spoke A

```bash
klanker serve                                              # own host dir
agents-relay channel connect https://klanker-hub.example <code> --label A
```

`connect` stores `clients/hubs.json` + the device token in the host
vault; a running `klanker serve` attaches the channel live. Verify:

```bash
curl -H "Authorization: Bearer <hub-admin>" \
  https://klanker-hub.example/v1/hub/devices   # A: connected=true, role=host
```

### 3. Pair B as a second owner-fleet device and sync a workspace

On the hub, mint a second remote pair code; on B, connect like A did:

```bash
klanker serve                                              # own host dir
agents-relay channel connect https://klanker-hub.example <code> --label B
```

B registers as `role=host` — a device of the same owner, never a guest.
Then on A:

```bash
klanker workspace create alpha
```

Flip the workspace to `synced` (PATCH `/v1/workspaces/<ws>` or the
devices/sync UI) and the ws:announce provisions it on the hub and on B.
Owner-fleet pairing decides *transport*; the workspace's own sync policy
decides which workspaces each device carries.

### 4. Turns + history

Any owner device POSTs `{"workspace":"alpha","session":"ses_x","message":"hi"}`
to `/v1/turn` on *any* node. Unbound sessions execute locally; once a
git-scoped tool fires the session gate binds `session:host`, and further
turns route to the bound host over the channel (`X-Klanker-Hop` guards
loops). History is the store — a freshly synced device reads prior turns
from `store.db` without any trace files.

### 5. Switch a session host

```bash
klanker session show ses_x                 # host/branch/repo/wip_unpushed
klanker session switch ses_x <device-id>   # checkpoints + pushes first
```

The switch commits WIP in the session worktree, pushes `klanker/s-<sid>`
to the repo remote, rebinds, and removes the orphaned worktree. On the
new host the branch is already fetchable; `session:repo` is a slug
resolved per host via `host_paths.json` (never synced — each host maps
its own checkout).

### 6. Revoke

```bash
curl -X DELETE -H "Authorization: Bearer <hub-admin>" \
  https://klanker-hub.example/v1/hub/devices/<devB>
```

Device delete drops the channel, releases its leases, and 401s the
stored token. Per-device sync policy (`klanker device sync-config`)
excludes a workspace from one of the owner's devices without revoking
its credential.

## Behind an HTTPS reverse proxy

Terminate TLS at the proxy and forward to the loopback serve:

```
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Host $host;
    # channel is SSE — no buffering, generous read timeout
    proxy_buffering off;
    proxy_read_timeout 3600s;
}
```

Then set `RELAY_TRUST_PROXY=1` on the serve — without it the relay
(rightly) ignores client-supplied `X-Forwarded-*` and would mint pair
URLs on the loopback origin and mark cookies `Secure` incorrectly.
Never set `RELAY_TRUST_PROXY=1` on a directly exposed serve: a spoofed
header would poison pair URLs and cookie policy.

Generated pair URLs take the public origin from
`X-Forwarded-Proto` + `X-Forwarded-Host`, so pairing prints an
externally redeemable `https://klanker-hub.example/#pair=<token>`
link.

## Field notes: Windows spoke ↔ NAS hub (2026-12-07)

Real-hardware run of the runbook above — a Windows desktop spoke
(`Klanker.exe` debug build, dev venv) paired to a Synology NAS hub
container, wired end-to-end over CLI/HTTP with no UI clicks. Chain
verified: pair → collision adopt → session replication →
`default_host` routing proxied a turn upstream (`UPSTREAM-CHAIN-OK`
streamed back on the hub-owned session). Recorded before multi-person
workspace membership was removed; the share-specific hurdles are
dropped, the platform ones still apply.

### CLI-only recipe deltas

- Desktop instance registry is plain JSON:
  `~/.agents/clients/desktop/instances.json`. Secrets go to Windows
  Credential Manager (`agents-host` / `relay.<host:port>`) via
  `cmdkey` — never into the registry (`strip_secrets` drops them on
  read).
- `KLANKER_PYTHON=<venv>\Scripts\python.exe` is the reliable serve
  resolution on Windows (hurdle 4 below).
- The HTTP bearer is the minted `RELAY_WEB_TOKEN` (host vault
  `secrets/host.json`), **not** `GATEWAY_SECRET`.
- Pair over HTTP: `POST /v1/pair` on the hub (`mode: "remote"`), then
  `POST /v1/hub/connect {"url","code"}` on the spoke — persists in
  `hubs.json` + vault and survives serve restarts.
- Share over HTTP: `PATCH /v1/workspaces/<ws>` with
  `sync_policy`/`sync_hosts`; the announce then lands as a *collision*
  on a spoke that already has an independent ws of the same id
  (klanker#186) — resolve with
  `POST /v1/workspaces/<ws>/adopt {"hub": "<hub_id>"}`.
- Route unbound turns upstream: `PATCH /v1/workspaces/<ws>`
  `{"default_host": "<hub_id>"}` on the spoke.

### Hurdles hit (all reproduced live)

1. **Stale editable checkouts defeat dev-suite.** Six suite repos were
   on stale branches/versions; klanker's pinned floors
   (`agents-memory>=1.5.0`, `agents-browser>=0.48`, …) failed to
   resolve, `dev-suite.py` silently retried with `--no-deps`, and the
   first serve spawn then died on API skew
   (`serve_http() got an unexpected keyword argument 'ready_event'` —
   agents-relay was 17 commits behind). `pip check` surfaces it;
   dev-suite should fail loud instead of degrading.
2. **NAS image `.pyc` bake is a silent no-op.** The bake import list
   is stale (`ModuleNotFoundError: klanker.cli`), swallowed by
   `|| true` in the Dockerfile — the image builds "fine" but ships
   without the warm-import optimization.
3. **`pair_url` minted `https://` on a plain-HTTP serve.** Redeeming
   the printed URL fails; pass `url` + `code` explicitly (or terminate
   TLS properly per the proxy section).
4. **Desktop respawn resolves a dead `klanker` shim.** The console
   shim exits 0 with no output under `CREATE_NO_WINDOW`; resolution
   fell through `py -m`/`python -m` (no klanker installed) to the bare
   shim. `KLANKER_PYTHON` is the fix; the probe could skip shims that
   produce no output.
5. **A spoke with no provider env fails deep in the stream** —
   `LLM_MODEL required` after the run started, no upfront surface.
6. **Announce delivery is publish-marked, not receipt-acked.**
   `_announce_sent` persists hub-side at publish; a frame lost to a
   dead/restarting spoke is only redelivered when the
   `(hosts, label)` fingerprint changes. The periodic sweep at connect
   helps, but there is no spoke-driven "resend my announces" path
   beyond waiting for a diff.
7. **No CLI surface for desktop serve lifecycle.** `serve_restart`
    had to be invoked through the webview via the mcp-bridge
    (`execute_js` + `__TAURI__.core.invoke`). Headless recovery wants
    a `klanker`-shaped equivalent.
8. Minor: `Alt+Space` global shortcut registration fails when another
    app holds it — logged, overlay silently unavailable.
9. **Dev-mode restart path is doubly fragile** (reproduced after an
    explorer.exe crash + taskmgr kill): `KLANKER_PYTHON` lives only in
    the launching shell's env, and the debug binary's `devUrl` expects
    Vite at `localhost:1420`. A bare `Klanker.exe` launch gets neither
    → empty WebView + serve spawn falls back to the dead `klanker`
    shim. Two fixes worth taking: persist the resolved interpreter at
    first successful spawn (or ship a bundled interpreter — removes the
    probe chain entirely), and let the binary fall back to the baked
    `frontendDist` when `devUrl` is unreachable.

## PWA surface

`klanker serve` mints `RELAY_WEB_TOKEN` once (host vault) and prints a
`?token=` URL. Open it on the phone, "Add to Home Screen" — the web UI
works as a PWA over the same `/v1/*` surface (cookie auth after first
token redeem). All channel/ws flows above work identically through the
proxy; the gate's `/v1/turn` + `/v1/hub/*` calls are the exact HTTP the
PWA drives.

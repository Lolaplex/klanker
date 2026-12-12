# Per-actor user planes — design

Status: draft for maintainer review (board klanker#281, challenge
`design-per-actor-user-planes`). Authored 2026-12-12 against klanker dev
post-#273/#274-research. Zero code in this card — it pins rulings; the
implementation workstreams in §8 become execution cards only after
maintainer sign-off.

## Target model (maintainer-stated, accepted)

User memory is user-wide, not machine-wide: it syncs across all of THAT
user's devices. Workspace memory is workspace-wide: it syncs to every
member's devices through normal workspace sync. When felix starts a turn
— anywhere, even in a shared workspace — HIS user memory applies. When
cypoe starts a turn, cypoe's applies. Neither memory ever crosses into
the other person's trust domain.

The locality paradox dissolves because (a) a turn is an online act — the
actor's memory is always reachable on their own devices — and (b)
execution locality is a routing property, not a usability limit. Control
travels freely (remote_dispatch/session:host already prove this);
memory doesn't.

## 0. What already exists (ground truth, re-measured)

- Storage plane: `<host>/users/<uid>/` per human, multi-user capable.
  `Host.owner_user_id()` (workspace.py:1093), `Host.resolve_user()`
  (1218) — resolve `""`/`web`/`local` → owner, unknown refs fail closed.
- `Workspace.env(user=...)` (workspace.py:2817-2833) already accepts a
  user parameter — the plumbing point exists, but **no caller passes
  it**. All child turns funnel through klanker
  `userplane.hardened_workspace_env()`, which strips `AGENTS_USER`/
  `AGENTS_USER_DIR` unconditionally in shared workspaces
  (userplane.py:87-90) — single choke point, correct for owner-or-nobody,
  wrong for per-actor.
- `denied_paths()` (workspace.py:2863+) is already multi-user-aware in
  solo workspaces: it isolates OTHER users' dirs while permitting the
  active one. In shared workspaces it denies all of `<host>/users/` —
  the zero-exception floor this design never contradicts.
- Sync: `usersync.sync_users()` already iterates `host.list_users()` —
  multi-user-capable. Hub ACL requires `role == "host"` device creds
  (usersync.py docstring), so ws_member devices cannot carry ANY user
  plane today — the one sync-side gap (§7).
- Actor-adjacent identity: members.json rows + `known_as` provider
  bindings; `mgmt._member_profile_self_id` resolves `member=self` from
  auth ctx and deliberately NEVER owner-fallbacks (mgmt.py:1710-1713) —
  the exact fail-closed precedent this design copies.
- Remote execution: `remote_dispatch.py` routes turns by session:host
  binding with `X-Caller-Role` narrowing headers across hops (line ~170),
  fail-loud `503 host_offline`, no silent fallback. The routing substrate
  per-actor needs already exists — it just carries no actor identity.
- Fleet identity: #274 convergence (hello-frame uid adoption) gives every
  fleet device the same converged owner uid — the precondition for actor
  identity meaning anything across hosts.

## Rulings

### 1. Actor threading — how a turn knows WHO is acting

**Ruling: explicit actor contract, resolved once at the API edge, fail
closed, never owner-inferred.**

- `actor` = authenticated principal at the edge surface (device token,
  cookie user, CLI operator) resolved to `{member_id, uid}` exactly once
  per request. Member rows gain an optional `user_id` binding (new
  first-class field; `known_as` stays provider-identity, not
  user-plane-identity — see open question Q2).
- The turn request carries the actor tuple; across remote_dispatch hops
  it travels as `X-Caller-Actor: <uid>` headers mirroring the existing
  `X-Caller-Role` pattern (remote_dispatch.py:~170).
- Unresolvable actor ⇒ **no user plane**, never owner fallback. CLI
  turns by the host operator resolve to owner explicitly because the
  operator IS the owner — that is resolution, not fallback.
- `hardened_workspace_env(ws, actor=uid)` passes `ws.env(user=uid)`;
  the strip-vars behavior applies only when actor resolves to none.
  `denied_paths` semantics unchanged: in a shared ws the executing host
  still never opens `<host>/users/<other>` — the actor plane is only
  available when the actor's uid's plane physically lives on the
  executing host (see §2).

### 2. Execution routing — where a member's turn runs

**Ruling: (a) default — route to the actor's device when one is bound
or reachable; (b) explicit planeless fallback on the hub, never silent;
(c) wire-injected memory is REJECTED for v1.**

- (a) Actor-device execution: member acts in shared ws → turn routes to
  a member device via session:host binding / default_host where the
  actor's plane physically exists. Memory never crosses the wire. This
  is the steelman: it satisfies the target model with zero new trust
  surface.
- (b) Planeless hub execution: if the actor's device is offline, the
  turn MAY still run on the hub — but declared planeless
  (`memory_context: none`), visibly in the UI, at the actor's explicit
  per-turn choice. Never silently: a turn that secretly drops the
  actor's memory is a correctness violation, not a degradation.
- (c) Wire-injected memory on the hub is rejected in v1. It contradicts
  the zero-exception boundary as implemented (`denied_paths` +
  `hardened_workspace_env` hard-deny `<host>/users/` in shared ws);
  plaintext would enter ws-shared traces; the consent semantics are a
  redesign of the privacy floor, not a routing option. If ever
  revisited it needs its own boundary-redesign card with redaction
  proofs. **Open maintainer question Q1 below.**

### 3. Offline/failover semantics

**Ruling: member offline ⇒ the turn does not run with that member's
memory, full stop.** Scheduled member turns skip loudly (visible in the
inbox/routine surface as `skipped: actor offline`). Ad-hoc turns fall
to ruling 2(b) only by explicit actor choice. `execution.failover:
standby` applies to workspace-level execution ownership, NOT to user
planes — a standby host never impersonates an actor's memory.

### 4. Ambient/hub-originated turns

**Ruling: no actor, no user memory — declared, unchanged from today.**
Discord watchers, cron routines, ambient wake turns carry
`memory_context: none` in their trace records. This is already correct
by accident (no actor exists to resolve); the design makes it a stated
invariant so future contributors don't "fix" it.

### 5. Multi-user-per-device

**Ruling: actor-per-turn suffices for v1.** Relay web sessions resolve
per request already; family/team machines where two humans share one
OS account are out of scope — each turn still resolves its own actor.
Ambient multi-user hosts (one device serving two humans' planes
simultaneously) are explicitly deferred; nothing in this design
precludes them later since planes are keyed by uid, not device.

### 6. Read-side contract — auditable memory context

**Ruling: every turn record carries `memory_context`:**

```
memory_context: {
  uid: "u_abc123" | null,
  plane_dir: "<host>/users/u_abc123" | null,
  source: "local" | "routed" | "none",
  declared_planeless: false
}
```

Written into the turn's trace/store records at spawn time by the same
choke point that builds the env (`hardened_workspace_env`). Inspectable
in traces, queryable for debugging, and the evidence surface for the
privacy claims in §2. `declared_planeless: true` distinguishes explicit
2(b) consent from absence.

## 7. Sync topology

Actor planes replicate across that actor's devices only, never to other
members' devices, never through workspace lanes. Two planes stay two
planes: user-plane memory rides `user:op` frames (L2), workspace memory
rides the ws lane (L1) — unchanged.

**The one sync-side gap:** the hub ACL in usersync requires
`role == "host"` devices, so cypoe's ws_member devices cannot carry
cypoe's plane even though they ARE cypoe's devices. Workstream WS-3
below widens this: ws_member creds may join the `sync_hosts` of user
planes whose uid is bound to THEIR member identity — scoped to exactly
that uid, never the owner's. Security-sensitive; the wrong direction
leaks a user plane into a shared credential.

## 8. Implementation workstreams (execution cards after sign-off)

| # | Workstream | Reuses | Size |
|---|-----------|--------|------|
| WS-1 | member→uid binding: `user_id` field on members.json rows, resolution at edge surfaces (device token → device → member → uid; cookie → known_as → member) | members.json, `known_as`, `_member_profile_self_id` precedent | M |
| WS-2 | actor threading: `X-Caller-Actor` across remote_dispatch hops, `hardened_workspace_env(ws, actor=)` rewrite, all 5 call sites audited (nucleus, fast_turn, routine, bg, serve_boot) | `ws.env(user=)` param, `X-Caller-Role` pattern | M |
| WS-3 | usersync ws_member ACL widening for member-bound uids | `sync_users()` multi-user iteration, owner_link discrimination | M, security-sensitive |
| WS-4 | memory_context declared in turn records + UI surface for planeless consent (2b) | trace/store records, session metadata | S |
| WS-5 | memory indexing follows declared plane: scan root resolution keys off the turn's actor plane, not ws solo-ness | #273 plane-correct index location | S |
| WS-6 | routing default: member turns prefer actor device (session:host/default_host semantics extended) | remote_dispatch, leases, 503 host_offline | M |

Explicitly NOT in v1: wire-injected memory (rejected, §2c), ambient
multi-user hosts, routine-runs replication (already ruled host-local in
sync-rules-skills-modules).

## 9. Sequencing

Independent of sync lanes #275-278 — this is routing/context
architecture, not replication. Interaction points: #274 fleet uid
convergence is a precondition (landed); the usersync ACL workstream
(WS-3) should land AFTER lane batch-1 settles so the sync invariants
aren't moving under a security-sensitive change. Recommended order:
WS-1 → WS-2 → WS-4/WS-5 → WS-6 → WS-3 last.

## 10. Open questions for the maintainer

- **Q1** — wire-injection: confirm rejection for v1, or should a
  separate boundary-redesign exploration card exist? (Recommendation:
  confirm rejection; the use case it serves — member acts while their
  device is offline AND wants memory — is rare and the privacy cost is
  the entire floor.)
- **Q2** — member→uid binding shape: first-class `user_id` field
  (recommended — auditable, explicit) vs. overloading `known_as` with a
  `user` provider pseudo-binding. `known_as` currently means
  provider-identity claims (telegram/discord subject); mixing planes
  identity into it muddies both.
- **Q3** — should remote turns require the actor's credential to
  co-sign the actor claim (prevents a hub operator from forging
  `X-Caller-Actor` on behalf of a member)? v1 trusts the hub edge like
  it already trusts `X-Caller-Role`; flagging because actor identity is
  privacy-bearing in a way role-narrowing isn't.

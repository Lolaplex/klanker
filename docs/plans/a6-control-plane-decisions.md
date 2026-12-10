# A6 — Rev 4 §15.2 control-plane decisions

Wave A6 prepared this for maintainer review. Each of the eight §15.2
`PROPOSED` items from `klanker-plugin-architecture.md` (mirrored as an
open question in `megaplan.md` §14) gets three things: the **measured
current state** on this branch (`epic/klanker-abi-empty-shell`,
commit `6a4f900` + uncommitted A6 tree), a short option frame, and a
**steelman recommendation** the maintainer can accept or veto. Per
house discipline the recommendation is a position, not a menu — the
options exist to show what is being rejected and why.

"Verb-bound" below means an `abi/v1` verb appears in the declared
matrix (`docs/abi-conformance-matrix.md`, 98 verbs) with at least one
surface cell `pass`. "Missing" means no declared verb or shipped
surface covers the surface.

## 1. Personas, workspaces, access grants — `PROPOSED`

**Current state:** partial. Workspace roots exist and lifecycle is
real (`agents_workspace.Host.create`, `wshare.py` share/unshare/
members/invite/join — over ws frames, not verbs). `turn.submit` plumbs
`persona_id` end-to-end (`TurnRequest.persona_id`), and
`persona_appearance.py` exists. Callers carry grants
(`caller.grants`, `plugin_grant: "cap:secret.use"` in
`abi_packs.py`). But `workspace.*` verbs are **deferred** in the
matrix (absorbed into the Rev 1 workspace-lifecycle review), there is
no `persona.*` verb or persona registry record type, and grants are
envelope metadata, not first-class records.

**Options:** (a) accept — personas and grants become core records
(datoms in `store.db`, `persona.*` + `grant.*` packs); (b) defer —
keep personas as submit-time params and grants as caller metadata
until the workspace-lifecycle review lands; (c) reject — personas stay
out of the control plane entirely.

**Recommendation: accept, sequenced behind the Rev 1 workspace
review.** A persona is a durable record ("who a session speaks as")
and a grant is a durable record ("what a persona may do") — both are
cross-session state that cannot stay envelope metadata once a second
caller class (plugin, cron, remote device) needs the same grant
lookup. The pieces already agree with this shape: the ws frame share
protocol is a grant record in all but name, and `plugin_grant` proves
the per-caller grant check already runs. Rejecting puts two parallel
access models in the plane (ws-share frames vs caller grants); that
split is exactly what §15 is for. The ordering constraint is real
though — `workspace.*` verbs are deferred to the Rev 1 review, and
`persona.*`/`grant.*` records should land in the same datom review so
they pick one canonical store shape, not two.

## 2. Schedules and triggers — `PROPOSED`

**Current state:** exists, partially verb-bound. `klanker cron` runs
harness-executor flow manifests; `trigger.emit` is a shipped kernel
verb; `jobs.call|cancel|catalog|get` give a job surface. What is
missing is a **catalog**: no `schedule.*`/`trigger.list` verb lets a
client enumerate or declare triggers — the trigger contract (§13.7)
is decided, the discovery surface is not.

**Options:** (a) accept — scheduler + trigger catalog are core
(`schedule.list|set|remove`, `trigger.catalog`); (b) defer — cron
flows work today, catalog when a client asks for it; (c) reject —
leave scheduling to harness flow manifests only.

**Recommendation: accept — this is already true, the decision just
ratifies it.** The scheduler is already core (`klanker cron` is a
host command, not a plugin affordance) and `trigger.emit` is already
a kernel verb a plugin can only reach through the host. The only real
addition the proposal needs is the **read side**: a catalog verb so
the web shell/desktop can render "what fires when" without parsing
flow manifests itself. Cheap, and it keeps §13.7's declared-trigger
contract inspectable instead of file-bound. A plugin-owned scheduler
(reject path) would fork exactly the surface §13.7 pinned down.

## 3. Traces and logs — `PROPOSED`

**Current state:** exists as store, missing as chrome.
`agents-traces` is a hard dep; `msgsync.py` projects trace events
into `msg:*`/`session:*`/`frame:*` datoms with cursor offsets. There
are no `trace.*` verbs in the declared matrix and no traces view in
`_web_next` (no `traces.js`; `chat.js` renders the live session
only). The browser is missing on every surface.

**Options:** (a) accept — trace/log browser is core chrome backed by
`trace.*` verbs over the existing datom projection; (b) defer —
msgsync projection exists, chrome when demanded; (c) reject — traces
stay an operator-side `agents-traces` CLI concern.

**Recommendation: accept, but the verb surface is the real decision,
not the chrome.** The datom projection already exists — `msgsync.py`
is the hard half and it is landed. What accepting buys is a
`trace.list|trace.get` pack over that projection plus a web-shell
pane; both are thin. Rejecting strands debugging behind a local CLI
on a platform whose entire premise is remote-capable surfaces
(host-rpc devices cannot run `agents-traces`). The one cost to name:
`trace.*` grows the declared matrix, and per the A6 gate every new
verb must land with transcript evidence — that is the bill for this
item, not a reason to reject it.

## 4. Model and provider configuration — `PROPOSED`

**Current state:** partial. `onboarding.providers` is a shipped pack
verb (provider enumeration for onboarding); `turn.submit` takes
`persona_id`/`host_id` targeting. `RelayConfig` holds provider
settings; `updates.py`/`suite_update.py` know versions. There is no
`model.*`/`provider.set` verb — which model a workspace binds is not
verb-addressable.

**Options:** (a) accept — model/provider binding is core, verb-bound
(`provider.list|select`), next to the weight cache in §13.9; (b)
defer — `onboarding.providers` covers discovery, selection stays
config-file; (c) reject — keep provider config out of the abi surface.

**Recommendation: accept the binding, keep the keys out.** Two halves
with different answers if you merge them. The *binding* ("this
workspace uses this model endpoint") is workspace state — it belongs
in the plane and wants a verb, because a desktop client and a cron
flow both need to read it without parsing config. The *provider keys*
must stay out — `secret.*` already owns bearers
(`secret.mediate`/`secret.set`, `cap:secret.use` plugin grant), and
routing a key through a `provider.*` verb would bypass the
secret-mediation contract that `forbidden` cell on `secret.get` is
protecting. Accept = binding is core + keys stay mediated; that is
the only self-consistent reading.

## 5. Plugin manager — `PROPOSED`

**Current state:** exists and verb-bound. `plugin.install|uninstall|
list|get|enable|disable|reload` are all declared kernel verbs;
`plugin-lifecycle.jsonl` pins the transcript (now including
`plugin.reload` coverage added in A6); `plugins.js` is a shipped
`_web_next` screen. The proposal asks whether this is core chrome —
it already is, in both directions (verbs + UI).

**Options:** (a) accept — ratify; (b) reject — move management into a
plugin.

**Recommendation: accept — the measured state already decided this.**
`plugin.*` sits in `KERNEL_VERBS`, not in a pack a plugin could
provide; the manager is the kernel, and a plugin that manages plugins
would need the same `plugin.install` grants the kernel already gates
behind `plugin_grant` — you would be re-implementing the kernel's own
grant check inside the thing it gates. The only open work this item
implies is the *update channel* half (item 6), not management itself.

## 6. Updates — `PROPOSED`

**Current state:** exists, not verb-bound. `updates.py` does a
non-blocking PyPI check for CLI/MCP entrypoints (env-gated, CI-off);
`suite_update.py` exists. No `update.*` verbs; no update surface in
the web shell; plugins have no manifest-declared update path (plugin
manifests exist for install, but nothing pins a revision/channel for
update).

**Options:** (a) accept — one core update channel; plugins declare
update source in the manifest, never self-fetch; (b) defer — the PyPI
check covers the host, plugin updates are a P3+ concern; (c) reject —
updates stay out-of-band (git/pull).

**Recommendation: accept the channel shape, defer the verb.** The
dangerous failure mode is per-plugin self-fetching: a plugin reaching
its own update source bypasses `plugin.install`'s install-time grant
review — the exact boundary the plugin verbs enforce. So "one core
update channel, manifest-declared" is the right invariant to ratify
*now*, before plugin manifests grow an `update` field someone fills
wrong. But no client needs an `update.check` verb today (the PyPI
notice already reaches CLI and MCP callers), so shipping verbs now
buys declared-matrix surface without a consumer. Ratify the rule;
ship the verb when the plugin manifest schema is written.

## 7. Backup and export — `PROPOSED`

**Current state:** missing as a verb surface, half-exists as
machinery. `migrate.py --to-store` folds file domains into `store.db`
(the export *destination* exists); the never-sync boundary (secrets
vault, `keys/`, `users.json`, hub tokens) is documented in
ARCHITECTURE. No `export.*`/`backup.*` verbs; no operator-export
command; nothing serializes "workspace state + memory + session
history + plugin `state.json`" in one artifact.

**Options:** (a) accept — core `export.*`/`backup.*` pack, secrets
omitted unless operator opts in; (b) defer — migrate-to-store covers
the durable half, full export when a user needs it; (c) reject —
backup is filesystem-level (host root copy), not an abi surface.

**Recommendation: accept — and the secrets-omission clause is the
point, not a detail.** Filesystem-level backup (option c) copies
`keys/` and the secrets vault verbatim — the proposal's "secrets
omitted unless the operator opts in" clause exists precisely because
the correct artifact is *not* a directory copy. The never-sync
boundary already names what must be excluded; an `export.*` pack is
the only shape that can honor it (a datom-aware export walks the same
domain registry `ensure_domains` defines). The work is real — a new
pack, transcript evidence, the opt-in secret path — so this is the
largest of the eight to land, but the decision itself is
uncontroversial: an export that can't keep secrets out is worse than
none.

## 8. Approvals and notifications — `PROPOSED`

**Current state:** exists and verb-bound. `approval.list|get|respond`
are shipped kernel verbs; `session.notifications` is a pack verb;
`AGENTS_APPROVAL_MODE` gates execution; `inbox.js` is a shipped
`_web_next` screen. The inbox-as-core-chrome shape is already the
implementation.

**Options:** (a) accept — ratify; a plugin raises notices only via a
host capability (`cap:notice.raise`); (b) reject — let plugins own
their notice surfaces.

**Recommendation: accept — this is the reference shape for the other
seven.** `approval.*` is the proof that "verb-bound + core chrome +
plugin reaches it only through a capability" works: the approval
inbox renders kernel records it did not create, and the gate is
enforced at the verb, not the UI. The one thing accepting adds is a
narrow `notice.raise`-shaped capability for plugins (today a plugin
has no sanctioned way to surface anything), which belongs in the same
datom/capability review as item 1's grants. Everything else is
ratifying what the matrix already measures green.

## Summary for sign-off

| # | Item | Recommendation | Blocking work if accepted |
|---|---|---|---|
| 1 | Personas/workspaces/grants | accept, sequenced behind Rev 1 workspace review | `persona.*`/`grant.*` datom shape in that review |
| 2 | Schedules/triggers | accept | `schedule.*`/`trigger.catalog` read verbs |
| 3 | Traces/logs | accept | `trace.*` pack over msgsync + web pane |
| 4 | Model/provider config | accept binding only; keys stay in `secret.*` | `provider.select`-shaped verb |
| 5 | Plugin manager | accept (already true) | none |
| 6 | Updates | ratify channel rule now; defer the verb | manifest schema before any `update.*` |
| 7 | Backup/export | accept | `export.*` pack honoring the never-sync boundary |
| 8 | Approvals/inbox | accept (already true) | `cap:notice.raise` capability for plugins |

Accept = the item flips from `PROPOSED` to decided in §15.2; every
new verb named above then owes the A6 matrix a `pass` cell with
transcript evidence before it can ship.

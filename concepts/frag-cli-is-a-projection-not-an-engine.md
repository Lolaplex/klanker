---
type: belief
id: frag-cli-is-a-projection-not-an-engine
provenance: klankerd-abi-empty-shell epic Wave P1c — klanker chat routed
  through the kernel dispatcher (commit on epic branch)
ts: 2026-11-29
---

Belief: `klanker chat` is a thin projection over the abi/v1 kernel, not
an execution engine. A `cli`-class caller submits `turn.submit`; the
turn rides the same registry, lease fabric, provider resolution, and
multi-host routing as HTTP and in-proc callers. There is exactly ONE
turn execution truth in the system (the kernel); the relay's wire
surface, the CLI, and future desktop/voice surfaces are projections of
it.

Corollary discovered at first real use: the legacy executor
(`Nucleus.run_turn`) silently violated `ws.default_host` bindings by
always executing locally. The kernel path honors
`session:host > ws.default_host > local` resolution, so a CLI turn on a
bound workspace now *forwards* — with a loud notice or an honest
`provider_unavailable` failure when the bound host is unreachable —
rather than pretending the binding does not exist. What looks like a
CLI "regression" on a bound workspace is the multi-host fabric working
for the first time on that surface.

The `KLANKER_ABI_TURNS=0` escape hatch restores the legacy executor for
exactly the callers that still need it (`klanker bg` workers,
detached-session internals) and is scheduled for removal at P6.

Mediation discipline: fields abi/v1 cannot yet represent
(provider/workdir/channel/session-resume) travel in transport-sealed
input keys (`_klanker_legacy` for `legacy-http`, `_klanker_cli` for
`cli`), keyed by binding so one transport's mediation cannot be
smuggled across another's trust boundary. P6 must specify or retire
both keys.

Open question: remote stream rendering into the CLI for forwarded
turns (caller-follows-executing-host) is a later projection wave; today
the CLI exits loudly after submit.

---
type: concept
id: frag-self-deploy-ends-at-push
provenance: sigmanas self-improve loop — klanker rebuilds its own image inside its own container
ts: 2026-11-20
---

Belief: klanker's deployment is self-rebuilding, and the boundary is `docker push`.

The container may pull its own source (`/src` mount), run `docker build`
through the socket (proxy `BUILD=1` preferred, raw socket accepted on
single-tenant hosts), and push to the registry. It **never recreates
itself** — a container that runs `compose up` on its own service kills the
process mid-flight and leaves the swap to luck. Recreation is the host's
job: `pull-latest.sh` cron runs `compose up -d --pull always` and recreates
only when the digest moved.

Why: agent work inside a container ends at the push. The lifecycle swap —
old container down, new container up — is a host privilege, exercised on a
schedule the agent cannot wedge. This keeps the self-improve loop honest:
klanker can change what it runs, but cannot control *when* the old self
stops running.

Concretely: `entrypoint.sh` already self-wires the docker-socket gid at
boot (no `group_add` needed). The public image stays generic — a
deployment's extras (devin-cli on sigmanas, ACP env) live in an overlay
`Dockerfile.nas` + the host's `compose.yml`, both outside the repo;
`KLANKER_DOCKERFILE` names the Dockerfile self-deploy builds. ACP auth is
runtime env (`AGENTS_ACP_API_KEY`), never a layer. The registry stays
localhost-bound — remote pushes keep the docker-save/scp flow, so no TLS
termination is needed on `sigmanas.local`.

**Overlay mode builds base first.** An overlay `FROM` the registry's last
published image is a trap: layering devin on yesterday's base ships a
stale suite and the whole loop below the overlay becomes a no-op
(measured 2026-11-20 — the pushed overlay carried pre-ACP relay while
dev had it). With `KLANKER_DOCKERFILE` set, self-deploy builds the public
`Dockerfile` against `$KLANKER_REF` first, then layers the overlay onto
that fresh base via `BASE_IMAGE`. The overlay pins its FROM to the build
output, never to the registry tag.

**Deploy decisions need a SHA check, not agent intuition.** Measured
2026-11-22 on the Coolify deploy: the agent's emergent `POST
/api/v1/deploy` calls queued up to three same-commit rebuilds in two
minutes, and did not fire at all when merges landed outside an agent
turn. `klanker drift` makes detection deterministic: installed
`agents-*` SHAs vs `git ls-remote` tips, reporting drift without
deploying. The rollout trigger belongs to the host overlay, which can
consume that signal and call whatever host-specific deploy API it owns.
Where a webhook *does* cover the main repo (VPS), `KLANKER_DEPLOY_WEBHOOK`
tells the agent not to double the build.

**The public repo never carries deployment wiring.** Measured 2026-11-29:
the GHCR pipeline briefly embedded a personal VPS deploy step (SSH as
root, Coolify app UUID env, host address) in the public repository's
`docker.yml`. That is the same violation class as devin-cli in the public
image — one layer up. The public workflow ends at `docker push`; the
host-side watcher (pull timer + digest comparison + Coolify API on
localhost) owns the rollout, exactly the split this concept established
for self-deploy. A public repo is read by the world: even with every
secret value hidden, the workflow body itself is infrastructure
fingerprinting. Deployment wiring lives with the deployment — host cron,
host scripts, private ops repos — never in product CI.

**Cache keys carry truth or the build is slow forever.** Measured
2026-12-07 on sigmanas: a floating `python:3.12-slim` republish silently
invalidated every downstream layer (~316 s of apt), and the timestamp
`CACHE_BUST` rebuilt all 12 suite wheels (~204 s) even when no repo
moved. Two rules followed: base images are digest-pinned in the
Dockerfile (bumped deliberately, never silently), and the suite-layer
bust key is a hash of `git ls-remote` resolutions — the key changes
exactly when the code does. Deployment payload that is not product
contract (devin-cli, buildx) lives on host mounts, so the overlay adds
one symlink instead of ~330 MB of image plus a 333 MB build context.

Open: whether the drift watch should be a harness schedule (`klanker
cron` manifest per host) or a routine — a bare scheduled verb fits the
manifest shape already used for briefings.

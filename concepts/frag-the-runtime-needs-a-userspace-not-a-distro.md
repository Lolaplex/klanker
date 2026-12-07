---
type: concept
id: frag-the-runtime-needs-a-userspace-not-a-distro
provenance: sigmanas alpine measurement 2026-12-07 — musl build verified serving
ts: 2026-12-07
---

Belief: the runtime image's contract is a handful of named capabilities —
`python`, `git`, `docker` CLI, `sh`, a privilege-drop binary — not "a
Debian system". Any userspace that satisfies the contract may sit
underneath it.

The ROADMAP descoped an alpine base on musl wheel risk and marginal win.
Measured instead: every compiled suite dep (cffi, blake3, pynacl,
websockets) resolves a musllinux wheel, the image drops ~47% (121 vs
227 MB), and it serves identically — provided the entrypoint stops
assuming util-linux. BusyBox's gaps are specific and enumerable:
`setpriv` lacks `--reuid` (su-exec covers it), `usermod`/`groupadd` are
`addgroup`, `getent` is awk over `/etc/group`. Naming the capability
contract is what makes the base swappable; distro assumptions are what
pin it.

Why: the kernel question is already settled — a container boots no
kernel, so a unikernel's millisecond startup cannot beat it; all boot
cost is userspace (interp + imports + `.pyc` compile, ~5 s cold on a
NAS CPU — hence the baked closure). The payload above the userspace —
docker CLI 43 MB, git 40 MB, venv 16 MB — is where the real bytes live.

Concretely: `Dockerfile.alpine` is a first-class opt-in variant
(`KLANKER_BASE_DOCKERFILE` in self-deploy); the Debian `Dockerfile`
stays the public default until a maintainer flips it. `entrypoint.sh`
probes/falls back across busybox gaps so it runs on either. New
compiled deps must be checked for musllinux wheels — the builder stage
carries gcc/musl-dev so source builds still work, but a dep that
compiles adds minutes to the suite layer.

Resolved 2026-12-07: docker CLI is a host mount in the alpine variant —
`/usr/local/bin/docker:ro` from the host, the same pattern devin/buildx
already use. The Synology client is a static Go binary (verified running
on musl, version-matched 24.0.2↔24.0.2), so the mount also dissolves the
fresh-host bootstrap question: any host running dockerd already has its
own CLI to lend. Landed ~81 MB.

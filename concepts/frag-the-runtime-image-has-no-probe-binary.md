---
type: concept
id: frag-the-runtime-image-has-no-probe-binary
provenance: NAS overlay audit 2026-12-07 — container reported `unhealthy` since W24-01
ts: 2026-12-07
---

Belief: the slim runtime image carries no HTTP client binary — the only
guaranteed probe is the python interpreter it exists to run.

W24-01 removed curl and wget from the runtime stage, but the compose
healthchecks kept exec'ing `curl -f http://127.0.0.1:8000/health`. Every
deploy since then has reported `unhealthy` while serving fine — the check
failed on "executable not found", never on the probe itself.

Why: a healthcheck is part of the image contract, not the deployment's.
Any probe that assumes a binary outside the base image's guaranteed set
(`python`, `git`, `docker`) silently breaks the next time the image gets
slimmer. `python -c "import urllib.request..."` is the honest probe: the
interpreter is the one thing the image cannot shed.

Concretely: healthchecks in compose files must exec python, never
curl/wget. Deployment binaries that are not product contract (devin-cli,
docker-buildx) belong to host mounts, not image layers — a mount keeps
the binary updatable without a rebuild and keeps the base image the same
artifact every host runs.

Open: none.

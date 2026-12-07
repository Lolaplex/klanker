#!/bin/sh
# self-deploy.sh — rebuild and push the klanker image from inside the
# klanker container. Requires the compose mounts that make this possible:
#   /var/run/docker.sock  (docker API; group_add <docker-sock gid>)
#   <repo checkout>:/src  (this git clone, kept on KLANKER_REF)
#
# The container does NOT recreate itself — that is the host's job.
# /volume1/docker/pull-latest.sh (host cron, ~5min) runs
# `compose up -d --pull always` and recreates only when the digest moved.
# This script's contract ends at `docker push`.
#
# Env:
#   KLANKER_SRC      repo checkout inside the container (default /src)
#   KLANKER_REF      git ref to build (default dev)
#   KLANKER_IMAGE    image name without registry (default klanker)
#   KLANKER_TAGS     space-separated tags (default "latest")
#   KLANKER_REGISTRY push target reachable from the NAS (default 127.0.0.1:9500)
#   KLANKER_DOCKERFILE Dockerfile path relative to $SRC (default Dockerfile;
#                      e.g. Dockerfile.nas for a deployment-specific overlay)
#   KLANKER_BASE_DOCKERFILE
#                    Dockerfile used for the base build in overlay mode
#                    (default Dockerfile; e.g. Dockerfile.alpine on sigmanas)
#   GITHUB_TOKEN     needed while any suite repo is private (BuildKit secret mount)
set -eu

export DOCKER_BUILDKIT=1

SRC="${KLANKER_SRC:-/src}"
REF="${KLANKER_REF:-dev}"
IMAGE="${KLANKER_IMAGE:-klanker}"
TAGS="${KLANKER_TAGS:-latest}"
REGISTRY="${KLANKER_REGISTRY:-127.0.0.1:9500}"
DOCKERFILE="${KLANKER_DOCKERFILE:-Dockerfile}"
BASE_DOCKERFILE="${KLANKER_BASE_DOCKERFILE:-Dockerfile}"
LOCAL="${IMAGE}:selfbuild"

echo "self-deploy: fetching $REF in $SRC"
# /src is a host-owned checkout — the container user needs the safe.directory
# exception once per boot (git config lives in $HOME=/data, persists on the
# volume, but this is cheap and idempotent).
git config --global --add safe.directory "$SRC" 2>/dev/null || true
SELF_SHA_BEFORE="$(sha256sum "$0" 2>/dev/null | cut -d' ' -f1 || true)"
git -C "$SRC" fetch origin "$REF"
# /src is build-only: reset hard, then clear drift — but keep untracked
# overlay files (Dockerfile.nas, compose.nas.*) that live only on the host.
git -C "$SRC" reset --hard "origin/$REF"
git -C "$SRC" clean -fd -e 'Dockerfile.nas' -e 'compose.nas.*'

# sh reads this script lazily — a reset that changed it would leave the rest
# of the run executing the OLD file (measured 2026-12-07: the suite-key code
# below shipped but the run still used the timestamp bust). Re-exec once,
# only when the reset actually rewrote us.
if [ "${SELF_DEPLOY_REEXEC:-0}" != "1" ] && [ "$0" != "stdin" ]; then
    SELF_SHA_AFTER="$(sha256sum "$0" 2>/dev/null | cut -d' ' -f1 || true)"
    if [ -n "$SELF_SHA_BEFORE" ] && [ "$SELF_SHA_BEFORE" != "$SELF_SHA_AFTER" ]; then
        echo "self-deploy: script changed under the reset — re-exec'ing"
        SELF_DEPLOY_REEXEC=1 exec sh "$0" "$@"
    fi
fi

# Key the suite pip layer to what the refs actually resolve to, not to a
# timestamp: when no suite repo moved, the 12-repo clone+wheel layer hits
# BuildKit cache (~3.5 min saved on a typical deploy); any moved ref changes
# the key and busts exactly like before.
if [ -n "${GITHUB_TOKEN:-}" ]; then
    export GIT_CONFIG_COUNT=1
    export GIT_CONFIG_KEY_0=credential.helper
    export GIT_CONFIG_VALUE_0='!f() { echo username=x-access-token; echo "password=${GITHUB_TOKEN}"; }; f'
fi
SUITE_REQS="$(SUITE_REF="$REF" python "$SRC/scripts/dev-suite.py" --emit)"
# One ls-remote per suite repo, in parallel — sequential probes cost ~1 s
# each against github.com (12 repos ≈ 15 s of a 60 s deploy). The repo list
# goes through a temp file, not a pipe: a `while` loop fed by a pipeline is
# a subshell, and its background jobs are not the parent's children — `wait`
# would return instantly and `cat` would read empty files (measured
# 2026-12-07: key collapsed to the sha256 of nothing, e3b0c44...).
# Results land in per-repo files, then concat in sorted filename order so
# the key is a deterministic function of resolutions, not completion order.
PROBE_DIR="$(mktemp -d)"
printf '%s\n' "$SUITE_REQS" \
    | sed -nE 's|.*github\.com/([^ ]+)\.git@([^ ]+).*|\1 \2|p' > "$PROBE_DIR/repos"
while read -r repo ref; do
    f=$(printf '%s' "$repo" | tr '/ ' '__')
    ( git ls-remote "https://github.com/${repo}.git" "$ref" 2>/dev/null | cut -f1 || echo "?$ref" ) > "$PROBE_DIR/$f.sha" &
done < "$PROBE_DIR/repos"
wait
BUST="$(cat "$PROBE_DIR"/*.sha | sha256sum | cut -c1-16)"
rm -rf "$PROBE_DIR"
echo "self-deploy: suite key $BUST"

# No-op short-circuit: when the checkout, suite resolutions, and the files
# that shape the image are identical to the last deploy, there is nothing
# to build or push — the registry already holds this exact image.
RUN_DIR="${AGENTS_HOST_DIR:-/data/.agents}/run"
STAMP_FILE="$RUN_DIR/self-deploy.stamp"
STAMP="$(printf '%s\n' "$REF" "$(git -C "$SRC" rev-parse HEAD)" "$BUST" \
    "$(cat "$SRC/$BASE_DOCKERFILE" "$SRC/$DOCKERFILE" "$SRC/entrypoint.sh" 2>/dev/null | sha256sum | cut -c1-16)" \
    "$REGISTRY/$IMAGE" | sha256sum | cut -c1-16)"
mkdir -p "$RUN_DIR" 2>/dev/null || true
if [ -f "$STAMP_FILE" ] && [ "$(cat "$STAMP_FILE" 2>/dev/null)" = "$STAMP" ]; then
    echo "self-deploy: unchanged since last deploy ($STAMP) — nothing to do"
    exit 0
fi
BUILD_ARGS="--build-arg SUITE_REF=$REF --build-arg CACHE_BUST=$BUST --build-arg BUILDKIT_INLINE_CACHE=1 --cache-from $REGISTRY/$IMAGE:latest"
SECRET_ARGS=""
if [ -n "${GITHUB_TOKEN:-}" ]; then
    SECRET_ARGS="--secret id=github_token,env=GITHUB_TOKEN"
else
    echo "self-deploy: GITHUB_TOKEN unset — build fails if any suite repo is private" >&2
fi

if [ "$DOCKERFILE" != "Dockerfile" ]; then
    # Overlay mode: the overlay is FROM the registry's previous image, so
    # building it alone ships a stale suite. Build the public image first —
    # that is what tracks $REF — then layer the overlay on the fresh base.
    echo "self-deploy: building base image first (ref=$REF, dockerfile=$BASE_DOCKERFILE)"
    # shellcheck disable=SC2086
    docker build $BUILD_ARGS $SECRET_ARGS -f "$SRC/$BASE_DOCKERFILE" -t "$LOCAL" "$SRC"
    echo "self-deploy: layering overlay $DOCKERFILE on fresh base"
    docker build --build-arg "BASE_IMAGE=$LOCAL" -f "$SRC/$DOCKERFILE" -t "$LOCAL" "$SRC"
else
    echo "self-deploy: building $LOCAL (ref=$REF, dockerfile=$DOCKERFILE)"
    # shellcheck disable=SC2086
    docker build $BUILD_ARGS $SECRET_ARGS -f "$SRC/$DOCKERFILE" -t "$LOCAL" "$SRC"
fi

for tag in $TAGS; do
    target="$REGISTRY/$IMAGE:$tag"
    docker tag "$LOCAL" "$target"
    echo "self-deploy: pushing $target"
    docker push "$target"
done

printf '%s\n' "$STAMP" > "$STAMP_FILE" 2>/dev/null || true
echo "self-deploy: pushed — host pull-latest.sh recreates on digest move"

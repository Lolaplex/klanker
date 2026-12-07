#!/bin/sh
set -e

# Host layout only: workspaces live under <host>/workspaces, host-level dirs
# hold keys/run/cache/logs. No global domain overrides — every workspace owns
# its memory/traces/schedules/modules (D-default-ws, D-workdir-default).
mkdir -p /data /data/.agents/workspaces /data/.agents/run /data/.agents/cache /data/.agents/keys /data/.agents/logs
export AGENTS_HOST_DIR="${AGENTS_HOST_DIR:-/data/.agents}"

# Deliberately unset: process-global workspace, workdir, home/root aliases and
# domain-dir overrides. First start creates workspace 'default'; with several
# workspaces Host.resolve_entry_workspace() picks AGENTS_WORKSPACE, the
# configured default_workspace, 'default', or the first workspace by id.

# Optional auto-migration of a legacy host-level layout (container only).
# Local serves never auto-migrate; run `agents-workspace migrate` by hand.
if [ "${AGENTS_AUTO_MIGRATE:-0}" = "1" ]; then
    if ! python -m agents_workspace migrate --yes > /tmp/migrate.log 2>&1; then
        echo "[migrate] FAILED" >&2
        cat /tmp/migrate.log >&2
        exit 1
    fi
    sed 's/^/[migrate] /' /tmp/migrate.log
fi

# One interpreter for both setup hooks — a second `python -c` costs a full
# interpreter start (~150 ms on cold containers).
python - <<'PY' 2>/dev/null || true
try:
    from klanker.overlay import install_overlay
    install_overlay()
except Exception:
    pass
try:
    from klanker.git_identity import setup_git_identity
    setup_git_identity()
except Exception:
    pass
PY
# Host-side writes can land root-owned on the bind mount; recurse only when
# the short-circuit probe finds a mismatch, so clean boots skip the chown
# syscall over every file in /data.
if [ -n "$(find /data -xdev ! -user klanker -print -quit 2>/dev/null)" ]; then
    chown -R klanker:klanker /data 2>/dev/null || true
fi
chmod 775 /data 2>/dev/null || true
[ -f /data/.git-credentials ] && chmod 600 /data/.git-credentials 2>/dev/null || true
[ -f /data/.gitconfig ] && chmod 644 /data/.gitconfig 2>/dev/null || true

# Docker socket: join the socket's group. Never make the socket world-writable.
# If group setup fails, set group_add on the service to the host socket gid
# (stat -c %g /var/run/docker.sock). getent/groupadd/usermod don't exist on
# busybox bases — awk + addgroup cover alpine.
if [ -S /var/run/docker.sock ] && [ "$(id -u)" = "0" ]; then
    sock_gid=$(stat -c '%g' /var/run/docker.sock 2>/dev/null || true)
    if [ -n "$sock_gid" ]; then
        sock_group=$(awk -F: -v g="$sock_gid" '$3==g {print $1; exit}' /etc/group 2>/dev/null || true)
        if [ -z "$sock_group" ]; then
            groupadd --gid "$sock_gid" dockerhost 2>/dev/null \
                || addgroup -g "$sock_gid" dockerhost 2>/dev/null || true
            sock_group=dockerhost
        fi
        usermod -aG "$sock_group" klanker 2>/dev/null \
            || addgroup klanker "$sock_group" 2>/dev/null || true
    fi
fi

# Drop privileges to klanker user if started as root. BusyBox setpriv lacks
# --reuid, so probe it once and fall back to su-exec on alpine.
if [ "$(id -u)" = "0" ]; then
    if setpriv --reuid=klanker --regid=klanker --init-groups true 2>/dev/null; then
        exec setpriv --reuid=klanker --regid=klanker --init-groups "$@"
    else
        exec su-exec klanker "$@"
    fi
else
    exec "$@"
fi

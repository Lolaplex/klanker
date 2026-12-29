# syntax=docker/dockerfile:1
# docker CLI is a static Go binary — copied, never apt-installed. No gnupg,
# no docker apt repo in the runtime image. ARG must precede the first FROM
# to be usable in any FROM line.
ARG DOCKER_CLI_IMAGE=docker:28-cli@sha256:625d9431a9f54c5a2bc90f24f0e1c3d55b1349fd857dd85035f98c2c9acbdd4d

# Base images are digest-pinned: a floating tag (python:3.12-slim) republishes
# under the same name and silently invalidates every downstream cache layer —
# measured 2026-12-07 on sigmanas, a base move cost a full ~6 min rebuild of
# unchanged inputs. Bump digests deliberately, in one commit.

# --- stage 1: dashboard build (node is discarded, runtime is python-only) ---
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS web
RUN corepack enable
WORKDIR /web
COPY apps/web/package.json apps/web/pnpm-lock.yaml apps/web/pnpm-workspace.yaml ./
RUN pnpm config set dangerouslyAllowAllBuilds true && pnpm install --frozen-lockfile
COPY apps/web ./
ENV NODE_OPTIONS=--max-old-space-size=1536
RUN pnpm build

# --- stage 2: suite builder — git+curl+pip weight never reaches the runtime ---
FROM python:3.12-slim@sha256:5e2bdb1b0d542d5039cffb8181c65930093949194a65c365dfb1b0fe13a4fa5b AS builder
RUN apt-get update && apt-get install -y --no-install-recommends git curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN python -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"

WORKDIR /app

# Private suite repos authenticate via BuildKit secret mount `id=github_token`
# during pip install so no token ever enters ARG, ENV, .gitconfig, or image layers.
COPY pyproject.toml README.md ./
COPY _build ./_build
COPY scripts/dev-suite.py ./scripts/dev-suite.py

# SUITE_REF is the default git ref for every suite package. Default is
# `main` (latest release); pass --build-arg SUITE_REF=dev for lock-step
# dev builds — self-deploy.sh already forwards KLANKER_REF here.
# Per-package override: *_REF (e.g. RELAY_REF=main).
ARG SUITE_REF=main
ARG WORKSPACE_REF=${SUITE_REF}
ARG HARNESS_REF=${SUITE_REF}
ARG RELAY_REF=${SUITE_REF}
ARG MEMORY_REF=${SUITE_REF}
ARG TRACES_REF=${SUITE_REF}
ARG TERMINAL_REF=${SUITE_REF}
ARG CALENDAR_REF=${SUITE_REF}
ARG BROWSER_REF=${SUITE_REF}
ARG SYNC_REF=${SUITE_REF}
ARG KEYS_REF=${SUITE_REF}
ARG VOICE_REF=${SUITE_REF}
ARG STORE_REF=${SUITE_REF}
ARG WIRE_REF=${SUITE_REF}

# The suite dep list is generated from pyproject.toml — adding an agents-*
# dep there reaches the image automatically; the *_REF ARGs stay the
# per-package override surface. One resolver pass also orders the
# workspace contract before its dependents.
# CACHE_BUST invalidates only the suite-package layer when a branch tip moved
# but the ref name did not.
ARG CACHE_BUST=6
RUN --mount=type=secret,id=github_token \
    set -eu; \
    if [ -s /run/secrets/github_token ]; then \
        export GIT_CONFIG_COUNT=1; \
        export GIT_CONFIG_KEY_0=credential.helper; \
        export GIT_CONFIG_VALUE_0='!f() { echo username=x-access-token; printf "password=%s\n" "$(tr -d "\r\n" </run/secrets/github_token)"; }; f'; \
    fi; \
    echo "klanker-suite cache=${CACHE_BUST} ref=${SUITE_REF} workspace=${WORKSPACE_REF} harness=${HARNESS_REF} relay=${RELAY_REF} memory=${MEMORY_REF} traces=${TRACES_REF} terminal=${TERMINAL_REF} calendar=${CALENDAR_REF} browser=${BROWSER_REF} sync=${SYNC_REF} keys=${KEYS_REF} voice=${VOICE_REF} store=${STORE_REF} wire=${WIRE_REF}"; \
    python scripts/dev-suite.py --emit > /tmp/suite-reqs.txt; \
    pip install --no-cache-dir -r /tmp/suite-reqs.txt

# User workspace tooling (the deployment's personal_tools.py — briefing
# cron, backup verbs) runs INSIDE this image and is operator-owned code,
# not suite source: it never enters a pyproject dep list. The briefing
# cron died with ModuleNotFoundError: httpx on the deployed image
# (klanker#287). httpx is the image-level requirement for that tooling
# surface — declared here because klanker itself installs --no-deps (its
# agents-* deps must resolve from git refs, not PyPI) and no suite
# package may depend on a client library only user tools import.
RUN pip install --no-cache-dir "httpx>=0.27,<1" \
    && python -c "import httpx; print('httpx image check:', httpx.__version__)"

# agents-browser is the Python CDP client only. Chromium is not installed;
# set AGENTS_BROWSER_BIN when a browser binary is required.
# SUITE_REF=main stamps klanker at [project].version (KLANKER_RELEASE=1).
# Any other ref is a dev build: its local version sorts above that release.
COPY src ./src
COPY --from=web /web/dist ./src/klanker/_web
RUN if [ "$SUITE_REF" = "main" ]; then export KLANKER_RELEASE=1; fi; \
    pip install --no-cache-dir --no-deps .

# Strip everything the runtime never executes: pip/setuptools inside the venv,
# tzdata (redundant on Linux where /usr/share/zoneinfo exists), byte-compiled
# caches and test suites shipped inside third-party packages.
RUN rm -rf /opt/venv/lib/python3.12/site-packages/pip \
           /opt/venv/lib/python3.12/site-packages/pip-*.dist-info \
           /opt/venv/lib/python3.12/site-packages/setuptools \
           /opt/venv/lib/python3.12/site-packages/setuptools-*.dist-info \
           /opt/venv/lib/python3.12/site-packages/pkg_resources \
           /opt/venv/lib/python3.12/site-packages/_distutils_hack \
           /opt/venv/lib/python3.12/site-packages/tzdata \
           /opt/venv/lib/python3.12/site-packages/tzdata-*.dist-info \
           /opt/venv/bin/pip* \
    && find /opt/venv -type d -name __pycache__ -prune -exec rm -rf {} + \
    && find /opt/venv -type d -name tests -prune -exec rm -rf {} + 2>/dev/null || true

# Static docker CLI source stage (see top-of-file ARG).
FROM ${DOCKER_CLI_IMAGE} AS dockercli

# --- stage 3: runtime ---
FROM python:3.12-slim@sha256:5e2bdb1b0d542d5039cffb8181c65930093949194a65c365dfb1b0fe13a4fa5b

# Runtime needs: git (session worktrees, drift checks) and ca-certificates.
# Debian git hard-depends on perl (~57 MB) for subcommands klanker never
# invokes (add -i, send-email, svn/cvs bridges, instaweb). Core git —
# clone/fetch/worktree/commit/push/rebase — is C and does not need perl, so
# the perl packages are force-purged in the same layer and the build itself
# proves the survivors work: a real https clone is the gate. curl stays
# installed: container runtimes and PaaS platforms run HTTP healthchecks with
# curl inside the container — dropping it breaks deploy health gates.
# poppler-utils turns scanned PDFs into pictures for the model.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates curl poppler-utils \
    && dpkg --force-depends --force-remove-essential -P $(dpkg-query -W -f='${Package}\n' 2>/dev/null | grep -E '^(perl|perl-base|perl-modules-[0-9.]+|libperl[0-9.]+|liberror-perl)$' | tr '\n' ' ') 2>/dev/null || true; \
    rm -rf /var/lib/apt/lists/* \
    && cd /tmp && git clone --depth 1 https://github.com/octocat/Hello-World.git perl-gate \
    && git -C perl-gate log --oneline -1 \
    && git -C perl-gate worktree list \
    && rm -rf /tmp/perl-gate \
    && pdftoppm -v

# Optional static docker CLI (~43 MB): off by default (hosts needing
# docker-in-docker can pass --build-arg INSTALL_DOCKER_CLI=1 or bind-mount
# /usr/local/bin/docker).
ARG INSTALL_DOCKER_CLI=0
RUN --mount=type=bind,from=dockercli,source=/usr/local/bin/docker,target=/tmp/docker \
    if [ "$INSTALL_DOCKER_CLI" = "1" ]; then \
        cp /tmp/docker /usr/local/bin/docker && chmod +x /usr/local/bin/docker; \
    fi

# Strip base-image weight the runtime never uses: pip, idle, the stdlib test
# package, tkinter/turtle, ensurepip, dead stdlib (2to3, pydoc_data, venv,
# unittest), plus Debian docs/completions. Saves ~30 MB of dead bytes per pull.
RUN rm -rf /usr/local/lib/python3.12/idlelib \
           /usr/local/lib/python3.12/test \
           /usr/local/lib/python3.12/tkinter \
           /usr/local/lib/python3.12/turtledemo.py \
           /usr/local/lib/python3.12/turtle.py \
           /usr/local/lib/python3.12/ensurepip \
           /usr/local/lib/python3.12/lib2to3 \
           /usr/local/lib/python3.12/pydoc_data \
           /usr/local/lib/python3.12/venv \
           /usr/local/lib/python3.12/unittest \
           /usr/local/lib/python3.12/site-packages/pip \
           /usr/local/lib/python3.12/site-packages/pip-*.dist-info \
           /usr/local/lib/python3.12/site-packages/setuptools \
           /usr/local/lib/python3.12/site-packages/pkg_resources \
           /usr/local/bin/pip* \
           /usr/share/doc \
           /usr/share/gitweb \
           /usr/share/bash-completion \
           /usr/share/common-licenses 2>/dev/null || true

# Optional ACP agent for agents-relay acp-run: INSTALL_DEVIN=1 bakes
# devin-cli into the image (AGENTS_ACP_CMD="devin acp"; credentials live
# on /data or come via WINDSURF_API_KEY/AGENTS_ACP_API_KEY env). Off by
# default everywhere — release images stay generic; deploys that need it
# build with --build-arg INSTALL_DEVIN=1 or mount a host binary. curl and
# ca-certificates already ship in the runtime stage above. The installer's
# trailing `devin setup` is interactive and fails headless; the binary itself
# is installed before it, so we verify the binary, not the exit code.
ARG INSTALL_DEVIN=0
RUN if [ "$INSTALL_DEVIN" = "1" ]; then \
        export HOME=/opt/devin-home \
        && mkdir -p "$HOME" && chmod 755 "$HOME" \
        && (curl -fsSL https://cli.devin.ai/install.sh | bash || true) \
        && test -x /opt/devin-home/.local/bin/devin \
        && ln -sf /opt/devin-home/.local/bin/devin /usr/local/bin/devin \
        && /usr/local/bin/devin version; \
    fi

COPY --from=builder /opt/venv /opt/venv
ENV PATH="/data/.local/bin:/opt/venv/bin:$PATH"

WORKDIR /app

RUN useradd -m -d /data klanker && mkdir -p /data/.agents/workspaces /data/.agents/run /data/.agents/cache /data/.agents/keys /data/.agents/logs && chown -R klanker:klanker /data

COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# Bake bytecode for the serve-path import closure (~4.5 MB) — the base
# strips .pyc, so a cold container otherwise pays ~5 s of parse+compile
# before the first log line on a slow NAS CPU. Closure, not compileall:
# compiling all of stdlib costs ~25 MB for modules never imported.
RUN python -c 'import klanker.__main__, klanker.cli, klanker.overlay, klanker.git_identity, agents_relay.web, agents_relay.discord_adapter, agents_relay.telegram_adapter' || true

USER klanker
ENV HOME=/data \
    PYTHONUNBUFFERED=1 \
    RELAY_HOST=0.0.0.0 \
    RELAY_PORT=8000 \
    KLANKER_ALWAYS_ON=1 \
    LOOP_PROVIDER=openai.default

EXPOSE 8000

ENTRYPOINT ["/entrypoint.sh"]
CMD ["python", "-m", "klanker", "serve"]

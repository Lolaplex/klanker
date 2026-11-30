# syntax=docker/dockerfile:1
# --- stage 1: dashboard build (node is discarded, runtime is python-only) ---
FROM node:22-alpine AS web
RUN corepack enable
WORKDIR /web
COPY apps/web/package.json apps/web/pnpm-lock.yaml apps/web/pnpm-workspace.yaml ./
RUN pnpm config set dangerouslyAllowAllBuilds true && pnpm install --frozen-lockfile
COPY apps/web ./
ENV NODE_OPTIONS=--max-old-space-size=1536
RUN pnpm build

FROM python:3.12-slim

RUN apt-get update && apt-get install -y --no-install-recommends curl git ca-certificates gnupg \
    && install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
       > /etc/apt/sources.list.d/docker.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends docker-ce-cli \
    && rm -rf /var/lib/apt/lists/*

# Optional ACP agent for agents-relay acp-run: INSTALL_DEVIN=1 bakes
# devin-cli into the image (AGENTS_ACP_CMD="devin acp"; credentials live
# on /data or come via WINDSURF_API_KEY/AGENTS_ACP_API_KEY env). Off by
# default — release images stay generic. The installer's trailing
# `devin setup` is interactive and fails headless; the binary itself is
# installed before it, so we verify the binary, not the exit code. This
# layer intentionally sits before source COPY instructions so app changes
# never invalidate the binary install.
ARG INSTALL_DEVIN=0
RUN if [ "$INSTALL_DEVIN" = "1" ]; then \
        export HOME=/opt/devin-home \
        && mkdir -p "$HOME" && chmod 755 "$HOME" \
        && (curl -fsSL https://cli.devin.ai/install.sh | bash || true) \
        && test -x /opt/devin-home/.local/bin/devin \
        && ln -sf /opt/devin-home/.local/bin/devin /usr/local/bin/devin \
        && /usr/local/bin/devin version; \
    fi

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

# The suite dep list is generated from pyproject.toml — adding an agents-*
# dep there reaches the image automatically; the *_REF ARGs stay the
# per-package override surface. One resolver pass also orders the
# workspace contract before its dependents.
# CACHE_BUST invalidates only the suite-package layer when a branch tip moved
# but the ref name did not. Frontend and klanker source COPYs deliberately
# happen after this layer, so their edits reuse all twelve agents-* installs.
ARG CACHE_BUST=6
RUN --mount=type=secret,id=github_token \
    set -eu; \
    if [ -s /run/secrets/github_token ]; then \
        export GIT_CONFIG_COUNT=1; \
        export GIT_CONFIG_KEY_0=credential.helper; \
        export GIT_CONFIG_VALUE_0='!f() { echo username=x-access-token; printf "password=%s\n" "$(tr -d "\r\n" </run/secrets/github_token)"; }; f'; \
    fi; \
    echo "klanker-suite cache=${CACHE_BUST} ref=${SUITE_REF} workspace=${WORKSPACE_REF} harness=${HARNESS_REF} relay=${RELAY_REF} memory=${MEMORY_REF} traces=${TRACES_REF} terminal=${TERMINAL_REF} calendar=${CALENDAR_REF} browser=${BROWSER_REF} sync=${SYNC_REF} keys=${KEYS_REF} voice=${VOICE_REF} store=${STORE_REF}"; \
    python scripts/dev-suite.py --emit > /tmp/suite-reqs.txt; \
    pip install --no-cache-dir -r /tmp/suite-reqs.txt

# agents-browser is the Python CDP client only. Chromium is not installed;
# set AGENTS_BROWSER_BIN when a browser binary is required. The vendored
# dashboard copy stays immediately before the cheap klanker-only install:
# frontend-only changes never force the suite-package layer above to rerun.
# SUITE_REF=main stamps klanker at [project].version (KLANKER_RELEASE=1).
# Any other ref is a dev build: its local version sorts above that release.
COPY src ./src
COPY --from=web /web/dist ./src/klanker/_web
RUN if [ "$SUITE_REF" = "main" ]; then export KLANKER_RELEASE=1; fi; \
    pip install --no-cache-dir --no-deps .

RUN useradd -m -d /data klanker && mkdir -p /data/.agents/workspaces /data/.agents/run /data/.agents/cache /data/.agents/keys /data/.agents/logs && chown -R klanker:klanker /data

COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

USER klanker
ENV HOME=/data \
    PYTHONUNBUFFERED=1 \
    RELAY_HOST=0.0.0.0 \
    RELAY_PORT=8000 \
    LOOP_PROVIDER=openai.default

EXPOSE 8000

ENTRYPOINT ["/entrypoint.sh"]
CMD ["python", "-m", "klanker", "serve"]

# Runbook

Operational procedures for klanker hosts. Paths are generic: `<host>`
is the host root (`AGENTS_HOST_DIR`, default `~/.agents`), `<ws>` is
`<host>/workspaces/<id>`.

## Environment contract

Fresh installs need no LLM env vars. OpenRouter, OpenAI, Gemini, LM Studio,
Ollama, and custom providers are configured in **Settings → Providers**;
manifests live under `<host>/providers/` and provider secrets live in the
host secret vault.

| Install shape | Environment contract |
| :--- | :--- |
| **Fresh local desktop** | Zero env required. When `RELAY_WEB_TOKEN` is unset, serve mints it into the host vault and prints the local `?token=` URL on interactive startup. `RELAY_HOST`/`RELAY_PORT` only override the bind. `RELAY_NO_AUTH=1` / `klanker serve --no-auth` is the explicit unsafe API-only opt-out; no token is minted and the token-gated web UI is not served. |
| **Fresh Docker/VPS** | Prefer an explicit stable `RELAY_WEB_TOKEN` in `.env`; auto-minting still works, but non-TTY container startup output intentionally omits the minted value, so otherwise it must be recovered from the container host vault. `entrypoint.sh` defaults `AGENTS_HOST_DIR=/data/.agents`; image defaults are `RELAY_HOST=0.0.0.0`, `RELAY_PORT=8000` and `KLANKER_ALWAYS_ON=1` (this host takes the schedules of new workspaces). The Dockerfile copies the built UI into the packaged `src/klanker/_web`; serve auto-discovers it, so `AGENTS_RELAY_WEB_DIR` is only for a custom build. Set `RELAY_SECRET` only when Bearer API clients need a secret distinct from the web token. |
| **Optional integrations** | Telegram (`TELEGRAM_*`), Discord (`DISCORD_*`), inbound webhooks (`WEBHOOK_SECRET`), CalDAV (`CALDAV_*`), GitHub access (`GH_TOKEN`), approvals (`AGENTS_APPROVAL_*`), timezone (`TZ` / `AGENTS_TIMEZONE`), and `KLANKER_KEYS_WRITE` are feature opt-ins. Workspace containers need `DOCKER_HOST` plus `AGENTS_WS_DEFAULT_SHARED_ISOLATION=container`. |
| **Legacy/deprecated** | `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`, and `LOOP_PROVIDER` override the runner process for legacy OpenAI-compatible CLI use; fresh desktop/web users leave them unset. `GATEWAY_HOST`, `GATEWAY_PORT`, and `GATEWAY_SECRET` are deprecated aliases of `RELAY_HOST`, `RELAY_PORT`, and `RELAY_SECRET`/`RELAY_WEB_TOKEN`. `KLANKER_TELEGRAM_OPEN` is deprecated in favor of `AGENTS_RELAY_ALLOW_ANYONE=1`; `AGENTS_MCP_CONFIG` and `RELAY_STATIC_DIR` are deprecated aliases of `AGENTS_MCP_CONFIG_FILE` and `AGENTS_RELAY_WEB_DIR`. |
| **Deep links** | `klanker://<surface>?<params>` routes the desktop's main window onto the React workbench launch-param contract: `workshop`/`inbox` map to `?view=<surface>`, `chat` is the default view, and `?ws`, `?session`, `?persona` pass through (e.g. `klanker://chat?session=<id>`). Unknown surfaces are dropped, never navigated. |

The complete commented contract is `.env.example`; deployment-specific keys
and the hardened Docker socket sidecar are documented inline in
`compose.example.yaml`.

## Migrate `~/.agents` → Host/Workspace layout

Legacy installs keep every domain flat under `~/.agents`. The current
contract (see `docs/ARCHITECTURE.md`) is a host root holding infra only
(`keys/`, `secrets/`, `run/`, `cache/`, `logs/`, `clients/`,
`providers/`, `mcp/`, `agents.json`, `users.json`, `host_paths.json`)
plus workspaces at `<host>/workspaces/<id>`.

`python -m agents_workspace migrate` does the move. The planner is
pure; the executor takes a lock, moves entries, and appends one JSON
log per run under `<host>/logs/`.

```bash
# preview the planned moves (no writes)
python -m agents_workspace migrate --dry-run

# apply into workspace "default" (prompts unless --yes)
python -m agents_workspace migrate --yes --workspace default

# reverse a run using its log file
python -m agents_workspace migrate --rollback <host>/logs/<log>.json
```

What lands where:

- Legacy domain dirs (`memory`, `skills`, `rules`, `traces`,
  `schedules`, `personas`, `relay`, `routine-runs`, `modules`,
  `content`, `work`, `browser`) → `<ws>/<domain>`.
- Legacy alias dirs merge: `harness-content` → `<ws>/content`,
  `repl` → `<host>/clients`, `voice_inbox` → `<host>/run`.
- Host files stay host-level: `agents.json`, `host_paths.json`,
  `users.json`, `identity.json`, `mcp.json`, `voice.json`,
  `known-dids.jsonl`, `approval-allowlist.json`, `AGENTS.md`,
  `CLAUDE.md`, plus `keys/`, `secrets/`, `providers/`, `mcp/`,
  `clients/`, `browser-*`/`chromium*` profiles.
- Regenerable host files move under their infra dir
  (`mcp-tools-cache.json` → `<host>/cache/`).

After migrating, select the workspace with `AGENTS_WORKSPACE=<id>` or
`klanker --workspace <id>`; `agents-workspace info` prints the resolved
domain paths.

## Fold file domains into `store.db`

Once a workspace runs on the op-log line (see `docs/ARCHITECTURE.md`),
its personas/config/memory can move off files:

```bash
klanker migrate --to-store --workspace <id>
# keep originals out of the live tree afterwards:
klanker migrate --to-store --workspace <id> --archive
```

- Imports `personas/<id>/persona.json` → `persona:<id>`,
  `memory/**` → `mem:<slug>` datoms (idempotent;
  `origin_actor="import@<host>:store"`). `config.json` is not
  projected (agents-board #272) — the cfg attrs stay registered for
  historical ops, nothing writes them.
- The store copy is scrubbed: secret-named keys, credential-shaped
  values and embedded credentials are redacted; only env-indirection
  names (`"OPENAI_API_KEY"`) may be recorded.
- Source files keep any raw tokens — `--archive` moves them unchanged
  to `<ws>/archive/pre-store/`; rotate or delete credentials found
  there.
- Sources stay in place by default because the runtime still reads
  them; `--archive` only after verifying the projections serve the
  data.

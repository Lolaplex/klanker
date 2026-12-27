# Legacy aliases and the pytest warning budget

This is the sunset contract for compatibility aliases that `klanker` owns or
can surface through its required suite packages. New code uses the replacement.
Tests that intentionally exercise an alias must capture and assert its
`DeprecationWarning`; they must not leak it into the pytest summary.

`pyproject.toml` sets `filterwarnings` to `error`, except for cleanup notices
(`ResourceWarning`, unraisable exceptions): Python raises those in whichever
test runs at that moment, so they are shown but never fail one. That is a zero-warning
budget for the klanker test suite, not a suppression rule: an accidental
warning fails the test that emits it. Intentional deprecation coverage uses
`warnings.catch_warnings`, `pytest.warns`, or `assertWarns` locally.

## Klanker-owned aliases and compatibility inputs

| Legacy alias or input | Replacement | Handled at | Status | Removal target | Owning test |
| --- | --- | --- | --- | --- | --- |
| `--workspace <dir>` | `--workdir <dir>` or `--workspace <id>` | `src/klanker/__main__.py:127` | deprecated CLI alias | `v0.4.0` | `tests/test_workspace.py::test_prompt_subcommand_shows_coding_block`, `tests/test_workspace.py::test_workspace_flag_sets_env_for_spawned_loop`, `tests/test_migrate.py::test_cli_workspace_accepts_directory` |
| `KLANKER_TELEGRAM_OPEN=1` | `AGENTS_RELAY_ALLOW_ANYONE=1` | `src/klanker/gating.py:143`, `src/klanker/gating.py:180` | deprecated env alias | `v0.4.0` | `tests/test_suite_upgrade.py::TestGatingAndDocs::test_open_opt_in` |
| `AGENTS_WORKSPACE_DIR` | `AGENTS_WORKDIR` | `src/klanker/bg.py:130`; canonical deprecation in `agents_workspace/workspace.py:1692` | deprecated env alias | `v0.4.0` | `tests/test_bg.py::TestBg::test_legacy_workspace_dir_emits_deprecation_warning` |
| `AGENTS_MCP_CONFIG` | `AGENTS_MCP_CONFIG_FILE` | `src/klanker/config_sense.py:33` | deprecated env alias | `v0.4.0` | `tests/test_config_sense.py::test_mcp_config_legacy_alias_warns` |
| `~/.klanker/daemon.pid` | `<host>/run/serve.json` | `src/klanker/daemon.py:189` | deprecated read-once input | `v0.4.0` | `tests/test_daemon.py::DaemonTests::test_read_pid_precedence_and_legacy_fallbacks`, `tests/test_daemon.py::DaemonTests::test_stop_daemon_reads_legacy_pid_once` |
| `<host>/run/serve.pid` | `<host>/run/serve.json` | `src/klanker/daemon.py:46`, `agents_workspace/workspace.py:2454` | deprecated read-only input | `v0.4.0` | `tests/test_daemon.py::DaemonTests::test_read_pid_precedence_and_legacy_fallbacks` |
| `~/.klanker/relay-secret` | Host secret vault `RELAY_WEB_TOKEN` / `RELAY_SECRET` | `src/klanker/__main__.py:63` | read-only migration input; no runtime warning | `v0.4.0` | `tests/test_klanker.py::TestKlanker::test_web_token_uses_host_vault_and_never_writes_klanker_dir` |

`daemon_pid_path()` is a supported Python API alias for `serve_state_path()`,
not a deprecated one-release alias. It emits no warning and has no removal
target in this contract.

## Inherited one-release aliases

These aliases are owned by suite dependencies. Klanker must not introduce new
uses of them. They remain visible here because klanker spawns or embeds those
packages and their warnings would otherwise look like klanker regressions.

| Legacy alias | Replacement | Handled at | Status | Removal target | Owning test |
| --- | --- | --- | --- | --- | --- |
| `AGENTS_WORKSPACE_DIR` | `AGENTS_WORKDIR` | `agents_workspace/workspace.py:1692` | deprecated env alias | next `agents-workspace` release | upstream `agents-workspace/tests/test_workspace.py`; klanker `tests/test_bg.py` |
| `AGENTS_IDENTITY_PATH` | `AGENTS_USERS_FILE` | `agents_workspace/workspace.py:1009`, `agents_traces/identity.py:97`, `agents_keys/users.py:36` | deprecated env alias | next owning-package release | upstream `agents-workspace/tests/test_workspace.py`, `agents-traces/tests/test_identity.py`, `agents-keys/tests/test_keys.py` |
| `AGENTS_WORKSPACE_ROOT` | `AGENTS_HOST_DIR` plus `AGENTS_WORKSPACE=<id>` | `agents_workspace/workspace.py:1621` | deprecated env alias | next `agents-workspace` release | upstream `agents-workspace/tests/test_cli.py`, `agents-workspace/tests/test_workspace.py` |
| `AGENTS_WORKSPACES_DIR` | `<host>/workspaces` | `agents_workspace/workspace.py:1133` | deprecated env alias | next `agents-workspace` release | upstream `agents-workspace/tests/test_workspace.py` |
| `AGENTS_MEMORY_PATH` | `AGENTS_MEMORY_DIR` | `agents_workspace/workspace.py:1811` | deprecated env alias | next `agents-workspace` release | upstream `agents-workspace/tests/test_workspace.py` |
| `AGENTS_RELAY_STATE` | `AGENTS_RELAY_DIR` | `agents_workspace/workspace.py:1811`, `agents_relay/config.py:172` | deprecated env alias | next owning-package release | upstream `agents-workspace/tests/test_workspace.py`, `agents-relay/tests/test_config.py` |
| `AGENTS_WORKSPACE_ALLOW` | `AGENTS_WORKDIR_ALLOW` | `agents_workspace/workspace.py:2327` | deprecated env alias | next `agents-workspace` release | upstream `agents-workspace/tests/test_workspace.py` |
| `AGENTS_WORKSPACE_LOCK` | `AGENTS_WORKDIR_LOCK` | `runner/executor.py:232` | deprecated env alias | next `agents-harness` release | upstream `agents-harness/tests/test_executor.py` |
| `AGENTS_MCP_CONFIG` | `AGENTS_MCP_CONFIG_FILE` | `runner/mcp_client.py:109`, `src/klanker/config_sense.py:33` | deprecated env alias | `v0.4.0` in klanker; next `agents-harness` release upstream | `tests/test_config_sense.py::test_mcp_config_legacy_alias_warns`; upstream `agents-harness/tests/test_mcp_client.py` |
| `AGENTS_MCP_CACHE` | `AGENTS_MCP_CACHE_FILE` | `runner/mcp_client.py:134` | deprecated env alias | next `agents-harness` release | upstream `agents-harness/tests/test_mcp_client.py` |
| `AGENTS_SYNC_CONFIG` | `AGENTS_SYNC_CONFIG_FILE` | `agents_sync/config.py:84` | deprecated env alias | next `agents-sync` release | upstream `agents-sync/tests/test_cli.py` |
| `AGENTS_KNOWN_DIDS` | `AGENTS_KNOWN_DIDS_FILE` | `agents_keys/pins.py:31` | deprecated env alias | next `agents-keys` release | upstream `agents-keys/tests/test_keys.py` |
| `AGENTS_BROWSER_SESSION` | `AGENTS_BROWSER_PROFILE` | `agents_browser/cdp.py:288` | deprecated env alias | next `agents-browser` release | upstream `agents-browser/tests/test_unit.py` |
| `GATEWAY_SECRET` | `RELAY_SECRET` | `agents_relay/config.py:89`, `agents_workspace/secrets.py:389` | deprecated env alias | next owning-package release | upstream `agents-relay/tests/test_config.py` |
| `GATEWAY_HOST` | `RELAY_HOST` | `agents_relay/config.py:164` | deprecated env alias | next `agents-relay` release | upstream `agents-relay/tests/test_config.py` |
| `GATEWAY_PORT` | `RELAY_PORT` | `agents_relay/config.py:165` | deprecated env alias | next `agents-relay` release | upstream `agents-relay/tests/test_config.py` |
| `RELAY_STATIC_DIR` | `AGENTS_RELAY_WEB_DIR` | `agents_relay/config.py:180` | deprecated env alias | next `agents-relay` release | upstream `agents-relay/tests/test_config.py` |
| `GatewayConfig` | `RelayConfig` | `agents_relay/config.py:210` | deprecated Python API alias | next `agents-relay` release | `tests/test_legacy_aliases.py::test_gateway_config_alias_warns`; upstream `agents-relay/tests/test_config.py` |
| `agents-workspace init` | `agents-workspace create [<label>]` | `agents_workspace/cli.py:141` | deprecated CLI alias | next `agents-workspace` release | upstream `agents-workspace/tests/test_cli.py` |
| `Workspace.open(dir)` | `Host.workspace(id)` | `agents_workspace/workspace.py:1734` | deprecated Python API | next `agents-workspace` release | upstream `agents-workspace/tests/test_workspace.py` |
| `Workspace.create(label)` | `Host.create(id, label)` | `agents_workspace/workspace.py:1740` | deprecated Python API | next `agents-workspace` release | upstream `agents-workspace/tests/test_workspace.py` |
| workspace resolution by path | workspace resolution by id | `agents_workspace/workspace.py:1782` | deprecated Python API behavior | next `agents-workspace` release | upstream `agents-workspace/tests/test_workspace.py` |
| `Workspace.root` | `Workspace.dir` | `agents_workspace/workspace.py:1790` | deprecated Python property | next `agents-workspace` release | upstream `agents-workspace/tests/test_workspace.py`, `agents-harness/tests/test_cordis_tools.py` |
| `Workspace.explicit_root` | Host/Workspace split | `agents_workspace/workspace.py:1795` | deprecated Python property | next `agents-workspace` release | upstream `agents-workspace/tests/test_workspace.py` |
| `work_root()` | `workdir()` | `agents_terminal/policy.py:126` | deprecated Python API | next `agents-terminal` release | upstream `agents-terminal/tests/test_readonly.py` |
| `workspace_dir()` | `workdir_root()` | `agents_terminal/policy.py:131` | deprecated Python API | next `agents-terminal` release | upstream `agents-terminal/tests/test_terminal.py` |

## Deprecated data locations outside the alias contract

These are migration inputs rather than aliases. They are read-only or ignored
with a `DeprecationWarning` and must stay out of new fixtures unless the test
asserts that exact migration behavior.

| Legacy input | Replacement | Handled at | Owning test |
| --- | --- | --- | --- |
| pre-split host layout | `agents-workspace migrate` then `AGENTS_WORKSPACE=<id>` | `agents_workspace/workspace.py:1628` | upstream `agents-workspace/tests/test_workspace.py` |
| `<host>/run/serve.pid` | `<host>/run/serve.json` | `agents_workspace/workspace.py:2454` | klanker `tests/test_daemon.py` |
| legacy relay state directory | workspace `relay/` domain | `agents_relay/state.py:37` | upstream `agents-relay/tests` |
| legacy VAPID keypair/subscriptions | host/workspace secret and relay state layout | `agents_relay/push.py:122`, `agents_relay/push.py:198` | upstream `agents-relay/tests` |
| legacy remotes file | current relay remotes path | `agents_relay/remotes.py:160` | upstream `agents-relay/tests` |
| legacy Telegram chat prefs | current relay chat prefs path | `agents_relay/telegram_adapter.py:73` | upstream `agents-relay/tests` |
| legacy client dir `~/.client` | `<host>/clients` | `agents_relay/paths.py:62` | upstream `agents-relay/tests` |
| legacy global memory rules file | `<ws>/rules/HARD.md` | `agents_memory/rules.py:128` | upstream `agents-memory/tests` |
| workspace `.env` calendar credentials | Host Secret Vault / `calendar.json` | `agents_calendar/config.py:296` | upstream `agents-calendar/tests` |
| legacy browser profile `Default` | `<host>/browser/sessions/<profile>` | `agents_browser/cdp.py:318` | upstream `agents-browser/tests/test_unit.py` |

## Budget rule

The merged baseline before this contract was `733 passed, 7 skipped, 126
warnings`. The enforced budget is now zero unscoped warnings. If a new alias is
introduced, the same change must add it here, name its replacement and removal
target, and add warning-scoped coverage before any code may use it in tests.

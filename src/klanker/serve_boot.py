"""Lazy, warming-aware ``klanker serve`` boot.

Kept out of ``klanker.__main__`` so importing the CLI parser stays cheap. The
HTTP socket binds first; workspace sync, routine scheduling and persona face
installation then finish on a daemon init thread while ``/health`` reports
``warming``.
"""

from __future__ import annotations

import importlib.util
import logging
import os
import signal
import sys
import threading
import time
from dataclasses import replace
from pathlib import Path

log = logging.getLogger("klanker")


USER_SPLIT_LOCK_WAIT_SEC = 60.0


def control_plane_unpin_keys() -> tuple[str, ...]:
    """Workspace-pinning env keys the long-lived serve process must not keep.

    ``klanker serve`` is ambient control plane for the whole host, not a turn
    inside one workspace. Leaving the boot entry workspace pinned in
    ``os.environ`` (a) made the relay DELETE guard 409 that workspace forever —
    even after the user moved Home elsewhere — and (b) leaked the entry
    workspace's domain dirs into every workspace-less fallback resolution.
    Turns, bg jobs and routines construct their per-workspace env through
    ``hardened_workspace_env``; ambient resolution must follow the mutable
    home/default workspace instead. Host-level keys (``AGENTS_HOST_DIR``,
    ``AGENTS_USERS_FILE``, key/did infrastructure) stay.
    """
    static = (
        "AGENTS_WORKSPACE",
        "AGENTS_WORKSPACE_ID",
        "AGENTS_WORKSPACE_ROOT",
        "AGENTS_WORKDIR",
        "AGENTS_WORKSPACE_DIR",
        "AGENTS_WORKDIR_LOCK",
        "AGENTS_WORKDIR_ALLOW",
        "AGENTS_WORKSPACE_ALLOW",
        "AGENTS_USER",
        "AGENTS_USER_DIR",
        "AGENTS_PERSONA",
        "AGENTS_BROWSER_HOME",
        "AGENTS_BROWSER_PROFILE",
        "AGENTS_BROWSER_PROFILE_NAME",
        "AGENTS_BROWSER_SESSION",
        "AGENTS_MCP_CONFIG_FILE",
        "AGENTS_MCP_CONFIG",
        "AGENTS_MCP_CACHE_FILE",
        "AGENTS_MCP_CACHE",
        "AGENTS_SYNC_CONFIG_FILE",
        "AGENTS_SYNC_CONFIG",
        "AGENTS_STORE_DB",
        "AGENTS_HOME",
    )
    try:
        from agents_workspace.workspace import DOMAIN_ENV, DOMAIN_ENV_ALIASES

        domains = tuple(DOMAIN_ENV.values()) + tuple(DOMAIN_ENV_ALIASES.values())
    except Exception:  # noqa: BLE001 - import shape is stable; fail back to the static core
        domains = ()
    out: list[str] = []
    for key in static + domains:
        if key not in out:
            out.append(key)
    return tuple(out)


def unpin_control_plane_workspace_env(env: dict | None = None) -> list[str]:
    """Pop every workspace-pinning key from ``env`` (default ``os.environ``).

    Returns the keys actually removed so boot can log the unpinning.
    """
    target = os.environ if env is None else env
    removed: list[str] = []
    for key in control_plane_unpin_keys():
        if key in target:
            target.pop(key, None)
            removed.append(key)
    return removed


def user_split_lock_wait_sec() -> float:
    """Bounded boot wait for a migration already in progress.

    ``KLANKER_USER_SPLIT_LOCK_WAIT_SEC`` is the operator/test override;
    invalid values fail back to the safe default rather than disabling the
    gate accidentally.
    """
    raw = os.environ.get("KLANKER_USER_SPLIT_LOCK_WAIT_SEC", "").strip()
    if not raw:
        return USER_SPLIT_LOCK_WAIT_SEC
    try:
        return max(0.0, float(raw))
    except ValueError:
        return USER_SPLIT_LOCK_WAIT_SEC


def emit_user_split_event(payload: dict, *, workspace: str = "") -> None:
    """Best-effort SSE notification for migration gating (never fatal)."""
    try:
        from agents_relay import events as _events

        _events.emit_event("migration.user_split", payload,
                           workspace=workspace or "")
    except Exception:  # noqa: BLE001 - no bus in embedded/test relay
        pass


def classify_user_split_result(result: dict) -> tuple[bool, set[str]]:
    """(total_failure, per-workspace exclusions) for one migration run.

    ``partial`` and ``failed`` workspaces are quarantined. ``skipped-shared``
    is not a failure: shared ws are intentionally outside the owner-user
    migration. A lock that remains held after the bounded wait, an unknown
    target error, or a malformed total result is fail-closed total failure.
    """
    if not isinstance(result, dict):
        return True, set()
    if result.get("_locked") or result.get("_error"):
        return True, set()
    valid_statuses = {
        "migrated", "skipped-clean", "skipped-shared",
        "partial", "failed",
    }
    excluded = set()
    for ws_id, row in result.items():
        if str(ws_id).startswith("_"):
            continue
        if not isinstance(row, dict):
            return True, set()
        status = str(row.get("status") or "")
        if status not in valid_statuses:
            # A row we cannot interpret is not a partial success signal;
            # it means the migration contract itself is uncertain. Fail the
            # boot's sync plane closed rather than inventing a clean meaning.
            return True, set()
        if status in ("partial", "failed"):
            excluded.add(str(ws_id))
    return False, excluded


def module_available(module: str) -> bool:
    """True when ``module`` is importable without importing its heavy parents."""
    if module in sys.modules:
        return True
    try:
        return importlib.util.find_spec(module) is not None
    except (ImportError, AttributeError, ValueError):
        return False


def local_api(port: int) -> dict[str, str]:
    """Where and how this process calls its own API.

    The bearer is the relay secret. It equals the web token only where nobody
    has set both.
    """
    from agents_relay.config import RelayConfig

    return {"base_url": f"http://127.0.0.1:{port}", "token": RelayConfig.from_env().relay_secret}


def _serve_relay_process(
    *,
    no_telegram: bool,
    ready_event: threading.Event,
    on_bound,
    init_error_box: list[str],
    defer_hub_channels: bool = False,
) -> int:
    """Run agents-relay with the early-health hooks when available.

    Older relays and unit-test doubles only expose ``agents_relay.__main__.main``;
    those keep the historical blocking boot path instead of failing closed.
    """
    try:
        from agents_relay.config import RelayConfig
        from agents_relay.__main__ import (
            serve_http,
            shutdown_jobs,
            start_discord_thread,
            start_telegram_thread,
        )
    except Exception:
        if on_bound is not None:
            on_bound()
        from agents_relay.__main__ import main as relay_main

        sub_argv = ["serve"]
        if no_telegram:
            sub_argv.append("--no-telegram")
        return relay_main(sub_argv)

    config = RelayConfig.from_env()
    server = serve_http(
        config,
        ready_event=ready_event,
        on_bound=on_bound,
        init_error_box=init_error_box,
    )
    bound_url = str(getattr(server, "relay_url", "") or "").strip()
    if bound_url:
        if not config.relay_url:
            config = replace(config, relay_url=bound_url)
        os.environ.setdefault("AGENTS_RELAY_URL", bound_url)

    tg_thread = None
    tg_stop = None
    discord_thread = None
    discord_stop = None
    if not no_telegram and config.telegram_bot_token:
        tg_thread, tg_stop = start_telegram_thread(config)
    if config.discord_bot_token:
        discord_thread, discord_stop = start_discord_thread(config)

    hub_clients: list = []
    if not defer_hub_channels:
        try:
            from agents_relay.channel_client import run_hub_channels

            hub_clients = run_hub_channels(config)
        except Exception as exc:  # noqa: BLE001
            log.warning("hub channel boot failed: %s", exc)

    stopping = threading.Event()

    def _shutdown(*_sig) -> None:
        if stopping.is_set():
            return
        stopping.set()
        log.info("shutting down")
        from .interrupted_turns import note_shutdown

        note_shutdown()
        if tg_stop is not None:
            tg_stop.set()
        if discord_stop is not None:
            discord_stop.set()
        shutdown_jobs()
        threading.Thread(target=server.shutdown, name="relay-shutdown", daemon=True).start()

    try:
        signal.signal(signal.SIGINT, _shutdown)
        if hasattr(signal, "SIGTERM"):
            signal.signal(signal.SIGTERM, _shutdown)
    except ValueError:
        # Embedded callers/tests may invoke serve off the main thread. The
        # production CLI is main-threaded and gets the normal signal handlers.
        pass

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        _shutdown()
    finally:
        server.server_close()
        for client in hub_clients:
            client.stop()
        if tg_thread is not None:
            tg_thread.join(timeout=2)
        if discord_thread is not None:
            discord_thread.join(timeout=2)
    return 0


def serve_command(*, no_telegram: bool = False, no_auth: bool = False) -> int:
    """Serve the relay with fast liveness and background warming."""
    if not module_available("agents_relay"):
        print("Error: agents-relay is not installed. Install via pip install agents-relay", file=sys.stderr)
        return 1

    from agents_workspace import Host, Workspace

    from .gating import apply_approval_env, telegram_refusal, telegram_would_poll
    from .loop_governor_compat import install_relay_loop_governor_compat
    from .overlay import (ensure_workspace_overlay, heal_stale_stub_modules,
                         install_overlay)
    from .turn_modes import install_relay_turn_mode_compat
    from .ws_lifecycle import install_workspace_lifecycle_hooks

    refusal = telegram_refusal(no_telegram=no_telegram)
    if refusal:
        print(f"Error: {refusal}", file=sys.stderr)
        return 1

    host = Host.from_env()
    if host.has_legacy_layout():
        # Only moves files, and logs every move, so it can be undone.
        from agents_workspace.migrate import run_cli as move_to_workspaces

        print("moving the old data folder into the layout with workspaces", flush=True)
        try:
            failed = move_to_workspaces(host, yes=True) != 0 or host.has_legacy_layout()
        except OSError as exc:
            print(f"Error: {exc}", file=sys.stderr)
            failed = True
        if failed:
            print(
                "Error: the old data folder could not be moved, nothing was changed. "
                "Close other programs that use it and start again.",
                file=sys.stderr,
            )
            return 1

    install_relay_turn_mode_compat()
    install_relay_loop_governor_compat()
    install_workspace_lifecycle_hooks()

    entry_ws = host.resolve_entry_workspace()
    entry_ws.ensure()
    # Backfill USER.md ## Who from stored questionnaire answers — installs
    # that onboarded before the fold existed still render "USER" otherwise.
    try:
        from .onboarding import backfill_profile_identity

        backfill_profile_identity(host)
    except Exception as exc:  # never crash serve from a profile backfill
        log.debug("profile identity backfill failed: %s", exc)
    # Bundled JSON copies are cheap; generated overlays refresh in the
    # background so per-module --help-json probes never hold the HTTP bind.
    install_overlay(entry_ws.modules, generate=False)

    def _refresh_overlays_bg() -> None:
        try:
            heal_stale_stub_modules(host)
            for ws in Workspace.list_all():
                ensure_workspace_overlay(ws)
        except Exception as exc:  # never crash serve from overlay refresh
            log.debug("background overlay refresh failed: %s", exc)

    overlay_thread = threading.Thread(
        target=_refresh_overlays_bg, name="klanker-overlays", daemon=True
    )
    overlay_thread.start()
    from .userplane import hardened_workspace_env

    # ws.env() is a replacement environment, not an overlay: resolver-owned
    # variables it deliberately omits (notably AGENTS_USER/AGENTS_USER_DIR in
    # a shared room) must be removed from the long-lived serve process too.
    # A bare update() would preserve exactly those inherited foreign values.
    # The long-lived serve process is ambient control plane, not a human
    # turn: no actor means no user-plane identity in its environment.
    serve_env = hardened_workspace_env(entry_ws, actor=None)
    for key in list(os.environ):
        if key not in serve_env:
            os.environ.pop(key, None)
    os.environ.update(serve_env)
    # The boot entry workspace must not stay pinned in the long-lived
    # control-plane environment: the relay DELETE guard keys off
    # AGENTS_WORKSPACE and would 409 that workspace forever, even after the
    # user moved Home elsewhere. The boot entry ws is still resolved above
    # for bootstrap (overlay install, migration gating); every runtime
    # workspace resolution now follows the mutable home/default workspace,
    # and turns/bg/routines carry their own hardened per-workspace env.
    unpinned = unpin_control_plane_workspace_env()
    if unpinned:
        log.debug("serve control plane unpinned workspace env: %s", ",".join(unpinned))

    telegram_on = telegram_would_poll(no_telegram=no_telegram)
    apply_approval_env(telegram=telegram_on)

    from .__main__ import note_custom_loop_cmd

    note_custom_loop_cmd()
    has_harness = module_available("runner.loop")
    if "LOOP_CMD" not in os.environ and has_harness:
        os.environ["LOOP_CMD"] = f"{sys.executable} -m klanker.turn"
    # Parent-level fallback for custom LOOP_CMD wrappers too; klanker.turn
    # keeps the same setdefault for the canonical runner path.
    os.environ.setdefault(
        "AGENTS_SPECIALIST_DISPATCH_CMD",
        f'"{sys.executable}" -m klanker.delegate_tool')

    # Turns run by a foreign ACP agent get the same roles and tools.
    os.environ.setdefault("AGENTS_ACP_PREPARE", "klanker.turn")

    if "AGENTS_RELAY_WEB_DIR" not in os.environ and "RELAY_STATIC_DIR" not in os.environ:
        from .web_assets import default_web_dir

        web_dir = default_web_dir()
        if web_dir is not None:
            os.environ["AGENTS_RELAY_WEB_DIR"] = str(web_dir)

    # The mgmt handler subclass must exist before agents-relay constructs its
    # request-handler class. This import is stdlib-only; the expensive live
    # runtime wiring stays in the background init below.
    try:
        from . import mgmt as _mgmt

        if not _mgmt.install():
            log.warning("management routes unavailable: agents-relay not importable")
    except Exception as exc:  # noqa: BLE001
        log.warning("management routes unavailable: %s", exc)

    from .__main__ import _maybe_generate_web_token

    url = _maybe_generate_web_token(no_auth)
    if url:
        if sys.stdout.isatty():
            print(f"klanker serve -> {url}", flush=True)
        else:
            safe_url = url.split("?", 1)[0]
            print(f"klanker serve -> {safe_url} (token stored in host vault)", flush=True)
    elif not os.environ.get("RELAY_WEB_TOKEN"):
        print("klanker serve: warning — web auth disabled (--no-auth)", flush=True)

    from . import daemon as _daemon

    state_path = _daemon.serve_state_path()
    bind_host = os.environ.get("RELAY_HOST", "127.0.0.1").strip() or "127.0.0.1"
    try:
        bind_port = int(os.environ.get("RELAY_PORT", "8787").strip() or "8787")
    except ValueError:
        bind_port = _daemon.DEFAULT_RELAY_PORT
    _daemon.write_serve_state(
        state_path,
        os.getpid(),
        bind_port,
        f"http://{bind_host}:{bind_port}",
        host_id=str(host.host_id()),
    )
    # The ownership marker is only for this serve's initial state write. Do
    # not leak it into turns or helper subprocesses spawned by the relay.
    os.environ.pop("KLANKER_DESKTOP_OWNED", None)

    ready_event = threading.Event()
    init_error: list[BaseException] = []
    relay_init_error: list[str] = []
    init_done = threading.Event()
    cleanup_state: dict[str, object] = {"sync_rt": None, "user_rt": None, "ticker_stop": None, "hub_clients": [], "a2a_dispatcher": None, "delegation_watcher": None, "job_results": None, "mission_watcher": None, "mission_sweeper": None}

    def _cleanup_init() -> None:
        try:
            from .federation import uninstall_federation_hooks

            uninstall_federation_hooks()
        except Exception:  # noqa: BLE001 - cleanup must never re-raise
            pass
        try:
            from .teleport import uninstall_teleport_hooks

            uninstall_teleport_hooks()
        except Exception:  # noqa: BLE001 - cleanup must never re-raise
            pass
        try:
            from agents_relay import artifacts as _artifacts
            from agents_relay import channel_client as _cc
            from agents_relay import http_adapter as _ha

            from .blobfetch import artifact_fetch_hook, http_blob_fetch, rpc_blob_fetch

            if getattr(_cc, "_blob_fetch_provider", None) is rpc_blob_fetch:
                _cc.set_blob_fetch_provider(None)
            if getattr(_ha, "blob_fetch_fn", None) is http_blob_fetch:
                _ha.blob_fetch_fn = None
            if getattr(_artifacts, "artifact_fetch_fn", None) is artifact_fetch_hook:
                _artifacts.set_artifact_fetch_hook(None)
        except Exception:  # noqa: BLE001 - cleanup must never re-raise
            pass
        try:
            from agents_relay import notifications as _notifs
            from .notifsync import project_current_host_notif_prefs, write_notif_datoms

            if _notifs.on_notification_change_fn is write_notif_datoms:
                _notifs.on_notification_change_fn = None
            set_prefs_hook = getattr(_notifs, "set_prefs_saved_hook", None)
            if (
                callable(set_prefs_hook)
                and getattr(_notifs, "on_prefs_saved_fn", None) is project_current_host_notif_prefs
            ):
                set_prefs_hook(None)
        except Exception:  # noqa: BLE001 - cleanup must never re-raise
            pass
        for client in cleanup_state.get("hub_clients") or []:
            try:
                client.stop()
            except Exception:
                log.exception("hub channel client shutdown failed")
        cleanup_state["hub_clients"] = []
        sync_rt = cleanup_state.get("sync_rt")
        if sync_rt is not None:
            try:
                sync_rt.stop()  # type: ignore[attr-defined]
            except Exception:
                log.exception("workspace sync shutdown failed")
            try:
                from . import wssync as _ws_mod

                if _ws_mod._runtime() is sync_rt:
                    _ws_mod._set_runtime(None)
            except Exception:  # noqa: BLE001
                pass
            cleanup_state["sync_rt"] = None
        user_rt = cleanup_state.get("user_rt")
        if user_rt is not None:
            try:
                user_rt.stop()  # type: ignore[attr-defined]
            except Exception:
                log.exception("user sync shutdown failed")
            try:
                from . import usersync as _us_mod

                if _us_mod._runtime() is user_rt:
                    _us_mod._set_runtime(None)
            except Exception:  # noqa: BLE001
                pass
            cleanup_state["user_rt"] = None
        ticker_stop = cleanup_state.get("ticker_stop")
        if ticker_stop is not None:
            try:
                ticker_stop.set()  # type: ignore[attr-defined]
            except Exception:
                log.exception("schedule ticker shutdown failed")
            cleanup_state["ticker_stop"] = None
        a2a_dispatcher = cleanup_state.get("a2a_dispatcher")
        if a2a_dispatcher is not None:
            try:
                a2a_dispatcher.stop()  # type: ignore[attr-defined]
            except Exception:
                log.exception("a2a dispatcher shutdown failed")
            cleanup_state["a2a_dispatcher"] = None
        delegation_watcher = cleanup_state.get("delegation_watcher")
        if delegation_watcher is not None:
            try:
                delegation_watcher.stop()  # type: ignore[attr-defined]
            except Exception:
                log.exception("delegation watcher shutdown failed")
            cleanup_state["delegation_watcher"] = None
        job_results = cleanup_state.get("job_results")
        if job_results is not None:
            job_results.stop()  # type: ignore[attr-defined]
            cleanup_state["job_results"] = None
        mission_watcher = cleanup_state.get("mission_watcher")
        if mission_watcher is not None:
            try:
                mission_watcher.stop()  # type: ignore[attr-defined]
            except Exception:
                log.exception("mission watcher shutdown failed")
            cleanup_state["mission_watcher"] = None
        mission_sweeper = cleanup_state.get("mission_sweeper")
        if mission_sweeper is not None:
            try:
                mission_sweeper.stop()  # type: ignore[attr-defined]
            except Exception:
                log.exception("mission sweeper shutdown failed")
            cleanup_state["mission_sweeper"] = None

    def _background_init() -> None:
        try:
            try:
                from .migrate import migrate_legacy_provider_refs

                provider_migration = migrate_legacy_provider_refs(host)
                if provider_migration["total"] > 0:
                    log.info(
                        "migrated legacy provider references: %s",
                        provider_migration,
                    )
            except Exception as exc:  # never block serve on a best-effort migration
                log.warning("legacy provider reference migration failed: %s", exc)

            # Automatic user-plane migration MUST finish before the sync
            # runtimes start: project_memory ticking during the file move
            # could re-datom moved memory files, and scrub tombstones must
            # already sit in the op-log before any peer drain runs.
            migration_total_failure = False
            migration_excluded: set[str] = set()
            try:
                from .usermigrate import (
                    run_auto_user_split, wait_for_user_split_lock,
                )

                wait_sec = user_split_lock_wait_sec()
                try:
                    from .ownership import uid_v2_complete

                    split_already_complete = uid_v2_complete(host)
                except Exception:  # noqa: BLE001 - unknown marker is not proof
                    split_already_complete = False
                if split_already_complete:
                    # The durable uid-v2 completion marker means the expensive
                    # lock wait is redundant on every ordinary restart. The
                    # migration scan itself remains idempotent and still runs.
                    umig = run_auto_user_split(host)
                elif not wait_for_user_split_lock(host, timeout_sec=wait_sec):
                    migration_total_failure = True
                    log.error("user-split migration lock still held after "
                              "%.1fs — workspace/user sync disabled for "
                              "this boot", wait_sec)
                    emit_user_split_event({
                        "action": "lock_timeout", "wait_sec": wait_sec,
                        "sync": "disabled"})
                    umig = {"_locked": "timeout"}
                else:
                    t0 = time.monotonic()
                    umig = run_auto_user_split(host)
                    delay_ms = (time.monotonic() - t0) * 1000
                    if umig.get("_locked"):
                        migration_total_failure = True
                        log.error("user-split: lock remained held after the "
                                  "bounded wait (%s) — workspace/user sync "
                                  "disabled for this boot", umig["_locked"])
                        emit_user_split_event({
                            "action": "lock_timeout",
                            "holder": str(umig["_locked"]),
                            "sync": "disabled"})
                    else:
                        for ws_id, st in umig.items():
                            log.info(
                                "user-split: %s %s (files=%d scrubbed=%d)",
                                ws_id, st.get("status"), st.get("files_moved", 0),
                                st.get("entities_scrubbed", 0),
                            )
                        log.info("user-split migration took %.1f ms", delay_ms)
                total_failure, migration_excluded = classify_user_split_result(umig)
                migration_total_failure = migration_total_failure or total_failure
                if migration_total_failure:
                    log.error("user-split migration incomplete — no workspace "
                              "sync will start for this boot")
                    emit_user_split_event({
                        "action": "total_failure", "sync": "disabled"})
                for ws_id in sorted(migration_excluded):
                    st = umig.get(ws_id) if isinstance(umig, dict) else {}
                    if not isinstance(st, dict):
                        st = {}
                    log.error("user-split: %s %s — workspace excluded from "
                              "sync for this boot",
                              ws_id, st.get("status") or "malformed-result")
                    emit_user_split_event({
                        "action": "workspace_excluded",
                        "status": str(st.get("status") or "malformed-result"),
                        "error": str(st.get("error") or st.get("scrub_error") or ""),
                        "workspace": ws_id}, workspace=ws_id)
            except Exception as exc:  # sync must fail closed, serve must stay up
                migration_total_failure = True
                migration_excluded = set()
                log.warning("user-split migration failed: %s", exc)
                emit_user_split_event({
                    "action": "exception", "error": str(exc),
                    "sync": "disabled"})

            # MAIN-1 boot/migration integration: exactly one user-plane main
            # client exists (seeded once from the default persona) and every
            # preserved persona manifest carries role=specialist. Idempotent
            # and best-effort — a failure here never blocks serve, because
            # the management surface re-ensures the profile on every read.
            try:
                from agents_workspace import userplane as _up

                # Never mint the owner here: on a fresh hub host the owner
                # plane is adopted through user convergence, and pre-creating
                # it would sever exactly that adoption. No owner yet simply
                # means nothing to migrate — the next boot converges first.
                existing_owner = str(host.owner_user_id(create=False) or "") \
                    if callable(getattr(host, "owner_user_id", None)) else ""
                if existing_owner:
                    mc_migration = _up.migrate_main_client_plane(host)
                    try:
                        from .ownership import project_main_client_record

                        user = host.user(existing_owner)
                        project_main_client_record(
                            host, user.dir, existing_owner, node="boot")
                    except Exception:  # noqa: BLE001 - management surface retries the additive projection
                        pass
                    if mc_migration.get("created") or mc_migration.get("specialists"):
                        log.info(
                            "main-client migration: created=%s specialists=%s",
                            mc_migration.get("created"),
                            {k: len(v) for k, v in (mc_migration.get("specialists") or {}).items()},
                    )
                else:
                    log.info("main-client migration skipped: no owner user yet")
            except Exception as exc:  # never block serve on a best-effort migration
                log.warning("main-client migration failed: %s", exc)

            if has_harness:
                from .routine import start_ticker

                cleanup_state["ticker_stop"] = start_ticker()

            try:
                from agents_relay import artifacts as _artifacts
            except ImportError:  # pre-#278 relay: blob route stays loudly unavailable
                _artifacts = None
            from agents_relay import channel as _ch, channel_client as _cc
            from agents_relay import http_adapter as _ha

            from .blobfetch import (
                artifact_fetch_hook,
                http_blob_fetch,
                rpc_blob_fetch,
            )
            from .wssync import (
                SyncRuntime,
                _execution_lease_sec,
                _set_runtime,
                approval_apply,
                approval_mirror_decided,
                approval_mirror_pending,
                sync_workspaces,
                ws_grant_apply,
                ws_invite_auth,
            )
            from .usersync import (
                UserSyncRuntime,
                _set_runtime as _set_user_runtime,
                reconcile_owner_user_sync,
                sync_users,
            )
            from .ownership import install_device_revoke_compat, install_owner_freshness_compat

            install_owner_freshness_compat()
            install_device_revoke_compat()

            # Content blob lane (klanker#278): relay owns the authenticated
            # HTTP/channel transport; klanker owns membership policy, blob
            # lookup, fan-out, digest verification, and cache placement.
            if hasattr(_cc, "set_blob_fetch_provider"):
                _cc.set_blob_fetch_provider(rpc_blob_fetch)
            _ha.blob_fetch_fn = http_blob_fetch
            if _artifacts is not None and hasattr(_artifacts, "set_artifact_fetch_hook"):
                _artifacts.set_artifact_fetch_hook(artifact_fetch_hook)

            sync_rt = SyncRuntime()
            if migration_excluded:
                sync_rt.exclude_workspaces(migration_excluded)
            try:
                from .ownership import reconcile_user_wide_state

                ownership_stats = reconcile_user_wide_state(host)
                if ownership_stats.get("created") or ownership_stats.get("projected"):
                    log.info(
                        "ownership reconcile: cataloged=%s created=%s projected=%s",
                        len(ownership_stats.get("cataloged") or ()),
                        len(ownership_stats.get("created") or ()),
                        len(ownership_stats.get("projected") or ()))
            except Exception as exc:  # noqa: BLE001 - ownership projection retries in SyncRuntime
                log.warning("ownership reconcile failed: %s", exc)
            ws_map = {}
            if not migration_total_failure:
                cleanup_state["sync_rt"] = sync_rt
                _set_runtime(sync_rt)
                ws_map = {
                    ws_id: entry for ws_id, entry in sync_workspaces().items()
                    if ws_id not in migration_excluded
                }
                sync_rt.attach_hub(_ch.hub(), ws_map, str(host.host_id()))
                _cc.on_client(
                    lambda c: sync_rt.attach_client(
                        c, [(ws_id, e["dir"]) for ws_id, e in ws_map.items()]
                    )
                )
                sync_rt.start()
                try:
                    from .a2a_dispatch import (
                        a2a_dispatch_enabled,
                        make_loop_turn_executor,
                        start_a2a_wake_dispatcher,
                    )

                    if a2a_dispatch_enabled():
                        from agents_keys.store import load as load_device_key
                        from agents_relay.devicekeys import DEVICE_KEY_SLUG, ensure_device_key

                        from .wssync import _own_hub_device_ids

                        ensure_device_key()
                        key, device_did, _key_path = load_device_key(DEVICE_KEY_SLUG)
                        secret = key.encode() if hasattr(key, "encode") else bytes(key)
                        cleanup_state["a2a_dispatcher"] = start_a2a_wake_dispatcher(
                            lambda: [(ws.id, ws.dir) for ws in Workspace.list_all()],
                            executor_factory=lambda ws_id, _ws_dir: make_loop_turn_executor(workspace=ws_id),
                            local_device_id=str(host.host_id()),
                            claimer_secret=secret,
                            claimer_did=device_did,
                            local_host_id=str(host.host_id()),
                            local_device_ids=sorted(_own_hub_device_ids()),
                        )
                        log.info("agents answer each other in the background")
                except Exception as exc:  # noqa: BLE001 - serve stays up without it
                    log.error("autonomous A2A dispatcher unavailable; no a2a turns will run: %s", exc)
            else:
                log.error("workspace sync disabled for this boot because "
                          "user-split migration did not complete cleanly")

            # Delegation visibility is independent of workspace sync: local
            # workspaces can delegate too, and a detached supervisor cannot
            # reach this process' in-memory SSE bus. Scan every host workspace
            # store; sync_workspaces() alone would omit local rooms.
            try:
                from .delegation_watch import start_delegation_event_watcher

                watch_map = dict(ws_map)
                for workspace in Workspace.list_all():
                    watch_map.setdefault(str(workspace.id), {"dir": workspace.dir})
                cleanup_state["delegation_watcher"] = start_delegation_event_watcher(watch_map)
            except Exception as exc:  # noqa: BLE001 - SSE visibility never blocks serve
                log.warning("delegation event watcher unavailable: %s", exc)

            # Mission projection visibility has the same cross-process gap:
            # detached supervisors distill into SQLite, but only this serve
            # process owns the in-memory SSE bus. Scan all host workspaces
            # dynamically so post-boot workspaces join without a restart.
            try:
                from .mission_watch import start_mission_event_watcher

                cleanup_state["mission_watcher"] = start_mission_event_watcher(Workspace.list_all)
            except Exception as exc:  # noqa: BLE001 - SSE visibility never blocks serve
                log.warning("mission event watcher unavailable: %s", exc)

            # Mission lifecycle automation is periodic but independent of the
            # harness schedule ticker: auto-archive must also run when routines
            # are disabled. The provider is dynamic so post-boot workspaces join.
            try:
                from .mission_distiller import start_mission_sweeper

                cleanup_state["mission_sweeper"] = start_mission_sweeper(Workspace.list_all)
            except Exception as exc:  # noqa: BLE001 - lifecycle sweeping never blocks serve
                log.warning("mission sweeper unavailable: %s", exc)

            # Backfill owner-fleet user sync for devices paired before the
            # relay-side first-pairing activation existed. This is metadata
            # only; the migration gate below still decides whether user sync
            # may actually run during this boot.
            try:
                reconcile_owner_user_sync(host)
            except Exception as exc:  # noqa: BLE001 - defensive; helper already logs
                log.warning("owner user sync reconcile failed: %s", exc)

            # The owner user plane is a single store shared by every local
            # workspace. There is no truthful per-workspace edge to filter,
            # so any partial/failed workspace migration — and of course a
            # total migration failure — pauses user sync wholesale for this
            # boot rather than replicating a half-split memory plane.
            user_sync_blocked = migration_total_failure or bool(migration_excluded)
            if not user_sync_blocked:
                user_rt = UserSyncRuntime()
                cleanup_state["user_rt"] = user_rt
                _set_user_runtime(user_rt)
                user_map = sync_users()
                user_rt.attach_hub(_ch.hub(), user_map, str(host.host_id()))
                _cc.on_client(
                    lambda c: user_rt.attach_client(
                        c, [(uid, e["dir"]) for uid, e in sync_users().items()]
                    )
                )
                user_rt.start()
            else:
                log.error("user sync disabled for this boot because "
                          "user-split migration is incomplete")
                emit_user_split_event({
                    "action": "user_sync_blocked",
                    "workspaces": sorted(migration_excluded),
                    "total_failure": bool(migration_total_failure)})
            _cc.on_client(lambda c: setattr(c, "on_approval", approval_apply))
            try:
                from agents_relay import notifications as _notifs
                from .notifsync import install_relay_scope_bridge, project_current_host_notif_prefs, write_notif_datoms

                install_relay_scope_bridge()
                _notifs.on_notification_change_fn = write_notif_datoms
                set_prefs_hook = getattr(_notifs, "set_prefs_saved_hook", None)
                if callable(set_prefs_hook):
                    set_prefs_hook(project_current_host_notif_prefs)
                else:
                    log.warning("notification prefs sync unavailable: relay lacks set_prefs_saved_hook")
            except Exception as exc:  # noqa: BLE001 - older relay without notifications
                log.warning("notification sync projection unavailable: %s", exc)
            # Channel clients must boot only after the on_client hooks above
            # are registered: run_hub_channels applies the hooks at client
            # creation, and a client that connects before attach never syncs.
            try:
                cleanup_state["hub_clients"] = _cc.run_hub_channels()
            except Exception as exc:  # noqa: BLE001
                log.warning("hub channel boot failed: %s", exc)
            if hasattr(_ha, "ws_invite_auth"):
                _ha.ws_invite_auth = ws_invite_auth
                _ha.ws_grant_hook = ws_grant_apply
            if hasattr(_ha, "remote_turn_dispatch"):
                from .remote_dispatch import (
                    remote_query_dispatch,
                    remote_turn_dispatch,
                    run_done_release,
                    turn_lease_guard,
                    turn_lease_release,
                )

                _ha.remote_turn_dispatch = remote_turn_dispatch
                _ha.remote_query_dispatch = remote_query_dispatch
                _ha.turn_lease_hook = turn_lease_guard
                _ha.turn_lease_release_hook = turn_lease_release
                from agents_relay import leases as _leases, web as _web

                _leases.lease_ttl_fn = lambda ws_id: (_execution_lease_sec(ws_id))
                _web.run_done_hook = run_done_release
            if hasattr(_ch.hub(), "set_approval_handler"):
                from agents_relay import approvals as _appr

                _ch.hub().set_approval_handler(
                    lambda dev, kind, p: approval_apply(kind, p, device_id=dev)
                )
                _appr.on_pending_fn = approval_mirror_pending
                _appr.on_decided_fn = approval_mirror_decided

            from agents_relay import http_adapter as _http
            from agents_relay import workspaces as _wsmod
            from . import mgmt as _mgmt

            _http.hub_links_fn = _mgmt.hub_links
            _http.spoke_hosts_fn = _mgmt.spoke_hosts
            _http.ws_invite_proxy_fn = _mgmt.ws_invite_proxy
            _http.hub_connect_fn = _mgmt.hub_connect
            _http.hub_disconnect_fn = _mgmt.hub_disconnect
            _http.session_host_switch_fn = _mgmt.session_host_switch
            _wsmod.ws_policy_changed_fn = _mgmt.ws_policy_changed
            os.environ.setdefault(
                "AGENTS_SESSION_BIND_CMD",
                f'"{sys.executable}" -m klanker _session-gate '
                "{session} {tool}",
            )

            from .persona_appearance import install_persona_face

            install_persona_face()
            try:
                from .federation import install_federation_hooks

                install_federation_hooks()
            except Exception as exc:  # noqa: BLE001 - federation must never kill serve
                log.warning("federation hooks unavailable: %s", exc)
            try:
                from .teleport import install_teleport_hooks

                install_teleport_hooks()
            except Exception as exc:  # noqa: BLE001 - teleport must never kill serve
                log.warning("teleport hooks unavailable: %s", exc)
            ready_event.set()
            log.info("klanker serve ready")
            from .interrupted_turns import recover_on_boot
            from .job_results import ResultDelivery

            local = local_api(bind_port)
            from . import waiting

            waiting.set_local_api(**local)
            recover_on_boot(host, **local)
            cleanup_state["job_results"] = ResultDelivery(host, **local).start()
        except BaseException as exc:  # noqa: BLE001 - loud warming failure
            init_error.append(exc)
            log.exception("klanker serve background init failed; relay stays warming")
            _cleanup_init()
        finally:
            init_done.set()

    def start_background_init() -> None:
        threading.Thread(
            target=_background_init, name="klanker-serve-init", daemon=True
        ).start()

    # Long-lived serve process marker: enables the bounded warm harness worker
    # pool by default while one-shot CLI turns keep the classic subprocess cost
    # unless explicitly opted in. KLANKER_WARM_WORKER=0 remains a hard opt-out.
    had_serve_marker = "KLANKER_SERVE" in os.environ
    old_serve_marker = os.environ.get("KLANKER_SERVE")
    os.environ["KLANKER_SERVE"] = "1"
    try:
        return _serve_relay_process(
            no_telegram=no_telegram,
            ready_event=ready_event,
            on_bound=start_background_init,
            init_error_box=relay_init_error,
            defer_hub_channels=True,
        )
    finally:
        # Shutdown must not retire a half-started runtime underneath the init
        # thread. Init is normally done long before shutdown; the bound only
        # covers an immediate Ctrl+C during cold boot.
        init_done.wait(timeout=5)
        _cleanup_init()
        overlay_thread.join(timeout=2)
        try:
            from .warm_worker import close_all as close_warm_workers

            close_warm_workers()
        except Exception:  # noqa: BLE001 - shutdown best effort
            pass
        try:
            from .http_pool import close_all as close_http_pool
            from .store_pool import close_all as close_store_pool

            close_http_pool()
            close_store_pool()
        except Exception:  # noqa: BLE001 - shutdown best effort
            pass
        if had_serve_marker:
            os.environ["KLANKER_SERVE"] = str(old_serve_marker or "")
        else:
            os.environ.pop("KLANKER_SERVE", None)
        _daemon.release_pid_file(state_path, os.getpid())

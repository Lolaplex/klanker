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


def module_available(module: str) -> bool:
    """True when ``module`` is importable without importing its heavy parents."""
    if module in sys.modules:
        return True
    try:
        return importlib.util.find_spec(module) is not None
    except (ImportError, AttributeError, ValueError):
        return False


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
    from .overlay import ensure_workspace_overlay, install_overlay

    refusal = telegram_refusal(no_telegram=no_telegram)
    if refusal:
        print(f"Error: {refusal}", file=sys.stderr)
        return 1

    host = Host.from_env()
    if host.has_legacy_layout():
        print(
            "Error: legacy host layout detected. Run "
            "`agents-workspace migrate` first (explicit, one-shot).",
            file=sys.stderr,
        )
        return 1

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
            for ws in Workspace.list_all():
                ensure_workspace_overlay(ws)
        except Exception as exc:  # never crash serve from overlay refresh
            log.debug("background overlay refresh failed: %s", exc)

    overlay_thread = threading.Thread(
        target=_refresh_overlays_bg, name="klanker-overlays", daemon=True
    )
    overlay_thread.start()
    os.environ.update(entry_ws.env())

    telegram_on = telegram_would_poll(no_telegram=no_telegram)
    apply_approval_env(telegram=telegram_on)

    from .__main__ import note_custom_loop_cmd

    note_custom_loop_cmd()
    has_harness = module_available("runner.loop")
    if "LOOP_CMD" not in os.environ and has_harness:
        os.environ["LOOP_CMD"] = f"{sys.executable} -m klanker.turn"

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
    cleanup_state: dict[str, object] = {"sync_rt": None, "user_rt": None, "ticker_stop": None, "hub_clients": []}

    def _cleanup_init() -> None:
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
            cleanup_state["sync_rt"] = None
        user_rt = cleanup_state.get("user_rt")
        if user_rt is not None:
            try:
                user_rt.stop()  # type: ignore[attr-defined]
            except Exception:
                log.exception("user sync shutdown failed")
            cleanup_state["user_rt"] = None
        ticker_stop = cleanup_state.get("ticker_stop")
        if ticker_stop is not None:
            try:
                ticker_stop.set()  # type: ignore[attr-defined]
            except Exception:
                log.exception("schedule ticker shutdown failed")
            cleanup_state["ticker_stop"] = None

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
            try:
                from .usermigrate import run_auto_user_split

                t0 = time.monotonic()
                umig = run_auto_user_split(host)
                delay_ms = (time.monotonic() - t0) * 1000
                if umig.get("_locked"):
                    log.info("user-split: skipped (lock held: %s)", umig["_locked"])
                else:
                    for ws_id, st in umig.items():
                        log.info(
                            "user-split: %s %s (files=%d scrubbed=%d)",
                            ws_id, st.get("status"), st.get("files_moved", 0),
                            st.get("entities_scrubbed", 0),
                        )
                log.info("user-split migration took %.1f ms", delay_ms)
            except Exception as exc:  # never block serve on the migration
                log.warning("user-split migration failed: %s", exc)

            if has_harness:
                from .routine import start_ticker

                cleanup_state["ticker_stop"] = start_ticker()

            from agents_relay import channel as _ch, channel_client as _cc
            from agents_relay import http_adapter as _ha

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
                sync_users,
            )

            sync_rt = SyncRuntime()
            cleanup_state["sync_rt"] = sync_rt
            _set_runtime(sync_rt)
            user_rt = UserSyncRuntime()
            cleanup_state["user_rt"] = user_rt
            _set_user_runtime(user_rt)
            ws_map = sync_workspaces()
            user_map = sync_users()
            sync_rt.attach_hub(_ch.hub(), ws_map, str(host.host_id()))
            user_rt.attach_hub(_ch.hub(), user_map, str(host.host_id()))
            _cc.on_client(
                lambda c: sync_rt.attach_client(
                    c, [(ws_id, e["dir"]) for ws_id, e in ws_map.items()]
                )
            )
            _cc.on_client(
                lambda c: user_rt.attach_client(
                    c, [(uid, e["dir"]) for uid, e in sync_users().items()]
                )
            )
            _cc.on_client(lambda c: setattr(c, "on_approval", approval_apply))
            sync_rt.start()
            user_rt.start()
            try:
                from agents_relay import notifications as _notifs
                from .notifsync import project_current_host_notif_prefs, write_notif_datoms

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
            ready_event.set()
            log.info("klanker serve ready")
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
        _daemon.release_pid_file(state_path, os.getpid())

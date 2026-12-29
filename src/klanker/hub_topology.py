"""Host classification and automatic hub selection for owner-fleet pairing.

When two Klanker machines connect, an always-on server (Linux headless,
container, or explicit public HTTPS endpoint) should automatically become the
sync hub instead of a laptop or desktop PC — regardless of which side showed
the pairing code.
"""
from __future__ import annotations

import ipaddress
import os
import sys
import urllib.parse
from pathlib import Path
from typing import Any, Mapping


def is_loopback_host(hostname: str) -> bool:
    text = str(hostname or "").strip().lower().rstrip(".")
    if not text or text in ("localhost", "localhost.localdomain"):
        return True
    try:
        ip = ipaddress.ip_address(text.strip("[]"))
    except ValueError:
        return False
    return bool(ip.is_loopback)


def is_unspecified_host(hostname: str) -> bool:
    try:
        return bool(ipaddress.ip_address(str(hostname or "").strip().strip("[]")).is_unspecified)
    except ValueError:
        return False


def is_reachable_url(url: str) -> bool:
    """True when ``url`` is an http(s) origin pointing to a non-loopback host."""
    raw = str(url or "").strip()
    if not raw:
        return False
    try:
        parts = urllib.parse.urlsplit(raw)
    except ValueError:
        return False
    if parts.scheme.lower() not in ("http", "https") or not parts.netloc:
        return False
    host = (parts.hostname or "").strip().lower().rstrip(".")
    if not host or is_loopback_host(host) or is_unspecified_host(host):
        return False
    return True


def is_public_url(url: str) -> bool:
    """True when ``url`` points to a publicly routable host or HTTPS domain."""
    if not is_reachable_url(url):
        return False
    parts = urllib.parse.urlsplit(str(url).strip())
    host = (parts.hostname or "").strip().lower().rstrip(".")
    try:
        ip = ipaddress.ip_address(host.strip("[]"))
        return bool(ip.is_global)
    except ValueError:
        pass
    if host.endswith((".local", ".lan", ".home", ".internal", ".localhost")):
        return False
    if parts.scheme.lower() == "https":
        return True
    return "." in host


def _read_host_kind_override(host: Any) -> str:
    if host is None:
        return ""
    try:
        host_json = Path(host.dir) / "host.json"
        if host_json.is_file():
            import json

            data = json.loads(host_json.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                val = str(data.get("host_kind") or "").strip().lower()
                if val in ("server", "desktop"):
                    return val
    except Exception:  # noqa: BLE001 - optional host metadata
        pass
    return ""


def _running_in_container(env: Mapping[str, str]) -> bool:
    if env.get("container") or env.get("KUBERNETES_SERVICE_HOST") or env.get("COOLIFY_APP_ID"):
        return True
    try:
        return Path("/.dockerenv").exists()
    except OSError:
        return False


def _is_desktop_runtime(env: Mapping[str, str]) -> bool:
    for key in ("KLANKER_DESKTOP", "AGENTS_DESKTOP", "TAURI_ENV", "TAURI_PLATFORM"):
        if str(env.get(key) or "").strip().lower() in ("1", "true", "yes", "darwin", "windows", "linux"):
            return True
    return False


def default_advertised_url(env: Mapping[str, str] | None = None) -> str:
    env_map = env if env is not None else os.environ
    for key in ("AGENTS_RELAY_PUBLIC_URL", "KLANKER_PUBLIC_URL", "AGENTS_RELAY_URL"):
        raw = str(env_map.get(key) or "").strip().rstrip("/")
        if raw:
            return raw
    return ""


def detect_host_kind(
    host: Any = None,
    *,
    advertised_url: str = "",
    bind_host: str = "",
    platform_name: str | None = None,
    env: Mapping[str, str] | None = None,
    in_container: bool | None = None,
) -> dict[str, Any]:
    """Classify this host as ``server`` or ``desktop`` with a deterministic hub score."""
    env_map = env if env is not None else os.environ
    plat = str(platform_name if platform_name is not None else sys.platform).lower()
    url = str(advertised_url or default_advertised_url(env_map)).strip().rstrip("/")
    bind = str(bind_host or env_map.get("RELAY_HOST") or "").strip()

    explicit = str(env_map.get("KLANKER_HOST_KIND") or "").strip().lower()
    if explicit not in ("server", "desktop"):
        explicit = _read_host_kind_override(host)

    score = 0
    reasons: list[str] = []

    has_public_env = bool(
        str(env_map.get("AGENTS_RELAY_PUBLIC_URL") or "").strip()
        or str(env_map.get("KLANKER_PUBLIC_URL") or "").strip()
    )
    if has_public_env or is_public_url(url):
        score += 40
        reasons.append("public-url")
    elif url.lower().startswith("https://") and is_reachable_url(url):
        score += 20
        reasons.append("https-url")

    container = _running_in_container(env_map) if in_container is None else bool(in_container)
    if container:
        score += 30
        reasons.append("container")
    elif plat.startswith("linux"):
        has_display = bool(str(env_map.get("DISPLAY") or "").strip() or str(env_map.get("WAYLAND_DISPLAY") or "").strip())
        if not has_display:
            score += 30
            reasons.append("headless-linux")
        else:
            score += 10
            reasons.append("linux")

    if bind:
        if is_loopback_host(bind):
            score -= 20
            reasons.append("loopback-bind")
        else:
            score += 10
            reasons.append("network-bind")

    if _is_desktop_runtime(env_map):
        score -= 25
        reasons.append("desktop-runtime")

    if explicit == "server":
        is_server = True
        score = max(score, 60)
        reasons.insert(0, "explicit-server")
    elif explicit == "desktop":
        is_server = False
        score = min(score, 0)
        reasons.insert(0, "explicit-desktop")
    else:
        is_server = score >= 25

    return {
        "host_kind": "server" if is_server else "desktop",
        "is_server": is_server,
        "hub_score": int(score),
        "advertised_url": url,
        "reasons": reasons,
    }


def should_flip_hub_to_local(
    local_profile: Mapping[str, Any],
    remote_profile: Mapping[str, Any],
) -> bool:
    """True when connecting from ``local`` to ``remote`` should promote ``local`` to hub.

    Only flips when ``local`` is classified as a server with a reachable
    network URL, ``remote`` does not already report a server hub, and either
    ``remote`` is not a server (PC/desktop) or ``local`` strictly outscores it.
    """
    if not bool(local_profile.get("is_server")):
        return False
    if not is_reachable_url(str(local_profile.get("advertised_url") or "")):
        return False
    if bool(remote_profile.get("has_server_hub")):
        return False
    if not bool(remote_profile.get("is_server")):
        return True
    return int(local_profile.get("hub_score") or 0) > int(remote_profile.get("hub_score") or 0)

"""``klanker doctor`` — one-shot health check over config, keys, MCP, tokens, disk, suite."""

from __future__ import annotations

import json
import os
import shutil
import sys
from dataclasses import dataclass, field
from importlib import metadata
from pathlib import Path
from typing import Mapping

from .config_sense import mcp_config_path, mcp_report
from .sensing import HostCapabilities, SUITE_MODULES, probe_host

PROVIDER_KEYS = ("OPENAI_API_KEY", "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "LLM_API_KEY")
_MIN_FREE_GB = 1.0


@dataclass
class Check:
    name: str
    status: str  # pass | warn | fail
    detail: str = ""
    hint: str = ""


@dataclass
class Report:
    checks: list[Check] = field(default_factory=list)

    @property
    def failed(self) -> int:
        return sum(1 for c in self.checks if c.status == "fail")

    @property
    def warned(self) -> int:
        return sum(1 for c in self.checks if c.status == "warn")

    def to_dict(self) -> dict:
        return {
            "checks": [vars(c) for c in self.checks],
            "failed": self.failed,
            "warned": self.warned,
        }


def _dist_name(alias: str, module: str) -> str:
    if alias == "harness":
        return "agents-harness"
    if alias == "vand":
        return "vand"
    return module.replace("_", "-")


def _check_python() -> Check:
    ver = sys.version_info
    ok = ver >= (3, 10)
    return Check(
        "python",
        "pass" if ok else "fail",
        f"{ver.major}.{ver.minor}.{ver.micro}",
        "" if ok else "klanker requires Python 3.10+",
    )


def _check_suite(caps: HostCapabilities) -> list[Check]:
    rows: list[Check] = []
    for alias, module in SUITE_MODULES.items():
        dist = _dist_name(alias, module)
        if not caps.suite_modules.get(alias):
            rows.append(Check(f"suite.{alias}", "warn", "missing", f"pip install {dist}"))
            continue
        try:
            version = metadata.version(dist)
        except metadata.PackageNotFoundError:
            version = "?"
        rows.append(Check(f"suite.{alias}", "pass", version))
    return rows


def _check_runtimes(caps: HostCapabilities) -> list[Check]:
    return [
        Check(f"runtime.{cmd}", "pass", "") if ok
        else Check(f"runtime.{cmd}", "warn", "not on PATH", f"install {cmd}")
        for cmd, ok in sorted(caps.runtimes.items())
    ]


def _check_workspace() -> Check:
    try:
        from agents_workspace import Host, Workspace

        ws = Workspace.from_env()
        root = ws.dir
        if root.is_dir() and os.access(root, os.W_OK):
            return Check("workspace", "pass", str(root))
        return Check("workspace", "fail", str(root), "create it or pick another AGENTS_WORKSPACE")
    except Exception as exc:
        try:
            Host.from_env()
        except Exception as host_exc:
            return Check("workspace", "fail", str(host_exc), "set AGENTS_HOST_DIR")
        return Check("workspace", "warn", str(exc), "klanker workspace create <label>")


def _check_mcp() -> list[Check]:
    path = mcp_config_path()
    if not path.is_file():
        return [Check("mcp", "warn", f"no config at {path}", f"create {path}")]
    try:
        json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        return [Check("mcp", "fail", f"invalid JSON: {exc}", f"fix {path}")]
    rows = mcp_report().get("mcp_servers") or []
    if not rows:
        return [Check("mcp", "pass", "0 servers")]
    bad = [r for r in rows if r.get("health") != "ok"]
    checks = [Check("mcp", "pass", f"{len(rows) - len(bad)}/{len(rows)} servers ok")]
    for row in bad:
        checks.append(
            Check(
                f"mcp.{row['name']}",
                "warn",
                row.get("health", "?"),
                "install the server command or fix its url",
            )
        )
    return checks


def _secret_in_vault(name: str) -> bool:
    try:
        from agents_workspace import Host, secrets_host_file

        host = Host.from_env()
        for path in (secrets_host_file(host), host.secrets):
            if not path.is_file():
                continue
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and str(data.get(name) or "").strip():
                return True
        return False
    except Exception:
        return False


def _check_provider_keys(env: Mapping[str, str]) -> Check:
    have_env = [k for k in PROVIDER_KEYS if env.get(k, "").strip()]
    have_vault = [
        k for k in PROVIDER_KEYS if k not in have_env and _secret_in_vault(k)
    ]
    have = have_env + [f"{k} (host vault)" for k in have_vault]
    if have:
        return Check("tokens", "pass", f"{len(have)} provider key(s): {', '.join(have)}")
    return Check(
        "tokens",
        "warn",
        "no provider API key in env or host vault",
        f"set one of {', '.join(PROVIDER_KEYS)} "
        "(env or `agents-workspace secret set <KEY>`)",
    )


def _check_llm_keys(env: Mapping[str, str]) -> Check:
    """Explicit diagnostic when every LLM provider key is absent."""
    providers = ("LLM_API_KEY", "OPENROUTER_API_KEY", "OPENAI_API_KEY")
    for key in providers:
        if env.get(key, "").strip() or _secret_in_vault(key):
            return Check("llm.key", "pass", key)
    return Check(
        "llm.key",
        "warn",
        "no LLM provider key configured",
        "set LLM_API_KEY/OPENROUTER_API_KEY in env or Host Vault "
        "(Desktop `openrouter` users: `agents-workspace secret set OPENROUTER_API_KEY`)",
    )


def _check_github(caps: HostCapabilities, env: Mapping[str, str]) -> Check:
    """GH capability: `gh` CLI plus a token the turn env passes through."""
    token = env.get("GH_TOKEN", "").strip() or env.get("GITHUB_TOKEN", "").strip()
    if caps.has_gh and token:
        return Check("github", "pass", "gh CLI + GH_TOKEN/GITHUB_TOKEN in env")
    if caps.has_gh:
        return Check("github", "warn", "gh CLI present, no GH_TOKEN/GITHUB_TOKEN", "set GH_TOKEN for PR/CI work")
    if token:
        return Check("github", "warn", "token set but no gh CLI", "install gh (https://cli.github.com)")
    return Check("github", "warn", "no gh CLI, no GH_TOKEN/GITHUB_TOKEN", "install gh + set GH_TOKEN for PR/CI work")


def _check_agent_keys() -> Check:
    try:
        from agents_workspace import Host

        keydir = Host.from_env().keys
        legacy = Path.home() / ".agents" / "keys"
        found = list(keydir.glob("*.ed25519")) if keydir.is_dir() else []
        found += list(legacy.glob("*.ed25519")) if legacy.is_dir() else []
        if found:
            return Check("keys", "pass", f"{len(found)} key(s)")
        return Check("keys", "warn", "no agent keys", "agents-keys mint <slug>")
    except Exception as exc:
        return Check("keys", "warn", str(exc), "agents-keys mint <slug>")


def _check_disk() -> Check:
    try:
        from agents_workspace import Host

        target = Host.from_env().dir
        target.mkdir(parents=True, exist_ok=True)
        free_gb = shutil.disk_usage(target).free / 1e9
        status = "pass" if free_gb >= _MIN_FREE_GB else "fail"
        hint = "" if status == "pass" else "free disk space or point AGENTS_HOST_DIR elsewhere"
        return Check("disk", status, f"{free_gb:.1f} GB free", hint)
    except Exception as exc:
        return Check("disk", "warn", str(exc))


def _check_relay_secret(env: Mapping[str, str]) -> Check:
    for key in ("RELAY_SECRET", "RELAY_WEB_TOKEN", "GATEWAY_SECRET"):
        if env.get(key, "").strip():
            return Check("relay.secret", "pass")
        if _secret_in_vault(key):
            return Check("relay.secret", "pass", f"{key} (host vault)")
    return Check("relay.secret", "warn", "no RELAY_SECRET", "set RELAY_SECRET to gate the HTTP API")


def _waiting_agent_mail() -> int:
    """Messages to agents without an answer, over all workspaces of this host."""
    from agents_store.db import connect
    from agents_workspace import Host

    from .a2a_dispatch import list_pending_a2a

    total = 0
    for ws in Host.from_env().list_workspaces():
        if not Path(ws.store_db).is_file():
            continue
        try:
            conn = connect(ws.store_db)
            try:
                total += len(list_pending_a2a(conn))
            finally:
                conn.close()
        except Exception:  # noqa: BLE001 - an unreadable store has its own check
            continue
    return total


def _check_a2a_dispatch() -> Check:
    """Autonomous A2A dispatcher health (klanker#395): the operator truth row.

    Disabled is a pass-with-note (opt-in feature) unless mail is waiting for
    an answer that will not come, failed/stale is a warn —
    inbound signed mail still lands in the store lane either way, only the
    autonomous turns stop.
    """
    try:
        from .a2a_dispatch import a2a_dispatch_enabled, a2a_dispatch_health
    except Exception as exc:  # noqa: BLE001
        return Check("a2a_dispatch", "warn", f"health probe unavailable: {exc}")
    if not a2a_dispatch_enabled():
        waiting = _waiting_agent_mail()
        if waiting:
            return Check(
                "a2a_dispatch", "warn", f"{waiting} message(s) to agents wait: automatic answers are off",
                hint="set KLANKER_A2A_DISPATCH=1 and restart klanker serve")
        return Check("a2a_dispatch", "pass", "disabled (opt-in KLANKER_A2A_DISPATCH unset)")
    row = a2a_dispatch_health()
    status = str(row.get("status") or "disabled")
    if status == "failed":
        detail = str(row.get("last_error") or "dispatcher failed")
        return Check("a2a_dispatch", "warn", f"failed: {detail}",
                     hint="restart klanker serve; check sweep logs")
    if status == "live":
        age = row.get("heartbeat_age_s")
        beat = f"{age:.0f}s ago" if isinstance(age, (int, float)) else "no heartbeat yet"
        sweeps = row.get("sweeps") or 0
        return Check("a2a_dispatch", "pass", f"live — heartbeat {beat}, {sweeps} sweeps")
    return Check("a2a_dispatch", "warn", f"unexpected status {status!r}")


def collect_checks(caps: HostCapabilities | None = None, env: Mapping[str, str] | None = None) -> Report:
    caps = caps or probe_host()
    env = env if env is not None else os.environ
    report = Report()
    report.checks.append(_check_python())
    report.checks.extend(_check_suite(caps))
    report.checks.extend(_check_runtimes(caps))
    report.checks.append(_check_workspace())
    report.checks.extend(_check_mcp())
    report.checks.append(_check_provider_keys(env))
    report.checks.append(_check_llm_keys(env))
    report.checks.append(_check_github(caps, env))
    report.checks.append(_check_agent_keys())
    report.checks.append(_check_disk())
    report.checks.append(_check_relay_secret(env))
    report.checks.append(_check_a2a_dispatch())
    return report


def run(as_json: bool = False) -> int:
    report = collect_checks()
    if as_json:
        print(json.dumps(report.to_dict(), indent=2))
    else:
        for c in report.checks:
            line = f"  {c.status:<4}  {c.name:<18} {c.detail}".rstrip()
            if c.hint:
                line += f"  -> {c.hint}"
            print(line)
        print(f"{len(report.checks) - report.failed - report.warned} pass, {report.warned} warn, {report.failed} fail")
    return 1 if report.failed else 0


# ---------------------------------------------------------------- desktop readiness (klanker#364)

import platform as _platform

FEELER_MODULES = {
    "agents-ears": "agents_ears",
    "agents-voice": "agents_voice",
    "agents-eyes": "agents_eyes",
    "agents-compute": "agents_compute",
    "agents-hands": "agents_hands",
}


def _permission(pid: str, label: str, status: str, settings_url: str, scope: str) -> dict:
    return {
        "id": pid,
        "label": label,
        "status": status,  # granted | missing | unknown — never silently assumed
        "settings_url": settings_url,
        "scope": scope,  # app | terminal
    }


def desktop_permissions(os_name: str, display_server: str = "") -> list[dict]:
    """Cross-OS permission inventory mirroring os_readiness.rs."""
    if os_name == "macos":
        return [
            _permission("screen_recording", "Screen Recording", "unknown",
                        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture", "app"),
            _permission("accessibility", "Accessibility", "unknown",
                        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility", "app"),
            _permission("microphone", "Microphone", "unknown",
                        "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone", "app"),
        ]
    if os_name == "windows":
        return [
            # UIA needs no explicit grant on Windows — it is part of the OS.
            _permission("ui_automation", "UI Automation", "granted", "", "app"),
            _permission("microphone", "Microphone", "unknown", "ms-settings:privacy-microphone", "app"),
        ]
    if os_name == "linux":
        return [
            _permission("portal", "XDG Desktop Portal (screen capture / input)", "unknown", "", "app"),
            _permission("microphone", "Microphone", "unknown", "", "app"),
        ]
    return []


def desktop_os_name(system: str | None = None) -> str:
    system = (system or _platform.system()).lower()
    return {"darwin": "macos"}.get(system, system if system in {"windows", "linux"} else "other")


def desktop_display_server(env: Mapping[str, str] | None = None) -> str:
    env = env if env is not None else os.environ
    if desktop_os_name() != "linux":
        return ""
    if env.get("WAYLAND_DISPLAY"):
        return "wayland"
    if env.get("DISPLAY"):
        return "x11"
    return "unknown"


def feeler_availability() -> dict:
    """Importable feeler siblings with versions — honest inventory."""
    out: dict = {}
    for dist, module in FEELER_MODULES.items():
        entry = {"installed": False, "version": ""}
        try:
            __import__(module)
            entry["installed"] = True
            try:
                entry["version"] = metadata.version(dist)
            except metadata.PackageNotFoundError:
                entry["version"] = "?"
        except ImportError:
            pass
        out[dist] = entry
    return out


def desktop_readiness(env: Mapping[str, str] | None = None) -> dict:
    """Structured readiness rollup: OS/arch/permissions + feeler availability."""
    os_name = desktop_os_name()
    display = desktop_display_server(env)
    permissions = desktop_permissions(os_name, display)
    ready = all(p["status"] != "missing" for p in permissions)
    machine = _platform.machine().lower()
    arch = "aarch64" if machine in {"arm64", "aarch64"} else "x86_64" if machine in {"amd64", "x86_64"} else machine or "other"
    return {
        "os": os_name,
        "arch": arch,
        "display_server": display,
        "permissions": permissions,
        "ready": ready,
        "feelers": feeler_availability(),
    }


def run_desktop(as_json: bool = False, output: str = "readiness.json", cwd: Path | None = None) -> int:
    """``klanker doctor --desktop`` — write readiness.json + print report."""
    report = desktop_readiness()
    target = (cwd or Path.cwd()) / output
    target.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    if as_json:
        print(json.dumps(report, indent=2))
    else:
        print(f"  os: {report['os']} ({report['arch']})" +
              (f" [{report['display_server']}]" if report["display_server"] else ""))
        for p in report["permissions"]:
            line = f"  {p['status']:<8} {p['label']}"
            if p["settings_url"]:
                line += f"  -> {p['settings_url']}"
            print(line)
        feelers = report["feelers"]
        installed = sum(1 for f in feelers.values() if f["installed"])
        print(f"  feelers: {installed}/{len(feelers)} installed")
        for name, info in sorted(feelers.items()):
            mark = info["version"] if info["installed"] else "missing"
            print(f"    {'pass' if info['installed'] else 'warn':<5} {name:<18} {mark}")
        print(f"  readiness.json written to {target}")
    return 0 if report["ready"] else 1

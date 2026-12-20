"""Host capability probe."""

from __future__ import annotations

import importlib.util
import os
import platform
import shutil
import sys
from dataclasses import asdict, dataclass, field
from pathlib import Path

from agents_workspace import Host, Workspace


COMMON_RUNTIMES = ["git", "gh", "docker", "curl", "node", "npm", "uv", "sqlite3"]
SUITE_MODULES = {
    "harness": "runner.loop",
    "relay": "agents_relay",
    "memory": "agents_memory",
    "traces": "agents_traces",
    "keys": "agents_keys",
    "browser": "agents_browser",
    "terminal": "agents_terminal",
    "calendar": "agents_calendar",
    "sync": "agents_sync",
    "vand": "vand",
    "store": "agents_store",
    "voice": "agents_voice",
    "ears": "agents_ears",
}


@dataclass(frozen=True)
class HostCapabilities:
    os_name: str
    is_tty: bool
    python_version: str
    runtimes: dict[str, bool] = field(default_factory=dict)
    suite_modules: dict[str, bool] = field(default_factory=dict)
    has_workspace: bool = False
    python_executable: str = field(default_factory=lambda: sys.executable)

    # Backwards-compatible convenience properties
    @property
    def has_git(self) -> bool:
        return self.runtimes.get("git", False)

    @property
    def has_gh(self) -> bool:
        return self.runtimes.get("gh", False)

    @property
    def has_docker(self) -> bool:
        return self.runtimes.get("docker", False)

    @property
    def has_curl(self) -> bool:
        return self.runtimes.get("curl", False)

    @property
    def has_harness(self) -> bool:
        return self.suite_modules.get("harness", False)

    @property
    def has_relay(self) -> bool:
        return self.suite_modules.get("relay", False)

    @property
    def has_gateway(self) -> bool:
        return self.has_relay

    @property
    def has_memory(self) -> bool:
        return self.suite_modules.get("memory", False)

    @property
    def has_traces(self) -> bool:
        return self.suite_modules.get("traces", False)

    @property
    def has_terminal(self) -> bool:
        return self.suite_modules.get("terminal", False)

    @property
    def has_sync(self) -> bool:
        return self.suite_modules.get("sync", False)

    @property
    def has_store(self) -> bool:
        return self.suite_modules.get("store", False)

    @property
    def has_voice(self) -> bool:
        return self.suite_modules.get("voice", False)

    def summary(self) -> dict[str, object]:
        return {
            "os_name": self.os_name,
            "is_tty": self.is_tty,
            "python_version": self.python_version,
            "python_executable": self.python_executable,
            "has_workspace": self.has_workspace,
            "runtimes": self.runtimes,
            "suite_modules": self.suite_modules,
        }


def probe_host() -> HostCapabilities:
    """Probe current environment and available feelers dynamically."""
    def _has_cmd(cmd: str) -> bool:
        return shutil.which(cmd) is not None

    def _has_mod(name: str) -> bool:
        try:
            return importlib.util.find_spec(name) is not None
        except Exception:
            return False

    runtimes = {cmd: _has_cmd(cmd) for cmd in COMMON_RUNTIMES}
    modules = {alias: _has_mod(pkg) for alias, pkg in SUITE_MODULES.items()}
    try:
        ws_root = Workspace.from_env().dir
    except (ValueError, RuntimeError):
        ws_root = Host.from_env().dir

    return HostCapabilities(
        os_name=platform.system(),
        is_tty=sys.stdin.isatty() if hasattr(sys.stdin, "isatty") else False,
        python_version=platform.python_version(),
        python_executable=sys.executable,
        runtimes=runtimes,
        suite_modules=modules,
        has_workspace=ws_root.exists(),
    )

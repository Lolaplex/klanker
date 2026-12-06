#!/usr/bin/env python3
"""Measure klanker cold/warm startup without touching the user host.

Outputs a compact human summary by default and the raw measurement object with
``--json``. All measurements use temporary host roots and loopback-only serves.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import re
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
WEB_DIST = ROOT / "apps" / "web" / "dist" / "assets"
IMPORT_RE = re.compile(r"^import time:\s*(\d+) \|\s*(\d+) \|\s*(.+?)\s*$")


def pythonpath() -> str:
    existing = os.environ.get("PYTHONPATH", "")
    return str(SRC) + (os.pathsep + existing if existing else "")


def run_import_probe() -> dict:
    env = os.environ.copy()
    env["PYTHONPATH"] = pythonpath()
    env["AGENTS_NO_UPDATE_CHECK"] = "1"
    started = time.perf_counter()
    proc = subprocess.run(
        [sys.executable, "-X", "importtime", "-c", "import klanker.__main__"],
        cwd=ROOT,
        env=env,
        text=True,
        capture_output=True,
        timeout=20,
    )
    wall_ms = (time.perf_counter() - started) * 1000
    if proc.returncode != 0:
        raise RuntimeError(f"import probe failed rc={proc.returncode}: {proc.stderr[-2000:]}")
    rows = []
    for line in proc.stderr.splitlines():
        match = IMPORT_RE.match(line)
        if match:
            rows.append((int(match.group(1)), int(match.group(2)), match.group(3).strip()))
    main_rows = [row for row in rows if row[2] == "klanker.__main__"]
    return {
        "module_count": len(rows),
        "cumulative_import_ms": round((main_rows[-1][1] if main_rows else 0) / 1000, 3),
        "wall_ms": round(wall_ms, 3),
    }


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def wait_serve_ready(proc: subprocess.Popen, port: int, timeout_sec: float = 25.0) -> dict:
    url = f"http://127.0.0.1:{port}/health"
    start = time.perf_counter()
    deadline = start + timeout_sec
    health_ms = None
    ready_ms = None
    warming_seen = False
    while time.perf_counter() < deadline:
        if proc.poll() is not None:
            out, err = proc.communicate(timeout=2)
            raise RuntimeError(
                "klanker serve exited during benchmark "
                f"rc={proc.returncode}\nstdout={out[-1000:]}\nstderr={err[-3000:]}"
            )
        try:
            with urllib.request.urlopen(url, timeout=0.5) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
        except Exception:
            time.sleep(0.04)
            continue
        elapsed_ms = (time.perf_counter() - start) * 1000
        if health_ms is None:
            health_ms = elapsed_ms
        if payload.get("ready") is False or payload.get("status") == "warming":
            warming_seen = True
        if payload.get("ready") is True:
            ready_ms = elapsed_ms
            break
        time.sleep(0.04)
    if health_ms is None:
        raise RuntimeError("/health never answered during benchmark")
    if ready_ms is None:
        raise RuntimeError("/health never reached ready=true during benchmark")
    return {
        "health_ms": round(health_ms, 3),
        "ready_ms": round(ready_ms, 3),
        "warming_seen": warming_seen,
    }


def measure_serve(host_dir: Path, label: str) -> dict:
    port = free_port()
    env = os.environ.copy()
    env["PYTHONPATH"] = pythonpath()
    env["AGENTS_HOST_DIR"] = str(host_dir)
    env["AGENTS_NO_UPDATE_CHECK"] = "1"
    env["RELAY_HOST"] = "127.0.0.1"
    env["RELAY_PORT"] = str(port)
    env["RELAY_NO_AUTH"] = "1"
    env["LOOP_PROVIDER"] = "echo"
    for key in (
        "RELAY_WEB_TOKEN",
        "RELAY_SECRET",
        "TELEGRAM_BOT_TOKEN",
        "DISCORD_BOT_TOKEN",
        "AGENTS_WORKSPACE",
    ):
        env.pop(key, None)
    started = time.perf_counter()
    proc = subprocess.Popen(
        [sys.executable, "-m", "klanker", "serve", "--no-auth", "--no-telegram"],
        cwd=ROOT,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        result = wait_serve_ready(proc, port)
        result["total_ms"] = round((time.perf_counter() - started) * 1000, 3)
        result["label"] = label
        return result
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)


def web_chunks() -> dict:
    files = sorted(WEB_DIST.glob("*.js")) if WEB_DIST.is_dir() else []
    entry = None
    for path in files:
        if path.name.startswith("index-"):
            entry = path
            break
    chunks = [
        {"file": path.name, "bytes": path.stat().st_size}
        for path in files
    ]
    return {
        "entry_file": entry.name if entry else None,
        "entry_bytes": entry.stat().st_size if entry else None,
        "js_file_count": len(files),
        "total_js_bytes": sum(item["bytes"] for item in chunks),
        "largest_chunks": sorted(chunks, key=lambda item: item["bytes"], reverse=True)[:8],
    }


def commit_sha() -> str:
    try:
        proc = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=ROOT,
            text=True,
            capture_output=True,
            timeout=5,
        )
        return proc.stdout.strip() if proc.returncode == 0 else "unknown"
    except Exception:
        return "unknown"


def measure() -> dict:
    with tempfile.TemporaryDirectory(prefix="klanker-startup-bench-") as td:
        host = Path(td) / "host"
        cold = measure_serve(host, "cold")
        warm = measure_serve(host, "warm")
    return {
        "os": platform.platform(),
        "python": platform.python_version(),
        "commit": commit_sha(),
        "imports": run_import_probe(),
        "serve": {"cold": cold, "warm": warm},
        "web": web_chunks(),
    }


def print_human(data: dict) -> None:
    imports = data["imports"]
    cold = data["serve"]["cold"]
    warm = data["serve"]["warm"]
    web = data["web"]
    print("klanker startup benchmark")
    print(f"  os: {data['os']}")
    print(f"  python: {data['python']}")
    print(f"  commit: {data['commit'][:12]}")
    print(
        "  import: "
        f"{imports['module_count']} modules, "
        f"{imports['cumulative_import_ms']} ms cumulative "
        f"({imports['wall_ms']} ms wall)"
    )
    print(
        "  cold serve: "
        f"/health {cold['health_ms']} ms, ready {cold['ready_ms']} ms "
        f"(warming seen: {str(cold['warming_seen']).lower()})"
    )
    print(
        "  warm serve: "
        f"/health {warm['health_ms']} ms, ready {warm['ready_ms']} ms "
        f"(warming seen: {str(warm['warming_seen']).lower()})"
    )
    if web["entry_file"]:
        print(f"  web entry: {web['entry_file']} {web['entry_bytes']} bytes")
    else:
        print("  web entry: missing (run the web build first)")
    print(f"  web js total: {web['total_js_bytes']} bytes across {web['js_file_count']} files")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true", help="print raw measurement JSON")
    args = parser.parse_args(argv)
    try:
        data = measure()
    except Exception as exc:
        print(f"bench-startup failed: {exc}", file=sys.stderr)
        return 1
    if args.json:
        print(json.dumps(data, indent=2, sort_keys=True))
    else:
        print_human(data)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

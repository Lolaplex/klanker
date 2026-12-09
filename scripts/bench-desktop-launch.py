#!/usr/bin/env python3
"""Measure cold and warm Tauri desktop launches from structured startup marks."""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import platform
import re
import signal
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Mapping

ROOT = Path(__file__).resolve().parents[1]
TRACE_RE = re.compile(r"\[startup-trace\]\s+([A-Za-z0-9_.:-]+)\s+\+(\d+(?:\.\d+)?)ms")
REQUIRED_MARKS = {
    "time_to_window_ms": "window_visible",
    "time_to_relay_ready_ms": "serve_health_ready",
    "time_to_first_chat_ms": "first_chat_render",
}
COLD_SPAWNED = "cold_spawned"
WARM_RESIDENT = "warm_resident"


class BenchError(RuntimeError):
    pass


def ms(value: float) -> int | float:
    rounded = round(float(value), 3)
    return int(rounded) if rounded.is_integer() else rounded


def parse_startup_marks(text: str) -> dict[str, float]:
    marks: dict[str, float] = {}
    for match in TRACE_RE.finditer(text):
        marks.setdefault(match.group(1), float(match.group(2)))
    return marks


def missing_required_marks(marks: Mapping[str, float]) -> list[str]:
    return [mark for mark in REQUIRED_MARKS.values() if mark not in marks]


def infer_serve_mode(marks: Mapping[str, float]) -> str:
    warming = marks.get("serve_health_warming")
    ready = marks.get("serve_health_ready")
    if warming is not None and ready is not None and warming <= ready:
        return COLD_SPAWNED
    return WARM_RESIDENT


def summarize_mark_stream(
    text: str,
    serve_mode: str | None = None,
    observed_marks: Mapping[str, float] | None = None,
) -> dict:
    marks = parse_startup_marks(text)
    missing = missing_required_marks(marks)
    if missing:
        wanted = ", ".join(missing)
        raise BenchError(f"missing required startup marks: {wanted}")
    if serve_mode not in (None, COLD_SPAWNED, WARM_RESIDENT):
        raise BenchError(f"unknown serve_mode: {serve_mode}")

    origin = marks.get("process_start", 0.0)
    observed_complete = observed_marks is not None and all(
        mark in observed_marks for mark in REQUIRED_MARKS.values()
    )
    timings = {}
    for key, mark in REQUIRED_MARKS.items():
        value = observed_marks[mark] if observed_complete else marks[mark] - origin
        if value < 0:
            raise BenchError(f"startup mark {mark} precedes process_start")
        timings[key] = ms(value)

    return {
        "serve_mode": serve_mode or infer_serve_mode(marks),
        **timings,
        "timing_basis": "observed_log_arrival" if observed_complete else "mark_relative",
        "marks": {name: ms(value) for name, value in sorted(marks.items())},
    }


def binary_candidates() -> list[Path]:
    exe = "Klanker.exe" if os.name == "nt" else "Klanker"
    candidates: list[Path] = []
    cargo_target = os.environ.get("CARGO_TARGET_DIR")
    if cargo_target:
        candidates.append(Path(cargo_target) / "release" / exe)
    candidates.extend(
        [
            Path.home() / ".cargo" / "shared-target" / "release" / exe,
            ROOT / "apps" / "desktop" / "src-tauri" / "target" / "release" / exe,
            Path.home() / ".cargo" / "shared-target" / "debug" / exe,
            ROOT / "apps" / "desktop" / "src-tauri" / "target" / "debug" / exe,
        ]
    )
    out: list[Path] = []
    for path in candidates:
        if path not in out:
            out.append(path)
    return out


def discover_binary() -> Path:
    candidates = binary_candidates()
    for path in candidates:
        if path.is_file():
            return path
    looked = ", ".join(str(path) for path in candidates)
    raise BenchError(f"Klanker binary not found; pass --binary (looked in: {looked})")


def binary_info(path: Path | None) -> dict | None:
    if path is None:
        return None
    if not path.is_file():
        raise BenchError(f"binary does not exist: {path}")
    stat = path.stat()
    return {
        "path": str(path),
        "mtime": stat.st_mtime,
        "size": stat.st_size,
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


def machine_info() -> dict:
    return {
        "platform": platform.platform(),
        "cpu_count": os.cpu_count(),
        "python": platform.python_version(),
    }


def launch_env(host_dir: Path | None, use_live_host: bool) -> dict[str, str]:
    env = os.environ.copy()
    if not env.get("AGENTS_HOST_DIR", "").strip():
        env.pop("AGENTS_HOST_DIR", None)
    env["KLANKER_STARTUP_TRACE"] = "1"
    env["AGENTS_NO_UPDATE_CHECK"] = "1"
    env.pop("AGENTS_WORKSPACE", None)
    if not use_live_host:
        if host_dir is None:
            raise BenchError("isolated launch needs a host dir")
        env["AGENTS_HOST_DIR"] = str(host_dir)
        env["WEBVIEW2_USER_DATA_FOLDER"] = str(host_dir / "webview2")
    return env


def scan_observed_marks(line: str, elapsed_ms: float, observed: dict[str, float]) -> None:
    for match in TRACE_RE.finditer(line):
        observed.setdefault(match.group(1), elapsed_ms)


def terminate_process(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=5)


def read_log_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


@contextlib.contextmanager
def temporary_dir(prefix: str):
    path = Path(tempfile.mkdtemp(prefix=prefix))
    try:
        yield path
    finally:
        for _ in range(20):
            try:
                shutil.rmtree(path)
                break
            except OSError:
                if not path.exists():
                    break
                time.sleep(0.1)
        if path.exists():
            shutil.rmtree(path, ignore_errors=True)


def run_desktop_launch(binary: Path, env: dict[str, str], timeout: float, serve_mode: str) -> dict:
    with temporary_dir("klanker-webview-log-") as log_td:
        log_path = log_td / "webview.log"
        child_env = env.copy()
        if os.name == "nt":
            extra = f'--enable-logging --log-level=0 --v=1 --log-file="{log_path}"'
            existing = child_env.get("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "").strip()
            child_env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = f"{existing} {extra}".strip()

        started = time.perf_counter()
        try:
            proc = subprocess.Popen(
                [str(binary)],
                cwd=ROOT,
                env=child_env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
            )
        except OSError as exc:
            raise BenchError(f"launch {binary}: {exc}") from exc

        chunks: list[str] = []
        observed: dict[str, float] = {}
        lock = threading.Lock()

        def pump(stream) -> None:
            for line in iter(stream.readline, ""):
                elapsed = (time.perf_counter() - started) * 1000
                with lock:
                    chunks.append(line)
                    scan_observed_marks(line, elapsed, observed)

        def combined_text(webview_text: str) -> str:
            with lock:
                process_text = "".join(chunks)
            return process_text + "\n" + webview_text

        threads = []
        for stream in (proc.stdout, proc.stderr):
            if stream is None:
                continue
            thread = threading.Thread(target=pump, args=(stream,), daemon=True)
            thread.start()
            threads.append(thread)

        complete = False
        exited_early = False
        timed_out = False
        deadline = started + timeout
        try:
            while True:
                webview_text = read_log_text(log_path) if os.name == "nt" else ""
                if webview_text:
                    scan_observed_marks(webview_text, (time.perf_counter() - started) * 1000, observed)
                text = combined_text(webview_text)
                marks = parse_startup_marks(text)
                if not missing_required_marks(marks):
                    complete = True
                    break
                if proc.poll() is not None:
                    exited_early = True
                    break
                if time.perf_counter() >= deadline:
                    timed_out = True
                    break
                time.sleep(0.05)
        finally:
            terminate_process(proc)
            for thread in threads:
                thread.join(timeout=2)

        time.sleep(0.1)
        webview_text = read_log_text(log_path) if os.name == "nt" else ""
        if webview_text:
            scan_observed_marks(webview_text, (time.perf_counter() - started) * 1000, observed)
        text = combined_text(webview_text)
        with lock:
            observed_snapshot = dict(observed)
        marks = parse_startup_marks(text)
        if not complete:
            missing = ", ".join(missing_required_marks(marks)) or "none"
            if exited_early:
                reason = f"process exited early rc={proc.returncode}"
                if proc.returncode == 0 and not text.strip():
                    reason += " (empty output can mean the single-instance handoff fired because another Klanker is already running)"
            elif timed_out:
                reason = f"timed out after {timeout:g}s"
            else:
                reason = "did not complete"
            tail = text[-3000:].strip()
            detail = f"\nlog tail:\n{tail}" if tail else ""
            raise BenchError(f"{serve_mode} launch {reason}; missing required startup marks: {missing}{detail}")
        return summarize_mark_stream(text, serve_mode=serve_mode, observed_marks=observed_snapshot)


def owned_serve_state(host_dir: Path) -> tuple[int, int] | None:
    path = host_dir / "run" / "serve.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None
    if data.get("desktop_owned") is not True:
        return None
    try:
        pid = int(data.get("pid"))
        port = int(data.get("port"))
    except Exception:
        return None
    return (pid, port) if pid > 0 and port > 0 else None


def health_answers(port: int) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=0.4) as response:
            return 200 <= response.status < 300
    except Exception:
        return False


def resident_serve_alive(host_dir: Path) -> bool:
    state = owned_serve_state(host_dir)
    return bool(state and health_answers(state[1]))


def wait_resident_serve(host_dir: Path, timeout: float = 3.0) -> bool:
    deadline = time.perf_counter() + timeout
    while time.perf_counter() < deadline:
        if resident_serve_alive(host_dir):
            return True
        time.sleep(0.05)
    return resident_serve_alive(host_dir)


def stop_owned_serve(host_dir: Path) -> int | None:
    state = owned_serve_state(host_dir)
    if not state:
        return None
    pid, _port = state
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/PID", str(pid), "/T", "/F"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=8,
        )
        return pid
    try:
        os.killpg(pid, signal.SIGTERM)
    except Exception:
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            return pid
    deadline = time.perf_counter() + 4
    while time.perf_counter() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return pid
        time.sleep(0.05)
    try:
        os.killpg(pid, signal.SIGKILL)
    except Exception:
        try:
            os.kill(pid, signal.SIGKILL)
        except Exception:
            pass
    return pid


def measure_isolated(binary: Path, mode: str, timeout: float) -> dict[str, dict]:
    runs: dict[str, dict] = {}
    with temporary_dir("klanker-desktop-launch-bench-") as td:
        host_dir = td / "host"
        try:
            if mode in ("cold", "both"):
                env = launch_env(host_dir, use_live_host=False)
                runs["cold"] = run_desktop_launch(binary, env, timeout, COLD_SPAWNED)
            if mode in ("warm", "both"):
                if "cold" not in runs:
                    env = launch_env(host_dir, use_live_host=False)
                    run_desktop_launch(binary, env, timeout, COLD_SPAWNED)
                if not wait_resident_serve(host_dir):
                    raise BenchError("cold primer did not leave a resident desktop-owned serve")
                env = launch_env(host_dir, use_live_host=False)
                runs["warm"] = run_desktop_launch(binary, env, timeout, WARM_RESIDENT)
        finally:
            stop_owned_serve(host_dir)
    return runs


def live_host_dir() -> Path:
    override = os.environ.get("AGENTS_HOST_DIR", "").strip()
    return Path(override) if override else Path.home() / ".agents"


def measure_live(binary: Path, mode: str, timeout: float) -> dict[str, dict]:
    if mode != "warm":
        raise BenchError("--use-live-host supports only --mode warm; cold measurement requires an isolated host")
    host_dir = live_host_dir()
    if not resident_serve_alive(host_dir):
        raise BenchError("live host has no resident desktop-owned serve; refusing to label a cold spawn as warm")
    env = launch_env(None, use_live_host=True)
    return {"warm": run_desktop_launch(binary, env, timeout, WARM_RESIDENT)}


def build_report(binary: Path | None, runs: dict[str, dict]) -> dict:
    report = {
        "schema_version": 1,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "commit": commit_sha(),
        "machine": machine_info(),
        "binary": binary_info(binary),
        "runs": runs,
        "delta": {
            "warm_vs_cold_saved_ms": None,
            "by_metric_ms": {},
        },
    }
    if "cold" in runs and "warm" in runs:
        cold = runs["cold"]
        warm = runs["warm"]
        by_metric = {
            key: ms(cold[key] - warm[key])
            for key in REQUIRED_MARKS
            if key in cold and key in warm
        }
        report["delta"] = {
            "warm_vs_cold_saved_ms": by_metric.get("time_to_first_chat_ms"),
            "by_metric_ms": by_metric,
        }
    return report


def emit_report(report: dict, out: Path | None) -> None:
    payload = json.dumps(report, indent=2, sort_keys=True) + "\n"
    if out is None:
        sys.stdout.write(payload)
        return
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(f".{out.name}.{os.getpid()}.tmp")
    tmp.write_text(payload, encoding="utf-8")
    tmp.replace(out)


def parse_log_report(path: Path, mode: str) -> dict:
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError as exc:
        raise BenchError(f"read --parse-log {path}: {exc}") from exc
    explicit = None
    if mode == "cold":
        explicit = COLD_SPAWNED
    elif mode == "warm":
        explicit = WARM_RESIDENT
    run = summarize_mark_stream(text, serve_mode=explicit)
    key = "cold" if run["serve_mode"] == COLD_SPAWNED else "warm"
    return build_report(None, {key: run})


def dry_run_plan(binary_arg: str | None, mode: str, out: str | None, use_live_host: bool) -> dict:
    candidates = binary_candidates()
    selected = Path(binary_arg) if binary_arg else next((p for p in candidates if p.is_file()), None)
    return {
        "dry_run": True,
        "binary": str(selected) if selected else None,
        "binary_exists": bool(selected and selected.is_file()),
        "binary_candidates": [str(p) for p in candidates],
        "mode": mode,
        "out": out,
        "use_live_host": use_live_host,
        "env": {
            "KLANKER_STARTUP_TRACE": "1",
            "AGENTS_HOST_DIR": "<live>" if use_live_host else "<temporary>",
        },
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", help="path to Klanker.exe or another Tauri binary")
    parser.add_argument("--mode", choices=("cold", "warm", "both"), default="both")
    parser.add_argument("--out", help="write the JSON baseline here instead of stdout")
    parser.add_argument("--timeout", type=float, default=30.0, help="per-launch mark timeout in seconds")
    parser.add_argument("--parse-log", help="parse a captured startup log instead of launching the binary")
    parser.add_argument("--dry-run", action="store_true", help="print the resolved launch plan without starting anything")
    parser.add_argument("--use-live-host", action="store_true", help="use ~/.agents instead of an isolated temporary host")
    args = parser.parse_args(argv)

    if args.timeout <= 0:
        print("bench-desktop-launch failed: --timeout must be positive", file=sys.stderr)
        return 2
    if args.dry_run:
        print(json.dumps(dry_run_plan(args.binary, args.mode, args.out, args.use_live_host), indent=2, sort_keys=True))
        return 0

    try:
        if args.parse_log:
            report = parse_log_report(Path(args.parse_log), args.mode)
        else:
            binary = Path(args.binary) if args.binary else discover_binary()
            if args.use_live_host:
                runs = measure_live(binary, args.mode, args.timeout)
            else:
                runs = measure_isolated(binary, args.mode, args.timeout)
            report = build_report(binary, runs)
        emit_report(report, Path(args.out) if args.out else None)
    except (BenchError, OSError, subprocess.SubprocessError) as exc:
        print(f"bench-desktop-launch failed: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

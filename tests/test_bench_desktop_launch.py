import importlib.util
import json
import os
from pathlib import Path

import pytest

_SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "bench-desktop-launch.py"
_SPEC = importlib.util.spec_from_file_location("bench_desktop_launch", _SCRIPT)
assert _SPEC and _SPEC.loader
bench = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(bench)


COLD_LOG = """noise before the shell is ready
[startup-trace] process_start +0ms
[startup-trace] window_visible +241ms
[startup-trace] serve_health_warming +488ms
[startup-trace] serve_health_ready +913ms
[12/09/2026 10:00:00.123][INFO] CONSOLE(12) "[startup-trace] first_chat_render +1284.6ms", source: http://tauri.localhost/index.html
"""

WARM_LOG = """noise
[startup-trace] process_start +0ms
[startup-trace] window_visible +198ms
[startup-trace] serve_health_ready +322ms
[12/09/2026 10:00:01.123][INFO] CONSOLE(9) "[startup-trace] first_chat_render +541.2ms", source: http://tauri.localhost/index.html
"""


def test_parses_realistic_cold_rust_and_web_mark_stream():
    run = bench.summarize_mark_stream(COLD_LOG)
    assert run["serve_mode"] == bench.COLD_SPAWNED
    assert run["time_to_window_ms"] == 241
    assert run["time_to_relay_ready_ms"] == 913
    assert run["time_to_first_chat_ms"] == 1284.6
    assert run["timing_basis"] == "mark_relative"
    assert run["marks"]["serve_health_warming"] == 488
    assert run["marks"]["first_chat_render"] == 1284.6


def test_parses_realistic_warm_resident_mark_stream():
    run = bench.summarize_mark_stream(WARM_LOG)
    assert run["serve_mode"] == bench.WARM_RESIDENT
    assert run["time_to_window_ms"] == 198
    assert run["time_to_relay_ready_ms"] == 322
    assert run["time_to_first_chat_ms"] == 541.2
    assert "serve_health_warming" not in run["marks"]


def test_observed_log_arrival_wins_for_live_cross_process_timing():
    observed = {
        "window_visible": 250.0,
        "serve_health_ready": 920.0,
        "first_chat_render": 1400.0,
    }
    run = bench.summarize_mark_stream(COLD_LOG, observed_marks=observed)
    assert run["timing_basis"] == "observed_log_arrival"
    assert run["time_to_window_ms"] == 250
    assert run["time_to_relay_ready_ms"] == 920
    assert run["time_to_first_chat_ms"] == 1400


@pytest.mark.parametrize(
    "missing",
    ["window_visible", "serve_health_ready", "first_chat_render"],
)
def test_missing_required_mark_fails_loudly(missing):
    lines = [line for line in COLD_LOG.splitlines() if missing not in line]
    with pytest.raises(bench.BenchError, match="missing required startup marks") as excinfo:
        bench.summarize_mark_stream("\n".join(lines))
    assert missing in str(excinfo.value)


def test_process_start_is_the_mark_relative_zero():
    text = COLD_LOG.replace("[startup-trace] process_start +0ms", "[startup-trace] process_start +10ms")
    run = bench.summarize_mark_stream(text)
    assert run["time_to_window_ms"] == 231
    assert run["time_to_relay_ready_ms"] == 903
    assert run["time_to_first_chat_ms"] == 1274.6


def test_report_schema_contains_machine_binary_runs_and_delta(tmp_path):
    binary = tmp_path / "Klanker.exe"
    binary.write_bytes(b"MZ-fake")
    cold = bench.summarize_mark_stream(COLD_LOG)
    warm = bench.summarize_mark_stream(WARM_LOG)
    report = bench.build_report(binary, {"cold": cold, "warm": warm})

    assert report["schema_version"] == 1
    assert isinstance(report["commit"], str) and report["commit"]
    assert set(report["machine"]) == {"platform", "cpu_count", "python"}
    assert report["machine"]["cpu_count"] == os.cpu_count()
    assert report["binary"]["path"] == str(binary)
    assert report["binary"]["size"] == len(b"MZ-fake")
    assert isinstance(report["binary"]["mtime"], float)
    assert report["runs"]["cold"]["serve_mode"] == bench.COLD_SPAWNED
    assert report["runs"]["warm"]["serve_mode"] == bench.WARM_RESIDENT
    assert report["delta"]["warm_vs_cold_saved_ms"] == pytest.approx(1284.6 - 541.2)
    assert report["delta"]["by_metric_ms"]["time_to_window_ms"] == 43
    assert report["delta"]["by_metric_ms"]["time_to_relay_ready_ms"] == 591
    json.dumps(report)


def test_parse_log_cli_writes_comparable_json(tmp_path):
    log = tmp_path / "cold.log"
    out = tmp_path / "baseline.json"
    log.write_text(COLD_LOG, encoding="utf-8")
    rc = bench.main(["--parse-log", str(log), "--mode", "cold", "--out", str(out)])
    assert rc == 0
    data = json.loads(out.read_text(encoding="utf-8"))
    assert data["runs"]["cold"]["time_to_first_chat_ms"] == 1284.6
    assert data["runs"]["cold"]["serve_mode"] == bench.COLD_SPAWNED
    assert data["binary"] is None
    assert data["delta"]["warm_vs_cold_saved_ms"] is None


def test_parse_log_cli_missing_mark_exits_nonzero(tmp_path, capsys):
    log = tmp_path / "broken.log"
    log.write_text("\n".join(line for line in COLD_LOG.splitlines() if "first_chat_render" not in line), encoding="utf-8")
    rc = bench.main(["--parse-log", str(log), "--mode", "cold"])
    assert rc == 1
    err = capsys.readouterr().err
    assert "missing required startup marks" in err
    assert "first_chat_render" in err


def test_serve_mode_inference_distinguishes_cold_spawn_from_warm_resident():
    cold_marks = bench.parse_startup_marks(COLD_LOG)
    warm_marks = bench.parse_startup_marks(WARM_LOG)
    assert bench.infer_serve_mode(cold_marks) == bench.COLD_SPAWNED
    assert bench.infer_serve_mode(warm_marks) == bench.WARM_RESIDENT


def test_dry_run_never_requires_a_binary(capsys):
    rc = bench.main(["--dry-run", "--mode", "both"])
    assert rc == 0
    plan = json.loads(capsys.readouterr().out)
    assert plan["dry_run"] is True
    assert plan["env"]["KLANKER_STARTUP_TRACE"] == "1"
    assert "binary_candidates" in plan


def test_isolated_launch_env_separates_host_and_webview_state(tmp_path, monkeypatch):
    monkeypatch.delenv("AGENTS_WORKSPACE", raising=False)
    monkeypatch.delenv("AGENTS_HOST_DIR", raising=False)
    env = bench.launch_env(tmp_path, use_live_host=False)
    assert env["AGENTS_HOST_DIR"] == str(tmp_path)
    assert env["WEBVIEW2_USER_DATA_FOLDER"] == str(tmp_path / "webview2")
    assert env["KLANKER_STARTUP_TRACE"] == "1"
    assert "AGENTS_WORKSPACE" not in env


def test_live_launch_env_does_not_redirect_webview_state(monkeypatch):
    monkeypatch.delenv("AGENTS_HOST_DIR", raising=False)
    monkeypatch.setenv("WEBVIEW2_USER_DATA_FOLDER", "sentinel")
    env = bench.launch_env(None, use_live_host=True)
    assert env["WEBVIEW2_USER_DATA_FOLDER"] == "sentinel"
    assert "AGENTS_HOST_DIR" not in env

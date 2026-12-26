import json

import pytest
from agents_workspace import Host

import klanker.daemon as daemon
import klanker.mgmt as mgmt


@pytest.fixture()
def host_env(monkeypatch, tmp_path):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setenv("AGENTS_DIR", str(tmp_path / "agents"))
    monkeypatch.setenv("AGENTS_HOME", str(tmp_path / "agents-home"))
    return Host.from_env()


def test_redact_diag_line_masks_common_secret_shapes():
    line = (
        "Bearer secret123 sk-or-v1-abcdef1234567890 "
        "api_key=mysecret token=abc12345 authorization:opaque-value"
    )

    redacted = mgmt._redact_diag_line(line)

    assert "secret123" not in redacted
    assert "abcdef1234567890" not in redacted
    assert "mysecret" not in redacted
    assert "abc12345" not in redacted
    assert "opaque-value" not in redacted
    assert "Bearer [REDACTED]" in redacted
    assert "sk-[REDACTED]" in redacted
    assert "api_key=[REDACTED]" in redacted
    assert "token=[REDACTED]" in redacted
    assert "authorization:[REDACTED]" in redacted


def test_diagnostics_export_payload_redacts_logs_and_clamps(host_env, monkeypatch, tmp_path):
    ws = host_env.create("diag-test", label="diag-test")
    log_path = tmp_path / "serve.log"
    secret = "sk-or-v1-abcdef1234567890"
    lines = [f"normal line {i:03d}" for i in range(505)]
    lines.append(f"upstream Bearer bearer-secret api_key=mysecret {secret}")
    log_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    monkeypatch.setattr(daemon, "serve_log_path", lambda: log_path)

    payload = mgmt._diagnostics_export_payload(ws.id, log_lines=1)

    assert payload["ok"] is True
    assert payload["schema_version"] == 1
    assert isinstance(payload["exported_at"], str)
    assert payload["exported_at"].endswith("Z")
    assert set(payload) >= {"host", "workspace", "sync", "session", "logs"}
    assert payload["host"]["host_id"]
    assert payload["host"]["platform"]
    assert payload["host"]["python_version"]
    assert payload["workspace"]["id"] == ws.id
    assert payload["workspace"]["workdir"] == "work"
    assert isinstance(payload["workspace"]["workdir_lock"], bool)
    assert payload["workspace"]["sync_policy"] == "local"
    assert "healthy" in payload["workspace"]["surface_health"]
    assert isinstance(payload["sync"], dict)
    assert payload["session"] == {"id": "", "trace_events": [], "artifacts": []}
    exported_lines = payload["logs"]["lines"]
    assert payload["logs"]["source"] == "serve.log"
    assert len(exported_lines) == 20  # lower clamp: 1 -> 20
    joined = "\n".join(exported_lines)
    assert "bearer-secret" not in joined
    assert "mysecret" not in joined
    assert secret not in joined
    assert "Bearer [REDACTED]" in joined
    assert "api_key=[REDACTED]" in joined
    assert "sk-[REDACTED]" in joined

    upper = mgmt._diagnostics_export_payload(ws.id, log_lines=999)
    assert len(upper["logs"]["lines"]) == 500  # upper clamp: 999 -> 500

    json.dumps(payload)  # payload stays wire-serializable


def test_diagnostics_export_payload_missing_serve_log_is_empty(host_env, monkeypatch, tmp_path):
    ws = host_env.create("diag-test", label="diag-test")
    monkeypatch.setattr(daemon, "serve_log_path", lambda: tmp_path / "missing-serve.log")

    payload = mgmt._diagnostics_export_payload(ws.id)

    assert payload["ok"] is True
    assert payload["logs"]["lines"] == []


def test_klanker_get_dispatches_diagnostics_export(host_env):
    ws = host_env.create("diag-test", label="diag-test")

    class Handler:
        def __init__(self):
            self.payload = None
            self.status = None
            self.errors = []

        def _write_json(self, payload, status):
            self.payload = payload
            self.status = status

        def send_error(self, status, message=""):
            self.errors.append((status, message))

    handler = Handler()
    mgmt._klanker_get(
        handler,
        "/v1/klanker/diagnostics/export",
        {"workspace": ws.id, "log_lines": "not-an-int"},
    )

    assert handler.errors == []
    assert handler.status == 200
    assert handler.payload["ok"] is True
    assert handler.payload["workspace"]["id"] == ws.id

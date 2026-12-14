"""klanker#289: workspace default_persona mutation surface."""

import io
import json
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

from agents_workspace import Host

from klanker.__main__ import main, parse_cli_args
from klanker.wssync import _write_default_persona


def test_workspace_set_persona_parser():
    args, direct = parse_cli_args(["workspace", "set-persona", "ws-alpha", "ops"])
    assert direct == ""
    assert args.command == "workspace"
    assert args.ws_cmd == "set-persona"
    assert args.id == "ws-alpha"
    assert args.persona == "ops"


def test_write_default_persona_delegates_to_host_update(tmp_path, monkeypatch):
    host = Host(dir=tmp_path / "host")
    ws = host.create("alpha")
    calls = []
    real_update = Host.update_workspace

    def update_workspace(self, ws_id, *, default_persona=None, **kwargs):
        calls.append((ws_id, {"default_persona": default_persona, **kwargs}))
        return real_update(self, ws_id, default_persona=default_persona, **kwargs)

    monkeypatch.setattr(Host, "update_workspace", update_workspace)
    out = _write_default_persona(host, str(ws.id), "ops")
    assert calls == [(str(ws.id), {"default_persona": "ops"})]
    assert out.default_persona == "ops"
    meta = json.loads((ws.dir / "workspace.json").read_text(encoding="utf-8"))
    assert meta["default_persona"] == "ops"


def test_write_default_persona_legacy_fallback_patches_json(tmp_path, monkeypatch):
    host = Host(dir=tmp_path / "host")
    ws = host.create("alpha")

    def legacy_update_workspace(self, ws_id, *, label=None):
        raise AssertionError("legacy updater must not be called")

    monkeypatch.setattr(Host, "update_workspace", legacy_update_workspace)
    out = _write_default_persona(host, str(ws.id), "ops")
    assert out.default_persona == "ops"
    meta = json.loads((ws.dir / "workspace.json").read_text(encoding="utf-8"))
    assert meta["default_persona"] == "ops"


def test_workspace_set_persona_cli(tmp_path, monkeypatch):
    host = Host(dir=tmp_path / "host")
    ws = host.create("alpha")
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host.dir))
    stdout = io.StringIO()
    stderr = io.StringIO()
    with redirect_stdout(stdout), redirect_stderr(stderr):
        rc = main(["workspace", "set-persona", str(ws.id), "ops"])
    assert rc == 0
    assert stderr.getvalue() == ""
    assert f"workspace {ws.id} default_persona=ops" in stdout.getvalue()
    assert Host(dir=host.dir).workspace(str(ws.id)).default_persona == "ops"


def test_workspace_set_persona_cli_rejects_invalid_persona(tmp_path, monkeypatch):
    host = Host(dir=tmp_path / "host")
    ws = host.create("alpha")
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host.dir))
    stdout = io.StringIO()
    stderr = io.StringIO()
    with redirect_stdout(stdout), redirect_stderr(stderr):
        rc = main(["workspace", "set-persona", str(ws.id), "bad persona"])
    assert rc == 2
    assert stdout.getvalue() == ""
    assert "Error:" in stderr.getvalue()
    assert Host(dir=host.dir).workspace(str(ws.id)).default_persona == "default"


def test_workspace_set_persona_cli_rejects_unknown_workspace(tmp_path, monkeypatch):
    host = Host(dir=tmp_path / "host")
    host.create("alpha")
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host.dir))
    stdout = io.StringIO()
    stderr = io.StringIO()
    with redirect_stdout(stdout), redirect_stderr(stderr):
        rc = main(["workspace", "set-persona", "nonexistent", "default"])
    assert rc == 2
    assert stdout.getvalue() == ""
    assert "Error:" in stderr.getvalue()

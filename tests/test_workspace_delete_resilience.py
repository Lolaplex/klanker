"""DELETE /v1/workspaces/<id> resilience: read-only files and transient
Windows file locks degrade to controlled responses, never 500."""
import os
import stat

import pytest
from agents_workspace import Host

from klanker import mgmt


@pytest.fixture
def authed(monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.delenv("AGENTS_WORKSPACE", raising=False)
    return Host.from_env()


class H:
    def __init__(self, path, *, ctx=None):
        self.path = path
        self.relay_secret = "sec"
        self._ctx = ctx or {"kind": "admin"}
        self.error = None
        self.json_body = None
        self.status = None

    def _auth_ctx(self):
        return self._ctx

    def _write_json(self, payload, status):
        self.json_body = payload
        self.status = status

    def send_error(self, code, msg=""):
        self.error = (code, msg)


def call(path, method="DELETE"):
    h = H(path)
    assert mgmt._dispatch(h, method) is True
    return h


def test_delete_workspace_with_readonly_files_archives_cleanly(host, monkeypatch, authed):
    home_ws = host.create("")
    ws = host.create("")
    host.set_home_workspace(home_ws.id)
    projection = ws.dir / "projection"
    projection.mkdir(parents=True)
    ro_file = projection / "task.md"
    ro_file.write_text("read-only projection")
    os.chmod(ro_file, 0o444)
    os.chmod(projection, 0o555)

    h = call(f"/v1/workspaces/{ws.id}")
    assert h.error is None
    assert h.status == 200
    assert h.json_body["ok"] is True
    assert h.json_body["workspace"] == ws.id
    assert not ws.dir.exists() or ".trash" in str(h.json_body["archived"])


def test_delete_workspace_transient_permission_error_retries(host, monkeypatch, authed):
    home_ws = host.create("")
    ws = host.create("")
    host.set_home_workspace(home_ws.id)
    original_delete = Host.delete
    calls = {"n": 0}

    def flaky_delete(self, ws_id, *, hard=False, env=None):
        calls["n"] += 1
        if calls["n"] == 1:
            raise PermissionError(32, "The process cannot access the file")
        return original_delete(self, ws_id, hard=hard)

    monkeypatch.setattr(Host, "delete", flaky_delete)
    h = call(f"/v1/workspaces/{ws.id}")
    assert h.error is None
    assert h.status == 200
    assert h.json_body["ok"] is True
    assert calls["n"] == 2


def test_delete_workspace_persistent_permission_error_is_controlled_409(host, monkeypatch, authed):
    home_ws = host.create("")
    ws = host.create("")
    host.set_home_workspace(home_ws.id)

    def locked_delete(self, ws_id, *, hard=False, env=None):
        raise PermissionError(5, "Access is denied")

    monkeypatch.setattr(Host, "delete", locked_delete)
    monkeypatch.setattr(mgmt.time, "sleep", lambda _s: None)
    h = call(f"/v1/workspaces/{ws.id}")
    assert h.error is None
    assert h.status == 409
    assert h.json_body["ok"] is False
    assert "in use" in h.json_body["error"]
    assert h.status != 500


def test_klanker_lets_go_of_the_store_before_the_folder_moves(host, monkeypatch, authed):
    """Windows does not move a folder while a file in it is open."""
    import sqlite3

    from klanker import store_pool, warm_worker, ws_lifecycle

    for name in ("delete", "restore_workspace", "purge_archived_workspace"):
        monkeypatch.setattr(Host, name, getattr(Host, name))  # undo the hooks after the test
    ws_lifecycle.install_workspace_lifecycle_hooks()
    host.set_home_workspace(host.create("").id)
    ws = host.create("")
    sqlite3.connect(ws.dir / "store.db").close()
    held = [store_pool.get_connection(ws.dir / "store.db"),
            store_pool._validator_connection((ws.dir / "store.db").resolve(), timeout=1)]

    class Resting:
        busy, last_used, closed = False, 0.0, False
        key = ("python", "", ws.id, "runner.loop", ())
        close = lambda self: setattr(self, "closed", True)  # noqa: E731

    worker = Resting()
    monkeypatch.setitem(warm_worker.POOL._workers, worker.key, [worker])
    assert call(f"/v1/workspaces/{ws.id}").status == 200
    assert worker.closed
    for conn in held:
        with pytest.raises(sqlite3.ProgrammingError):
            conn.execute("select 1")

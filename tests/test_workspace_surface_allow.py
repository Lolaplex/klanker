import os
from pathlib import Path

from agents_workspace import Host

from klanker.userplane import WORKSPACE_SAFE_ALLOW_SUBDIRS, hardened_workspace_env


def _make_host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setenv("AGENTS_DIR", str(tmp_path / "host"))
    monkeypatch.setenv("AGENTS_HOME", str(tmp_path / "home"))
    return Host.from_env()


def _allow_entries(env):
    return [p for p in str(env.get("AGENTS_WORKDIR_ALLOW") or "").split(os.pathsep) if p]


def test_safe_subdirs_always_allowed(tmp_path, monkeypatch):
    host = _make_host(tmp_path, monkeypatch)
    ws = host.create("alpha")
    env = hardened_workspace_env(ws, actor=None)
    entries = _allow_entries(env)
    for sub in ("work", "topics", "skills", "rules", "blobs", "content"):
        assert str(Path(ws.dir) / sub) in entries, sub


def test_host_and_store_never_allowed(tmp_path, monkeypatch):
    host = _make_host(tmp_path, monkeypatch)
    ws = host.create("alpha")
    host.create("beta")
    env = hardened_workspace_env(ws, actor=None)
    entries = _allow_entries(env)
    forbidden = [
        str(Path(host.dir) / "keys"),
        str(host.dir),
        str(Path(ws.dir) / "store.db"),
        str(Path(host.dir) / "workspaces" / "beta"),
    ]
    for bad in forbidden:
        assert bad not in entries, bad
    keys = str(Path(host.dir) / "keys")
    store = str(Path(ws.dir) / "store.db")
    sibling = str(Path(host.dir) / "workspaces" / "beta")
    for entry in entries:
        assert not entry.startswith(keys + os.sep)
        assert not entry.startswith(store)
        assert not entry.startswith(sibling + os.sep) and entry != sibling


def test_existing_entries_preserved_without_duplication(tmp_path, monkeypatch):
    host = _make_host(tmp_path, monkeypatch)
    ws = host.create("alpha")
    extra_dir = tmp_path / "extra"
    extra_dir.mkdir()
    env = hardened_workspace_env(ws, base={"AGENTS_WORKDIR_ALLOW": str(extra_dir)}, actor=None)
    entries = _allow_entries(env)
    assert entries.count(str(extra_dir)) == 1
    assert entries[0] == str(extra_dir)
    for sub in WORKSPACE_SAFE_ALLOW_SUBDIRS:
        assert entries.count(str(Path(ws.dir) / sub)) == 1

"""A plugin that an installed package brings is offered, added and updated."""
from __future__ import annotations

import json

import pytest
from agents_workspace import Host

from klanker.kernel.capabilities import CapabilityRegistry
from klanker.kernel.errors import VerbError
from klanker.kernel.plugins import PluginManager


@pytest.fixture
def package(tmp_path, monkeypatch):
    """An installed package with a plugin folder. Importing it would fail."""
    site = tmp_path / "site"
    folder = site / "demo_pkg" / "klanker_plugin"
    (folder / "dist").mkdir(parents=True)
    (site / "demo_pkg" / "__init__.py").write_text("raise RuntimeError('must not run')")
    (folder / "dist" / "index.html").write_text("one")
    info = site / "demo_pkg-1.dist-info"
    info.mkdir()
    (info / "METADATA").write_text("Metadata-Version: 2.1\nName: demo-pkg\nVersion: 1\n")
    (info / "entry_points.txt").write_text("[klanker.plugins]\ndemo = demo_pkg.klanker_plugin\nbroken = demo_pkg.nothing\n")

    def write(version):
        manifest = {"schema": "plugin/v1", "id": "demo", "name": "Demo", "version": version, "trust_tier": "L2"}
        (folder / "plugin.json").write_text(json.dumps(manifest))

    write("1")
    monkeypatch.syspath_prepend(str(site))
    return folder, write


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    (tmp_path / "host").mkdir()
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    host.create("w", label="w")
    return host.workspace("w")


def _offered(manager, workspace):
    """Other installed packages may bring plugins too."""
    return [row for row in manager.list(workspace)["available"] if row["id"] == "demo"]


def test_offered_added_and_updated(package, workspace):
    folder, write = package
    manager = PluginManager(workspace.host, CapabilityRegistry())
    assert _offered(manager, workspace) == [{"id": "demo", "name": "Demo", "version": "1", "icon": ""}]
    manager.install_packaged(workspace, "demo")
    listed = manager.list(workspace)
    assert _offered(manager, workspace) == []
    assert (listed["plugins"][0]["name"], listed["plugins"][0]["enabled"], "update" in listed["plugins"][0]) == ("Demo", False, False)
    page = workspace.dir / "plugins" / "demo" / "dist" / "index.html"
    assert page.read_text() == "one"

    write("2")
    (folder / "dist" / "index.html").write_text("two")
    assert manager.list(workspace)["plugins"][0]["update"] == "2"
    manager.install_packaged(workspace, "demo")
    assert manager.list(workspace)["plugins"][0]["version"] == "2"
    assert page.read_text() == "two"


def test_only_plugins_of_packages(workspace):
    manager = PluginManager(workspace.host, CapabilityRegistry())
    for name in ("nope", None, 3):
        with pytest.raises(VerbError):
            manager.install_packaged(workspace, name)


def test_an_offered_plugin_names_its_symbol(package, workspace):
    folder, _write = package
    manifest = json.loads((folder / "plugin.json").read_text())
    (folder / "plugin.json").write_text(json.dumps({**manifest, "contributions": {"tabs": [{"id": "t", "icon": "mail"}]}}))
    assert _offered(PluginManager(workspace.host, CapabilityRegistry()), workspace)[0]["icon"] == "mail"


def test_a_plugin_window_names_its_own_address_because_safari_matches_self_with_nothing() -> None:
    from types import SimpleNamespace

    from klanker.mgmt import _plugin_csp

    rule = _plugin_csp(SimpleNamespace(headers={"Host": "k.example:8443"}), "calendar@ws_1")
    script = next(part for part in rule.split("; ") if part.startswith("script-src"))
    assert "https://k.example:8443/plugins/calendar@ws_1/dist/" in script
    assert "connect-src 'none'" in rule
    # A proxy that adds X-Frame-Options: DENY must not turn the window white.
    embedders = rule.split("frame-ancestors ", 1)[1].split()
    assert "https://k.example:8443" in embedders and "tauri://localhost" in embedders
    assert "*" not in embedders
    odd = _plugin_csp(SimpleNamespace(headers={"Host": "x; script-src *"}), "calendar@ws_1")
    assert "*" not in odd.split() and "script-src *" not in odd and "script-src 'self';" in odd

"""Tests for shareable plugin bundles."""
from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path

import pytest

from klanker.kernel.plugin_bundle import (
    FORMAT,
    BundleIntegrityError,
    export_plugin_bundle,
    inspect_plugin_bundle,
    install_plugin_bundle,
)


def _make_plugin(tmp_path: Path) -> Path:
    plugin = tmp_path / "src-plugin"
    plugin.mkdir()
    (plugin / "plugin.json").write_text(
        json.dumps({"id": "demo-plugin", "version": "1.2.3"}), encoding="utf-8"
    )
    (plugin / "main.py").write_text("print('hello')\n", encoding="utf-8")
    dist = plugin / "dist"
    dist.mkdir()
    (dist / "bundle.js").write_text("console.log('x');\n", encoding="utf-8")
    # excluded junk that must not enter the bundle
    (plugin / ".DS_Store").write_bytes(b"junk")
    (plugin / "state.json").write_text("{}", encoding="utf-8")
    cache = plugin / "__pycache__"
    cache.mkdir()
    (cache / "main.pyc").write_bytes(b"bytecode")
    return plugin


@pytest.fixture
def bundle(tmp_path):
    plugin = _make_plugin(tmp_path)
    out = tmp_path / "demo-plugin.klanker-plugin.zip"
    manifest = export_plugin_bundle(
        plugin, out, author="Ada", author_did="did:key:zAda", license_id="MIT"
    )
    return out, manifest, tmp_path


def test_export_manifest_shape(bundle):
    out, manifest, _ = bundle
    assert manifest["format"] == FORMAT
    assert manifest["id"] == "demo-plugin"
    assert manifest["version"] == "1.2.3"
    assert manifest["author"] == "Ada"
    assert manifest["author_did"] == "did:key:zAda"
    assert manifest["license"] == "MIT"
    assert set(manifest["files"]) == {"plugin.json", "main.py", "dist/bundle.js"}
    for digest in manifest["files"].values():
        assert len(digest) == 64


def test_export_is_deterministic(tmp_path):
    plugin = _make_plugin(tmp_path)
    a = tmp_path / "a.zip"
    b = tmp_path / "b.zip"
    export_plugin_bundle(plugin, a, author="Ada")
    export_plugin_bundle(plugin, b, author="Ada")
    assert a.read_bytes() == b.read_bytes()


def test_roundtrip_inspect_install(bundle, tmp_path):
    out, manifest, _ = bundle
    inspected = inspect_plugin_bundle(out)
    assert inspected == manifest
    result = install_plugin_bundle(out, tmp_path / "installed")
    assert result["author"] == "Ada"
    assert result["requires_host_approval"] is True
    installed = Path(result["installed_dir"])
    assert installed == tmp_path / "installed" / "demo-plugin"
    assert (installed / "main.py").read_text(encoding="utf-8") == "print('hello')\n"
    assert (installed / "dist" / "bundle.js").is_file()
    assert not (installed / ".DS_Store").exists()
    assert not (installed / "state.json").exists()
    assert not (installed / "__pycache__").exists()


def test_attribution_preserved(bundle):
    out, _, _ = bundle
    inspected = inspect_plugin_bundle(out)
    assert inspected["author"] == "Ada"
    assert inspected["author_did"] == "did:key:zAda"
    assert inspected["license"] == "MIT"


def test_requires_host_approval_never_auto(bundle, tmp_path):
    out, _, _ = bundle
    result = install_plugin_bundle(out, tmp_path / "x")
    assert result["requires_host_approval"] is True


def test_tampered_file_rejected(bundle):
    out, manifest, _ = bundle
    good = out.read_bytes()
    # rebuild zip with one byte changed in main.py
    buf = io.BytesIO()
    with zipfile.ZipFile(out) as zin, zipfile.ZipFile(buf, "w") as zout:
        for name in zin.namelist():
            data = zin.read(name)
            if name == "main.py":
                data = b"print('evil')\n"
            zout.writestr(name, data)
    tampered = out.parent / "tampered.zip"
    tampered.write_bytes(buf.getvalue())
    assert tampered.read_bytes() != good
    with pytest.raises(BundleIntegrityError):
        inspect_plugin_bundle(tampered)
    with pytest.raises(BundleIntegrityError):
        install_plugin_bundle(tampered, out.parent / "should-not-exist")


def test_undeclared_file_rejected(bundle, tmp_path):
    out, _, _ = bundle
    buf = io.BytesIO()
    with zipfile.ZipFile(out) as zin, zipfile.ZipFile(buf, "w") as zout:
        for name in zin.namelist():
            zout.writestr(name, zin.read(name))
        zout.writestr("extra.py", b"sneaky")
    extra = tmp_path / "extra.zip"
    extra.write_bytes(buf.getvalue())
    with pytest.raises(BundleIntegrityError):
        inspect_plugin_bundle(extra)


def test_zip_slip_traversal_refused(bundle, tmp_path):
    out, _, _ = bundle
    buf = io.BytesIO()
    with zipfile.ZipFile(out) as zin, zipfile.ZipFile(buf, "w") as zout:
        for name in zin.namelist():
            zout.writestr(name, zin.read(name))
        zout.writestr("../../evil.py", b"pwned")
    evil_zip = tmp_path / "evil.zip"
    evil_zip.write_bytes(buf.getvalue())
    with pytest.raises(BundleIntegrityError):
        inspect_plugin_bundle(evil_zip)
    dest = tmp_path / "victim"
    with pytest.raises(BundleIntegrityError):
        install_plugin_bundle(evil_zip, dest)
    assert not (tmp_path / "evil.py").exists()


def test_manifest_with_traversal_in_declared_files_refused(bundle, tmp_path):
    out, _, _ = bundle
    buf = io.BytesIO()
    with zipfile.ZipFile(out) as zin, zipfile.ZipFile(buf, "w") as zout:
        for name in zin.namelist():
            if name == "BUNDLE.json":
                manifest = json.loads(zin.read(name).decode("utf-8"))
                manifest["files"]["../escape.py"] = "0" * 64
                zout.writestr(name, json.dumps(manifest).encode("utf-8"))
            else:
                zout.writestr(name, zin.read(name))
    bad = tmp_path / "bad.zip"
    bad.write_bytes(buf.getvalue())
    with pytest.raises(BundleIntegrityError):
        inspect_plugin_bundle(bad)


def test_export_missing_manifest(tmp_path):
    empty = tmp_path / "empty"
    empty.mkdir()
    with pytest.raises(FileNotFoundError):
        export_plugin_bundle(empty, tmp_path / "nope.zip", author="Ada")


def test_export_requires_author(tmp_path):
    plugin = _make_plugin(tmp_path)
    with pytest.raises(ValueError):
        export_plugin_bundle(plugin, tmp_path / "x.zip", author="")

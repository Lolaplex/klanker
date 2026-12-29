"""Tests for shareable plugin bundles."""
from __future__ import annotations

import hashlib
import io
import json
import zipfile
from pathlib import Path

import pytest

from klanker.kernel.plugin_bundle import (
    FORMAT,
    MANIFEST,
    BundleIntegrityError,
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
    return plugin


def _write_bundle(plugin: Path, out: Path, *, author: str, author_did: str = "", license_id: str = "MIT") -> dict:
    files = {
        path.relative_to(plugin).as_posix(): path.read_bytes()
        for path in sorted(plugin.rglob("*"))
        if path.is_file()
    }
    manifest = {
        "format": FORMAT,
        "id": "demo-plugin",
        "version": "1.2.3",
        "author": author,
        "author_did": author_did,
        "license": license_id,
        "files": {rel: hashlib.sha256(data).hexdigest() for rel, data in files.items()},
    }
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(MANIFEST, json.dumps(manifest, sort_keys=True).encode("utf-8"))
        for rel, data in sorted(files.items()):
            zf.writestr(rel, data)
    return manifest


@pytest.fixture
def bundle(tmp_path):
    plugin = _make_plugin(tmp_path)
    out = tmp_path / "demo-plugin.klanker-plugin.zip"
    manifest = _write_bundle(
        plugin, out, author="Ada", author_did="did:key:zAda", license_id="MIT"
    )
    return out, manifest, tmp_path


def test_bundle_manifest_shape(bundle):
    out, _, _ = bundle
    manifest = inspect_plugin_bundle(out)
    assert manifest["format"] == FORMAT
    assert manifest["id"] == "demo-plugin"
    assert manifest["version"] == "1.2.3"
    assert manifest["author"] == "Ada"
    assert manifest["author_did"] == "did:key:zAda"
    assert manifest["license"] == "MIT"
    assert set(manifest["files"]) == {"plugin.json", "main.py", "dist/bundle.js"}
    for digest in manifest["files"].values():
        assert len(digest) == 64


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

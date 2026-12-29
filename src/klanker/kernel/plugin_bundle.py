"""Shareable plugin bundles: export, inspect, install.

A bundle is a deterministic zip with a ``BUNDLE.json`` manifest naming
who made the plugin (author, author DID, license) and pinning every
file by sha256. Installing never auto-approves execution — the host
must give a yes for that computer first.
"""
from __future__ import annotations

import hashlib
import json
import zipfile
from pathlib import Path

FORMAT = "klanker-plugin-bundle/1"
MANIFEST = "BUNDLE.json"
PLUGIN_MANIFEST = "plugin.json"

_EXCLUDE_NAMES = {".DS_Store", "state.json", "install.json"}
_EXCLUDE_DIRS = {"__pycache__"}
_EXCLUDE_PARTS = {"secrets", "secret", ".secrets", "keys", ".keys"}


class BundleIntegrityError(Exception):
    """A bundle failed verification: tampered content, traversal, or bad manifest."""


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _is_excluded(rel: str) -> bool:
    parts = Path(rel).parts
    name = parts[-1] if parts else rel
    if name in _EXCLUDE_NAMES or name.endswith(".pyc"):
        return True
    if any(part in _EXCLUDE_DIRS or part in _EXCLUDE_PARTS for part in parts[:-1] or parts):
        return True
    return False


def export_plugin_bundle(
    plugin_dir: Path,
    out_zip: Path,
    *,
    author: str,
    author_did: str = "",
    license_id: str = "MIT",
) -> dict:
    """Package a plugin folder into a deterministic zip with a manifest."""
    plugin_dir = Path(plugin_dir)
    manifest_path = plugin_dir / PLUGIN_MANIFEST
    if not manifest_path.is_file():
        raise FileNotFoundError(f"plugin manifest missing: {manifest_path}")
    plugin_meta = json.loads(manifest_path.read_text(encoding="utf-8"))
    if not author:
        raise ValueError("author is required")

    files: dict[str, bytes] = {}
    for path in sorted(plugin_dir.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(plugin_dir).as_posix()
        if _is_excluded(rel):
            continue
        files[rel] = path.read_bytes()

    if PLUGIN_MANIFEST not in files:
        raise FileNotFoundError(f"plugin manifest excluded or missing: {manifest_path}")

    bundle_manifest = {
        "format": FORMAT,
        "id": plugin_meta.get("id") or plugin_dir.name,
        "version": plugin_meta.get("version", ""),
        "author": author,
        "author_did": author_did,
        "license": license_id,
        "files": {rel: _sha256(data) for rel, data in files.items()},
    }
    manifest_bytes = json.dumps(bundle_manifest, sort_keys=True, separators=(",", ":")).encode("utf-8")

    out_zip = Path(out_zip)
    out_zip.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        info = zipfile.ZipInfo(MANIFEST, date_time=(1980, 1, 1, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        zf.writestr(info, manifest_bytes)
        for rel in sorted(files):
            info = zipfile.ZipInfo(rel, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            zf.writestr(info, files[rel])
    return bundle_manifest


def _read_verified(bundle_zip: Path) -> tuple[dict, dict[str, bytes]]:
    bundle_zip = Path(bundle_zip)
    with zipfile.ZipFile(bundle_zip) as zf:
        names = zf.namelist()
        if MANIFEST not in names:
            raise BundleIntegrityError(f"bundle manifest missing: {MANIFEST}")
        try:
            manifest = json.loads(zf.read(MANIFEST).decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as exc:
            raise BundleIntegrityError(f"bundle manifest unreadable: {exc}") from exc
        if manifest.get("format") != FORMAT:
            raise BundleIntegrityError(f"unsupported bundle format: {manifest.get('format')!r}")
        if not manifest.get("author"):
            raise BundleIntegrityError("bundle has no author attribution")
        declared = manifest.get("files")
        if not isinstance(declared, dict) or not declared:
            raise BundleIntegrityError("bundle manifest declares no files")

        payloads: dict[str, bytes] = {}
        members = [n for n in names if n != MANIFEST and not n.endswith("/")]
        for name in members:
            if name.startswith("/") or ".." in Path(name).parts or "\\" in name:
                raise BundleIntegrityError(f"refusing unsafe member path: {name!r}")
            if name not in declared:
                raise BundleIntegrityError(f"undeclared file in bundle: {name!r}")
            data = zf.read(name)
            if _sha256(data) != declared[name]:
                raise BundleIntegrityError(f"sha256 mismatch for {name!r}")
            payloads[name] = data
        missing = set(declared) - set(payloads)
        if missing:
            raise BundleIntegrityError(f"declared files missing from bundle: {sorted(missing)}")
    return manifest, payloads


def inspect_plugin_bundle(bundle_zip: Path) -> dict:
    """Verify every file against the manifest; return the manifest."""
    manifest, _ = _read_verified(bundle_zip)
    return manifest


def install_plugin_bundle(bundle_zip: Path, dest_root: Path) -> dict:
    """Verify, then extract into ``dest_root/<plugin_id>``.

    Never auto-approves execution: the host must approve on this computer.
    """
    manifest, payloads = _read_verified(Path(bundle_zip))
    plugin_id = manifest.get("id")
    if not plugin_id or "/" in plugin_id or "\\" in plugin_id or plugin_id in (".", ".."):
        raise BundleIntegrityError(f"refusing unsafe plugin id: {plugin_id!r}")
    dest = Path(dest_root) / plugin_id
    dest.mkdir(parents=True, exist_ok=True)
    for rel, data in sorted(payloads.items()):
        target = dest / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    return {
        "installed_dir": str(dest),
        "author": manifest["author"],
        "requires_host_approval": True,
    }

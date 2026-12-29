#!/usr/bin/env python3
"""bundle-runtime.py — stage a self-contained python-build-standalone
runtime plus lockstep klanker/agents-* wheels into the Tauri resource dir.

Pure stdlib. The output layout is::

    <out>/python/                extracted install_only_stripped archive
    <out>/runtime-manifest.json  provenance + package list

The Tauri side (`serve.rs`) resolves this runtime before any system
python; the release workflow runs this script before `tauri build`.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path

try:
    import tomllib
except ModuleNotFoundError:  # Python 3.10
    tomllib = None

DEFAULT_RELEASE_TAG = "20241016"
DEFAULT_PYTHON_VERSION = "3.12.7"
DEFAULT_OUT = Path(__file__).resolve().parents[1] / "src-tauri" / "resources" / "runtime"

TARGETS = (
    "x86_64-pc-windows-msvc",
    "aarch64-apple-darwin",
    "x86_64-apple-darwin",
    "x86_64-unknown-linux-gnu",
)

# Optional pinned SHA-256 per (python_version, release_tag, target). Empty
# by default — verification then relies on a `<archive>.sha256` sidecar
# downloaded next to the archive when present, or is skipped loudly.
PINNED_SHA256: dict[tuple[str, str, str], str] = {}

# Canonical dependency order of the suite (a package only depends on rows
# above it). klanker itself is always last.
SUITE_ORDER = (
    "agents-workspace",
    "agents-keys",
    "agents-store",
    "agents-wire",
    "agents-memory",
    "agents-traces",
    "agents-terminal",
    "agents-calendar",
    "agents-voice",
    "agents-ears",
    "agents-browser",
    "agents-sync",
    "agents-harness",
    "agents-relay",
    "klanker",
)


def detect_target() -> str:
    """Host target triple in python-build-standalone naming."""
    machine = platform.machine().lower()
    if sys.platform == "win32":
        return "x86_64-pc-windows-msvc"
    if sys.platform == "darwin":
        return "aarch64-apple-darwin" if machine in ("arm64", "aarch64") else "x86_64-apple-darwin"
    if sys.platform.startswith("linux"):
        return "x86_64-unknown-linux-gnu"
    raise SystemExit(f"unsupported host platform: {sys.platform}")


def archive_name(python_version: str, release_tag: str, target: str) -> str:
    return (
        f"cpython-{python_version}+{release_tag}-{target}-install_only_stripped.tar.gz"
    )


def archive_url(python_version: str, release_tag: str, target: str) -> str:
    return (
        "https://github.com/astral-sh/python-build-standalone/releases/download/"
        f"{release_tag}/{archive_name(python_version, release_tag, target)}"
    )


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_sha256(path: Path, expected: str) -> bool:
    return sha256_of(path).lower() == expected.strip().lower()


def expected_sha256(
    python_version: str, release_tag: str, target: str, archive: Path
) -> str:
    """Pinned map first, then a `<archive>.sha256` sidecar (first token)."""
    pinned = PINNED_SHA256.get((python_version, release_tag, target))
    if pinned:
        return pinned
    sidecar = archive.with_suffix(archive.suffix + ".sha256")
    if sidecar.is_file():
        return sidecar.read_text(encoding="utf-8").split()[0]
    return ""


def download(url: str, cache_dir: Path) -> Path:
    """Fetch `url` into `cache_dir` (content reused when already present)."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    dest = cache_dir / url.rsplit("/", 1)[-1]
    if dest.is_file() and dest.stat().st_size > 0:
        return dest
    tmp = dest.with_suffix(dest.suffix + ".part")
    with urllib.request.urlopen(url) as resp, open(tmp, "wb") as fh:
        shutil.copyfileobj(resp, fh)
    tmp.replace(dest)
    return dest


def fetch_python(
    python_version: str, release_tag: str, target: str, cache_dir: Path
) -> Path:
    """Download + verify the pinned archive; raises on hash mismatch."""
    url = archive_url(python_version, release_tag, target)
    archive = download(url, cache_dir)
    try:
        download(url + ".sha256", cache_dir)
    except Exception:
        pass  # sidecar optional — pinned map is the primary channel
    expected = expected_sha256(python_version, release_tag, target, archive)
    if expected and not verify_sha256(archive, expected):
        raise SystemExit(
            f"sha256 mismatch for {archive.name}: expected {expected}, "
            f"got {sha256_of(archive)}"
        )
    if not expected:
        print(f"warning: no pinned sha256 for {archive.name} — unverified", file=sys.stderr)
    return archive


def extract_python(archive: Path, out: Path) -> Path:
    """Extract the archive's `python/` tree into `<out>/python`."""
    dest = out / "python"
    if dest.exists():
        shutil.rmtree(dest)
    out.mkdir(parents=True, exist_ok=True)
    with tarfile.open(archive, "r:gz") as tf:
        # `filter="data"` landed in 3.12 (backported to 3.11.4+/3.10.12+ is
        # inconsistent) — use it when accepted, plain extract otherwise.
        try:
            tf.extractall(out, filter="data")
        except TypeError:
            tf.extractall(out)
    if not dest.is_dir():
        raise SystemExit(f"archive {archive.name} did not yield a python/ tree")
    return dest


def bundled_python_exe(out: Path) -> Path:
    if os.name == "nt":
        return out / "python" / "python.exe"
    return out / "python" / "bin" / "python3"


def suite_packages(pyproject: Path) -> list[str]:
    """Lockstep suite packages from klanker's own pyproject hard deps,
    ordered by the canonical suite DAG (klanker always last)."""
    text = pyproject.read_text(encoding="utf-8")
    if tomllib is not None:
        deps = tomllib.loads(text).get("project", {}).get("dependencies", [])
    else:
        # Python 3.10 fallback: scrape the [project] dependencies array.
        import re

        m = re.search(r"(?ms)^dependencies\s*=\s*\[(.*?)^\]", text) or re.search(
            r"(?ms)^dependencies\s*=\s*\[(.*?)\]", text
        )
        deps = re.findall(r'"([^"]+)"', m.group(1)) if m else []
    names = set()
    for dep in deps:
        name = dep.split("[", 1)[0].split(";", 1)[0].strip()
        # strip version pins: name is everything before the first operator
        for op in (">", "<", "=", "!", "~", " "):
            if op in name:
                name = name.split(op, 1)[0]
        name = name.strip().lower()
        if name.startswith("agents-"):
            names.add(name)
    ordered = [p for p in SUITE_ORDER if p in names]
    ordered += sorted(names - set(ordered))
    ordered.append("klanker")
    return ordered


def build_wheels(packages: list[str], suite_root: Path, wheels_dir: Path) -> None:
    """`pip wheel --no-deps` each suite repo into the wheelhouse."""
    wheels_dir.mkdir(parents=True, exist_ok=True)
    for pkg in packages:
        src = suite_root / pkg
        if not src.is_dir():
            raise SystemExit(f"suite repo missing: {src} (pass --suite-root or --wheels-dir)")
        subprocess.run(
            [sys.executable, "-m", "pip", "wheel", "--no-deps", "--no-build-isolation",
             "-w", str(wheels_dir), str(src)],
            check=True,
        )


def install_wheels(python_exe: Path, wheels_dir: Path, packages: list[str]) -> None:
    """Install the lockstep packages into the bundled runtime in two
    phases: first resolve third-party deps (wheelhouse on the finder so
    suite pins are visible), then `--no-deps --force-reinstall` the exact
    local wheel files. A bare `pip install <names>` skips a wheel whose
    version is already present (e.g. agents-store-0.0.1) and can prefer a
    stale PyPI copy over the lockstep checkout — the force pass makes the
    local bytes authoritative."""
    subprocess.run(
        [str(python_exe), "-m", "pip", "install", "--no-warn-script-location",
         "--find-links", str(wheels_dir), *packages],
        check=True,
    )
    wheel_files: list[str] = []
    for pkg in packages:
        stem = pkg.replace("-", "_").lower()
        matches = sorted(wheels_dir.glob(f"{stem}-*.whl"))
        if not matches:
            raise SystemExit(f"lockstep wheel missing for {pkg} in {wheels_dir}")
        wheel_files.append(str(matches[-1]))
    subprocess.run(
        [str(python_exe), "-m", "pip", "install", "--no-deps", "--force-reinstall",
         "--no-warn-script-location", *wheel_files],
        check=True,
    )


def prune(out: Path) -> int:
    """Strip caches, tests, Tcl/Tk (and its 750+ locale/tzdata msgs such as
    af.msg), unused stdlib tooling, C headers/libs, and installer tools
    (pip/setuptools/wheel) from the staged python-build-standalone runtime.
    Returns the number of removed paths."""
    removed = 0
    py_root = out / "python"

    def _rm(p: Path) -> None:
        nonlocal removed
        if not p.exists() and not p.is_symlink():
            return
        if p.is_dir() and not p.is_symlink():
            shutil.rmtree(p, ignore_errors=True)
        else:
            p.unlink(missing_ok=True)
        removed += 1

    # 1. Top-level dead directories in python-build-standalone (Windows + Unix)
    for rel in (
        "tcl",
        "include",
        "libs",
        "share",
        "Lib/tkinter",
        "Lib/idlelib",
        "Lib/ensurepip",
        "Lib/pydoc_data",
        "Lib/venv",
        "Lib/turtledemo",
        "Lib/turtle.py",
        "Lib/test",
        "Lib/lib2to3",
    ):
        _rm(py_root / rel)

    # 2. Windows Tcl/Tk DLLs & Scripts/pip*
    dlls = py_root / "DLLs"
    if dlls.is_dir():
        for pattern in ("tcl*.dll", "tk*.dll", "_tkinter*.pyd"):
            for match in dlls.glob(pattern):
                _rm(match)
    scripts = py_root / "Scripts"
    if scripts.is_dir():
        for match in scripts.glob("pip*"):
            _rm(match)

    # 3. Unix (macOS/Linux) Tcl/Tk libs, stdlib dead weight & bin/pip*
    # Match directory name case-sensitively: on Windows (case-insensitive FS),
    # `py_root / "lib"` resolves to `py_root / "Lib"` and `thread*` deletes
    # `Lib/threading.py` from the stdlib.
    unix_lib = (
        next((p for p in py_root.iterdir() if p.name == "lib" and p.is_dir()), None)
        if py_root.is_dir()
        else None
    )
    if unix_lib is not None:
        for pattern in ("tcl*", "tk*", "libtcl*", "libtk*", "itcl*", "tdbc*", "thread*"):
            for match in unix_lib.glob(pattern):
                _rm(match)
        for pydir in unix_lib.glob("python3.*"):
            if not pydir.is_dir():
                continue
            for rel in (
                "tkinter",
                "idlelib",
                "ensurepip",
                "pydoc_data",
                "venv",
                "turtledemo",
                "turtle.py",
                "test",
                "lib2to3",
            ):
                _rm(pydir / rel)
            dynload = pydir / "lib-dynload"
            if dynload.is_dir():
                for match in dynload.glob("_tkinter*"):
                    _rm(match)
    unix_bin = py_root / "bin"
    if unix_bin.is_dir():
        for match in unix_bin.glob("pip*"):
            _rm(match)

    # 4. Build-only packages in site-packages (Windows + Unix). pip stays:
    # agents install the packages a task needs with it.
    site_pkg_dirs: list[Path] = []
    win_sp = py_root / "Lib" / "site-packages"
    if win_sp.is_dir():
        site_pkg_dirs.append(win_sp)
    if unix_lib is not None:
        for sp in unix_lib.glob("python3.*/site-packages"):
            if sp.is_dir():
                site_pkg_dirs.append(sp)
    for sp in site_pkg_dirs:
        for pattern in (
            "setuptools",
            "setuptools-*.dist-info",
            "pkg_resources",
            "_distutils_hack",
            "distutils-precedence.pth",
            "wheel",
            "wheel-*.dist-info",
        ):
            for match in sp.glob(pattern):
                _rm(match)

    # 5. Bytecode caches and third-party test suites
    for root, dirs, files in os.walk(out):
        rootp = Path(root)
        for d in list(dirs):
            if d == "__pycache__" or (d == "tests" and "site-packages" in rootp.parts):
                shutil.rmtree(rootp / d, ignore_errors=True)
                dirs.remove(d)
                removed += 1
        for f in files:
            if f.endswith((".pyc", ".pyo")):
                (rootp / f).unlink(missing_ok=True)
                removed += 1
    return removed


def write_manifest(out: Path, python_version: str, release_tag: str,
                   target: str, packages: list[str]) -> Path:
    exe = bundled_python_exe(out)
    manifest = {
        "python_version": python_version,
        "release_tag": release_tag,
        "target": target,
        "python_relpath": str(exe.relative_to(out)).replace("\\", "/"),
        "packages": list(packages),
    }
    path = out / "runtime-manifest.json"
    path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return path


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--target", choices=TARGETS, default=None)
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT)
    ap.add_argument("--suite-root", type=Path, default=Path(__file__).resolve().parents[4])
    ap.add_argument("--wheels-dir", type=Path, default=None)
    ap.add_argument("--release-tag", default=DEFAULT_RELEASE_TAG)
    ap.add_argument("--python-version", default=DEFAULT_PYTHON_VERSION)
    ap.add_argument("--skip-install", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args(argv)

    target = args.target or detect_target()
    pyproject = Path(__file__).resolve().parents[3] / "pyproject.toml"
    packages = suite_packages(pyproject)
    url = archive_url(args.python_version, args.release_tag, target)

    if args.dry_run:
        print(f"target: {target}")
        print(f"archive: {url}")
        print(f"out: {args.out}")
        print(f"packages: {', '.join(packages)}")
        print(f"install: {'no (--skip-install)' if args.skip_install else 'yes'}")
        return 0

    cache = Path(tempfile.gettempdir()) / "klanker-runtime-cache"
    archive = fetch_python(args.python_version, args.release_tag, target, cache)
    extract_python(archive, args.out)

    if not args.skip_install:
        wheels = args.wheels_dir
        built = False
        if wheels is None:
            wheels = Path(tempfile.mkdtemp(prefix="klanker-wheels-"))
            build_wheels(packages, args.suite_root, wheels)
            built = True
        install_wheels(bundled_python_exe(args.out), wheels, packages)
        if built:
            shutil.rmtree(wheels, ignore_errors=True)

    removed = prune(args.out)
    manifest = write_manifest(
        args.out, args.python_version, args.release_tag, target, packages
    )
    print(f"staged runtime at {args.out} (pruned {removed} paths)")
    print(f"manifest: {manifest}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

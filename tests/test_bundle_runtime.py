"""Offline unit tests for apps/desktop/scripts/bundle-runtime.py.

Everything is mocked or fixture-driven: no network, no real python-build
-standalone archive, no wheel builds."""
from __future__ import annotations

import hashlib
import importlib.util
import io
import json
import tarfile
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "apps" / "desktop" / "scripts" / "bundle-runtime.py"

spec = importlib.util.spec_from_file_location("bundle_runtime", SCRIPT)
br = importlib.util.module_from_spec(spec)
spec.loader.exec_module(br)


def _make_archive(path: Path, files: dict[str, bytes]) -> None:
    with tarfile.open(path, "w:gz") as tf:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))


class TestTargetDetection(unittest.TestCase):
    def test_detect_target_returns_a_known_triple(self):
        self.assertIn(br.detect_target(), br.TARGETS)

    def test_targets_cover_all_release_platforms(self):
        self.assertIn("x86_64-pc-windows-msvc", br.TARGETS)
        self.assertIn("aarch64-apple-darwin", br.TARGETS)
        self.assertIn("x86_64-apple-darwin", br.TARGETS)
        self.assertIn("x86_64-unknown-linux-gnu", br.TARGETS)


class TestArchiveUrls(unittest.TestCase):
    def test_url_shape_matches_python_build_standalone(self):
        url = br.archive_url("3.12.7", "20241016", "x86_64-pc-windows-msvc")
        self.assertEqual(
            url,
            "https://github.com/astral-sh/python-build-standalone/releases/download/"
            "20241016/cpython-3.12.7+20241016-x86_64-pc-windows-msvc-install_only_stripped.tar.gz",
        )

    def test_archive_name_carries_all_pins(self):
        name = br.archive_name("3.12.7", "20241016", "aarch64-apple-darwin")
        self.assertIn("3.12.7", name)
        self.assertIn("20241016", name)
        self.assertIn("aarch64-apple-darwin", name)
        self.assertTrue(name.endswith("install_only_stripped.tar.gz"))


class TestSha256(unittest.TestCase):
    def test_verify_pass_and_fail(self):
        with tempfile.TemporaryDirectory() as td:
            f = Path(td) / "a.bin"
            f.write_bytes(b"hello")
            good = hashlib.sha256(b"hello").hexdigest()
            self.assertTrue(br.verify_sha256(f, good))
            self.assertTrue(br.verify_sha256(f, good.upper()))
            self.assertFalse(br.verify_sha256(f, "0" * 64))

    def test_sidecar_first_token_is_used(self):
        with tempfile.TemporaryDirectory() as td:
            archive = Path(td) / "cpython-x.tar.gz"
            archive.write_bytes(b"data")
            digest = hashlib.sha256(b"data").hexdigest()
            archive.with_suffix(".gz.sha256").write_text(f"{digest}  cpython-x.tar.gz\n")
            self.assertEqual(br.expected_sha256("1", "t", "win", archive), digest)

    def test_no_pin_no_sidecar_means_empty(self):
        with tempfile.TemporaryDirectory() as td:
            archive = Path(td) / "cpython-x.tar.gz"
            archive.write_bytes(b"data")
            self.assertEqual(br.expected_sha256("1", "t", "win", archive), "")

    def test_pinned_map_wins_over_sidecar(self):
        key = ("3.12.7", "20241016", "x86_64-pc-windows-msvc")
        br.PINNED_SHA256[key] = "pinned"
        try:
            with tempfile.TemporaryDirectory() as td:
                archive = Path(td) / "cpython-x.tar.gz"
                archive.write_bytes(b"data")
                self.assertEqual(
                    br.expected_sha256("3.12.7", "20241016", "x86_64-pc-windows-msvc", archive),
                    "pinned",
                )
        finally:
            del br.PINNED_SHA256[key]


class TestExtractAndPrune(unittest.TestCase):
    def test_extract_python_tree(self):
        with tempfile.TemporaryDirectory() as td:
            archive = Path(td) / "cpython.tar.gz"
            _make_archive(archive, {
                "python/python.exe": b"exe",
                "python/Lib/os.py": b"# os",
            })
            out = Path(td) / "out"
            dest = br.extract_python(archive, out)
            self.assertEqual(dest, out / "python")
            self.assertTrue((out / "python" / "python.exe").is_file())
            self.assertTrue((out / "python" / "Lib" / "os.py").is_file())

    def test_extract_rejects_archive_without_python_tree(self):
        with tempfile.TemporaryDirectory() as td:
            archive = Path(td) / "bad.tar.gz"
            _make_archive(archive, {"other/file.txt": b"x"})
            with self.assertRaises(SystemExit):
                br.extract_python(archive, Path(td) / "out")

    def test_prune_strips_caches_and_tests(self):
        with tempfile.TemporaryDirectory() as td:
            out = Path(td)
            sp = out / "python" / "Lib" / "site-packages"
            (sp / "pkg" / "__pycache__").mkdir(parents=True)
            (sp / "pkg" / "__pycache__" / "m.pyc").write_bytes(b"x")
            (sp / "pkg" / "mod.pyc").write_bytes(b"x")
            (sp / "pkg" / "tests").mkdir()
            (sp / "pkg" / "tests" / "test_x.py").write_bytes(b"x")
            (sp / "pkg" / "keep.py").write_bytes(b"x")
            removed = br.prune(out)
            self.assertGreaterEqual(removed, 3)
            self.assertFalse((sp / "pkg" / "__pycache__").exists())
            self.assertFalse((sp / "pkg" / "mod.pyc").exists())
            self.assertFalse((sp / "pkg" / "tests").exists())
            self.assertTrue((sp / "pkg" / "keep.py").is_file())

    def test_prune_strips_tcl_locales_dead_stdlib_and_pip_windows(self):
        with tempfile.TemporaryDirectory() as td:
            out = Path(td)
            py = out / "python"
            (py / "tcl" / "tcl8.6" / "msgs").mkdir(parents=True)
            (py / "tcl" / "tcl8.6" / "msgs" / "af.msg").write_text("afrikaans", encoding="utf-8")
            (py / "DLLs").mkdir(parents=True)
            (py / "DLLs" / "tcl86t.dll").write_bytes(b"dll")
            (py / "DLLs" / "tk86t.dll").write_bytes(b"dll")
            (py / "DLLs" / "_tkinter.pyd").write_bytes(b"pyd")
            (py / "DLLs" / "sqlite3.dll").write_bytes(b"keep")
            (py / "include").mkdir()
            (py / "include" / "Python.h").write_bytes(b"h")
            (py / "libs").mkdir()
            (py / "libs" / "python312.lib").write_bytes(b"lib")
            (py / "Lib" / "idlelib").mkdir(parents=True)
            (py / "Lib" / "ensurepip").mkdir(parents=True)
            (py / "Lib" / "tkinter").mkdir(parents=True)
            (py / "Lib" / "pydoc_data").mkdir(parents=True)
            (py / "Lib" / "venv").mkdir(parents=True)
            (py / "Lib" / "turtle.py").write_bytes(b"t")
            sp = py / "Lib" / "site-packages"
            (sp / "pip").mkdir(parents=True)
            (sp / "pip-24.0.dist-info").mkdir(parents=True)
            (sp / "setuptools").mkdir(parents=True)
            (sp / "tzdata").mkdir(parents=True)
            (sp / "tzdata" / "zoneinfo.py").write_bytes(b"keep-on-win")
            (py / "Scripts").mkdir(parents=True)
            (py / "Scripts" / "pip.exe").write_bytes(b"pip")

            br.prune(out)

            for gone in (
                py / "tcl",
                py / "DLLs" / "tcl86t.dll",
                py / "DLLs" / "tk86t.dll",
                py / "DLLs" / "_tkinter.pyd",
                py / "include",
                py / "libs",
                py / "Lib" / "idlelib",
                py / "Lib" / "ensurepip",
                py / "Lib" / "tkinter",
                py / "Lib" / "pydoc_data",
                py / "Lib" / "venv",
                py / "Lib" / "turtle.py",
                sp / "setuptools",
                py / "Scripts" / "pip.exe",
            ):
                self.assertFalse(gone.exists(), f"expected {gone} to be pruned")
            self.assertTrue((py / "DLLs" / "sqlite3.dll").is_file())
            self.assertTrue((sp / "tzdata" / "zoneinfo.py").is_file())
            self.assertTrue((sp / "pip").is_dir() and (sp / "pip-24.0.dist-info").is_dir())

    def test_prune_strips_tcl_dead_stdlib_and_pip_unix(self):
        with tempfile.TemporaryDirectory() as td:
            out = Path(td)
            py = out / "python"
            (py / "lib" / "tcl8.6" / "msgs").mkdir(parents=True)
            (py / "lib" / "tcl8.6" / "msgs" / "af.msg").write_text("af", encoding="utf-8")
            (py / "lib" / "libtcl8.6.dylib").write_bytes(b"dylib")
            (py / "lib" / "python3.12" / "tkinter").mkdir(parents=True)
            (py / "lib" / "python3.12" / "idlelib").mkdir(parents=True)
            (py / "lib" / "python3.12" / "lib-dynload").mkdir(parents=True)
            (py / "lib" / "python3.12" / "lib-dynload" / "_tkinter.cpython-312-darwin.so").write_bytes(b"so")
            (py / "lib" / "python3.12" / "lib-dynload" / "_sqlite3.cpython-312-darwin.so").write_bytes(b"keep")
            sp = py / "lib" / "python3.12" / "site-packages"
            (sp / "pip").mkdir(parents=True)
            (sp / "klanker").mkdir(parents=True)
            (sp / "klanker" / "__init__.py").write_bytes(b"ok")
            (py / "bin").mkdir(parents=True)
            (py / "bin" / "pip3").write_bytes(b"pip")
            (py / "bin" / "python3").write_bytes(b"py")

            br.prune(out)

            self.assertFalse((py / "lib" / "tcl8.6").exists())
            self.assertFalse((py / "lib" / "libtcl8.6.dylib").exists())
            self.assertFalse((py / "lib" / "python3.12" / "tkinter").exists())
            self.assertFalse((py / "lib" / "python3.12" / "idlelib").exists())
            self.assertFalse((py / "lib" / "python3.12" / "lib-dynload" / "_tkinter.cpython-312-darwin.so").exists())
            self.assertTrue((sp / "pip").is_dir())
            self.assertFalse((py / "bin" / "pip3").exists())
            self.assertTrue((py / "lib" / "python3.12" / "lib-dynload" / "_sqlite3.cpython-312-darwin.so").is_file())
            self.assertTrue((sp / "klanker" / "__init__.py").is_file())
            self.assertTrue((py / "bin" / "python3").is_file())


class TestSuitePackages(unittest.TestCase):
    def test_order_follows_pyproject_and_canonical_dag(self):
        order = br.suite_packages(ROOT / "pyproject.toml")
        self.assertEqual(order[-1], "klanker")
        self.assertIn("agents-workspace", order)
        self.assertIn("agents-harness", order)
        self.assertIn("agents-relay", order)
        self.assertIn("agents-browser", order)
        # every agents-* hard dep is present exactly once
        self.assertEqual(len(order), len(set(order)))
        # canonical dependency order is respected
        self.assertLess(order.index("agents-workspace"), order.index("agents-harness"))
        self.assertLess(order.index("agents-harness"), order.index("agents-relay"))
        self.assertLess(order.index("agents-relay"), order.index("klanker"))

    def test_unknown_agents_dep_sorted_before_klanker(self):
        with tempfile.TemporaryDirectory() as td:
            pp = Path(td) / "pyproject.toml"
            pp.write_text(
                '[project]\ndependencies = ["agents-zzNew>=1", "agents-workspace>=0.2"]\n',
                encoding="utf-8",
            )
            order = br.suite_packages(pp)
            self.assertIn("agents-zznew", order)
            self.assertLess(order.index("agents-zznew"), order.index("klanker"))


class TestManifest(unittest.TestCase):
    def test_manifest_shape(self):
        with tempfile.TemporaryDirectory() as td:
            out = Path(td)
            path = br.write_manifest(out, "3.12.7", "20241016", "x86_64-pc-windows-msvc",
                                     ["agents-workspace", "klanker"])
            data = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(data["python_version"], "3.12.7")
            self.assertEqual(data["release_tag"], "20241016")
            self.assertEqual(data["target"], "x86_64-pc-windows-msvc")
            self.assertEqual(data["packages"], ["agents-workspace", "klanker"])
            self.assertIn("python", data["python_relpath"])
            self.assertNotIn("\\", data["python_relpath"])


class TestDryRun(unittest.TestCase):
    def test_dry_run_prints_plan_and_touches_nothing(self):
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / "runtime"
            import contextlib
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = br.main(["--target", "x86_64-pc-windows-msvc", "--out", str(out),
                              "--dry-run"])
            self.assertEqual(rc, 0)
            text = buf.getvalue()
            self.assertIn("x86_64-pc-windows-msvc", text)
            self.assertIn("cpython-", text)
            self.assertIn("klanker", text)
            self.assertFalse(out.exists())

    def test_sha256_mismatch_aborts_fetch(self):
        with tempfile.TemporaryDirectory() as td:
            cache = Path(td)
            name = br.archive_name("3.12.7", "20241016", "x86_64-pc-windows-msvc")
            (cache / name).write_bytes(b"wrong-bytes")
            (cache / (name + ".sha256")).write_text(hashlib.sha256(b"other").hexdigest())
            with self.assertRaises(SystemExit):
                br.fetch_python("3.12.7", "20241016", "x86_64-pc-windows-msvc", cache)

    def test_sha256_match_passes_fetch_offline(self):
        with tempfile.TemporaryDirectory() as td:
            cache = Path(td)
            name = br.archive_name("3.12.7", "20241016", "x86_64-pc-windows-msvc")
            payload = b"real-bytes"
            (cache / name).write_bytes(payload)
            (cache / (name + ".sha256")).write_text(hashlib.sha256(payload).hexdigest())
            archive = br.fetch_python("3.12.7", "20241016", "x86_64-pc-windows-msvc", cache)
            self.assertEqual(archive, cache / name)


if __name__ == "__main__":
    unittest.main()

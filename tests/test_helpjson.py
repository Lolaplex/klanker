"""Wave 20A: helpjson cache, concurrent fetch, diff-aware writes."""

from __future__ import annotations

import json
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from klanker.helpjson import (
    _write,
    cache_key,
    generate_overlays,
    pkg_fingerprint,
    reset_helpjson_cache,
)

SPEC = {
    "name": "agents_memory",
    "commands": {
        "write": {"description": "write memory", "usage": "write TEXT"},
        "search": {"description": "search memory", "usage": "search QUERY"},
    },
}

PACKAGES = (
    {"alias": "memory", "module": "agents_memory", "read_only": False},
    {"alias": "traces", "module": "agents_traces", "read_only": False},
    {"alias": "store", "module": "agents_store", "read_only": False},
)


class TestHelpjsonCache(unittest.TestCase):
    def setUp(self):
        reset_helpjson_cache()
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dest = Path(self._tmp.name)

    def tearDown(self):
        reset_helpjson_cache()

    def test_fetcher_called_once_per_package_across_workspaces(self):
        calls: list[str] = []

        def fetch(module: str):
            calls.append(module)
            return dict(SPEC, name=module)

        for index in range(3):
            dest = self.dest / f"ws{index}"
            generate_overlays(dest, packages=PACKAGES, fetcher=fetch)
        # In-memory cache: one fetch per module total, not per workspace.
        self.assertEqual(sorted(calls), sorted({p["module"] for p in PACKAGES}))

    def test_disk_cache_survives_mem_reset(self):
        env = {"AGENTS_HELPJSON_NO_CACHE": ""}
        with patch.dict(os.environ, env):
            calls: list[str] = []

            def fake_fetch(module: str, *, timeout: float = 15):
                calls.append(module)
                return dict(SPEC, name=module)

            with patch("klanker.helpjson.fetch_help_json", fake_fetch):
                generate_overlays(self.dest, packages=PACKAGES[:1])
                self.assertEqual(len(calls), 1)
                reset_helpjson_cache()  # simulate a fresh process memory state
                generate_overlays(self.dest / "other", packages=PACKAGES[:1])
                # disk cache hit: no new subprocess fetch
                self.assertEqual(len(calls), 1)

    def test_no_cache_env_bypasses_disk(self):
        calls: list[str] = []

        def fake_fetch(module: str, *, timeout: float = 15):
            calls.append(module)
            return dict(SPEC, name=module)

        with patch.dict(os.environ, {"AGENTS_HELPJSON_NO_CACHE": "1"}):
            with patch("klanker.helpjson.fetch_help_json", fake_fetch):
                generate_overlays(self.dest, packages=PACKAGES[:1])
                reset_helpjson_cache()
                generate_overlays(self.dest, packages=PACKAGES[:1])
                self.assertEqual(len(calls), 2)

    def test_fingerprint_change_invalidates_cache(self):
        fp = pkg_fingerprint("agents_memory")
        self.assertTrue(fp)
        key_a = cache_key("agents_memory")
        with patch("klanker.helpjson.pkg_fingerprint", return_value="x" * 24):
            key_b = cache_key("agents_memory")
        self.assertNotEqual(key_a, key_b)

        calls: list[str] = []

        def fake_fetch(module: str, *, timeout: float = 15):
            calls.append(module)
            return dict(SPEC, name=module)

        real_fp = pkg_fingerprint
        state = {"fp": real_fp}

        def shifting_fp(module: str) -> str:
            return state["fp"](module)

        with patch("klanker.helpjson.fetch_help_json", fake_fetch):
            with patch("klanker.helpjson.pkg_fingerprint", shifting_fp):
                generate_overlays(self.dest, packages=PACKAGES[:1])
                self.assertEqual(len(calls), 1)
                reset_helpjson_cache()
                state["fp"] = lambda module: "upgraded-version-fingerprint"
                generate_overlays(self.dest, packages=PACKAGES[:1])
                self.assertEqual(len(calls), 2)

    def test_write_skips_identical_content(self):
        path = self.dest / "m.json"
        manifest = {"name": "m", "generated_by": "klanker"}
        self.assertTrue(_write(path, manifest))
        first_mtime = path.stat().st_mtime_ns
        time.sleep(0.02)
        self.assertFalse(_write(path, manifest))
        self.assertEqual(path.stat().st_mtime_ns, first_mtime)
        changed = dict(manifest, extra=1)
        self.assertTrue(_write(path, changed))
        self.assertIn("extra", json.loads(path.read_text(encoding="utf-8")))

    def test_second_run_does_not_rewrite_files(self):
        def fetch(module: str):
            return dict(SPEC, name=module)

        generate_overlays(self.dest, packages=PACKAGES[:1], fetcher=fetch)
        mtimes = {p.name: p.stat().st_mtime_ns for p in self.dest.glob("*.json")}
        self.assertTrue(mtimes)
        time.sleep(0.02)
        generate_overlays(self.dest, packages=PACKAGES[:1], fetcher=fetch)
        for name, mtime in mtimes.items():
            self.assertEqual((self.dest / name).stat().st_mtime_ns, mtime, name)

    def test_concurrent_fetch_used_for_multiple_packages(self):
        starts: list[float] = []
        barrier = threading.Barrier(3, timeout=5)

        def fetch(module: str):
            starts.append(time.monotonic())
            try:
                barrier.wait()
            except threading.BrokenBarrierError:
                pass
            return dict(SPEC, name=module)

        generate_overlays(self.dest, packages=PACKAGES, fetcher=fetch)
        # All three fetches overlapped in time -> thread pool, not sequential.
        self.assertEqual(len(starts), 3)
        self.assertLess(max(starts) - min(starts), 1.0)


class TestServeOverlayNonBlocking(unittest.TestCase):
    def test_serve_copies_bundled_first_and_threads_refresh(self):
        boot_py = Path(__file__).resolve().parents[1] / "src" / "klanker" / "serve_boot.py"
        source = boot_py.read_text(encoding="utf-8")
        copy_pos = source.find("install_overlay(entry_ws.modules, generate=False)")
        thread_pos = source.find('name="klanker-overlays"')
        bind_pos = source.find("_daemon.write_serve_state")
        self.assertGreater(copy_pos, 0)
        self.assertGreater(thread_pos, copy_pos)
        self.assertGreater(bind_pos, thread_pos)
        # The workspace loop only runs inside the daemon thread body.
        loop_pos = source.find("for ws in Workspace.list_all():")
        fn_pos = source.find("def _refresh_overlays_bg")
        self.assertGreater(loop_pos, fn_pos)
        self.assertGreater(thread_pos, loop_pos)


if __name__ == "__main__":
    unittest.main()

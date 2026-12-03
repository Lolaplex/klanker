import importlib.util
import io
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

_SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "dev-suite.py"
_SPEC = importlib.util.spec_from_file_location("dev_suite", _SCRIPT)
assert _SPEC and _SPEC.loader
dev_suite = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(dev_suite)


class DevSuiteRefTests(unittest.TestCase):
    def test_suite_ref_applies_to_all_emitted_deps(self):
        env = {k: v for k, v in os.environ.items() if not k.endswith("_REF")}
        env["SUITE_REF"] = "feat/x"
        buf = io.StringIO()
        with patch.dict(os.environ, env, clear=True), \
             patch.object(sys, "argv", ["dev-suite.py", "--emit"]), \
             redirect_stdout(buf):
            rc = dev_suite.main()
        self.assertEqual(rc, 0)
        lines = [line for line in buf.getvalue().splitlines() if line.strip()]
        self.assertTrue(any(line.startswith("agents-store @ ") for line in lines))
        for line in lines:
            self.assertTrue(line.endswith("@feat/x"), line)

    def test_short_ref_overrides_suite_ref(self):
        env = {"SUITE_REF": "feat/x", "STORE_REF": "dev"}
        with patch.dict(os.environ, env, clear=True):
            self.assertEqual(dev_suite.ref_for("agents-store"), "dev")
            self.assertEqual(dev_suite.ref_for("agents-relay"), "feat/x")

    def test_full_ref_beats_short_ref(self):
        env = {"SUITE_REF": "feat/x", "STORE_REF": "dev", "AGENTS_STORE_REF": "custom"}
        with patch.dict(os.environ, env, clear=True):
            self.assertEqual(dev_suite.ref_for("agents-store"), "custom")

    def test_dry_run_installs_klanker_after_the_suite(self):
        env = {k: v for k, v in os.environ.items() if not k.endswith("_REF")}
        env["SUITE_REF"] = "dev"
        env["AGENTS_SUITE_DIR"] = str(Path("/no/such/suite"))
        buf = io.StringIO()
        with patch.dict(os.environ, env, clear=True), \
             patch.object(sys, "argv", ["dev-suite.py", "--dry-run"]), \
             redirect_stdout(buf):
            rc = dev_suite.main()
        self.assertEqual(rc, 0)
        text = buf.getvalue()
        suite_at = text.find("agents-workspace")
        self_at = text.find(f"klanker: editable {dev_suite.REPO}")
        self.assertGreaterEqual(suite_at, 0)
        self.assertGreater(self_at, suite_at)
        self.assertIn(f"-e {dev_suite.REPO}", text)
        self.assertLess(text.find("agents-workspace"), text.find(f"-e {dev_suite.REPO}"))

    def test_emit_stays_suite_requirements_only(self):
        env = {"SUITE_REF": "dev"}
        buf = io.StringIO()
        with patch.dict(os.environ, env, clear=True), \
             patch.object(sys, "argv", ["dev-suite.py", "--emit"]), \
             redirect_stdout(buf):
            rc = dev_suite.main()
        self.assertEqual(rc, 0)
        text = buf.getvalue()
        self.assertNotIn(str(dev_suite.REPO), text)
        self.assertNotIn("klanker:", text)
        self.assertTrue(all("@dev" in line for line in text.splitlines() if line.strip()))


def _write_pkg(root: Path, name: str, version: str, deps: list[str] | None = None) -> Path:
    path = root / name
    path.mkdir()
    dep_text = ", ".join(f'"{dep}"' for dep in (deps or []))
    (path / "pyproject.toml").write_text(
        f'[project]\nname = "{name}"\nversion = "{version}"\ndependencies = [{dep_text}]\n',
        encoding="utf-8",
    )
    return path


class DevSuiteRefreshTests(unittest.TestCase):
    def test_refresh_local_cli_mode(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            with patch.object(sys, "argv", ["dev-suite.py", "--refresh-local", str(root), "--force"]), \
                 patch.object(dev_suite, "refresh_local", return_value=0) as refresh:
                rc = dev_suite.main()
            self.assertEqual(rc, 0)
            refresh.assert_called_once_with(root, force=True)

    def test_refresh_local_reinstalls_only_stale_in_topo_order(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write_pkg(root, "agents-workspace", "0.2.0")
            _write_pkg(root, "agents-relay", "0.2.0", ["agents-workspace>=0.2.0"])
            _write_pkg(root, "klanker", "0.3.0", ["agents-relay>=0.2.0"])
            versions = {
                "agents-workspace": "0.2.0",
                "agents-relay": "0.1.1",
                "klanker": "0.3.0",
            }
            calls: list[list[str]] = []

            def fake_version(dist: str) -> str:
                return versions[dist]

            def fake_install(args: list[str], *, dry_run: bool) -> int:
                calls.append(args)
                return 0

            buf = io.StringIO()
            with patch.object(dev_suite.metadata, "version", new=fake_version), \
                 patch.object(dev_suite, "_pip_install", new=fake_install), \
                 redirect_stdout(buf):
                rc = dev_suite.refresh_local(root)

            self.assertEqual(rc, 0)
            self.assertEqual(calls, [["-e", str(root / "agents-relay"), "--no-deps"]])
            lines = buf.getvalue().splitlines()
            self.assertIn("agents-workspace: current 0.2.0", lines)
            self.assertIn("agents-relay: refreshed 0.1.1 -> 0.2.0", lines)
            self.assertIn("klanker: current 0.3.0", lines)
            self.assertLess(lines.index("agents-workspace: current 0.2.0"), lines.index("agents-relay: refreshed 0.1.1 -> 0.2.0"))
            self.assertLess(lines.index("agents-relay: refreshed 0.1.1 -> 0.2.0"), lines.index("klanker: current 0.3.0"))

    def test_refresh_local_treats_local_build_metadata_as_current(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write_pkg(root, "klanker", "0.3.0")
            calls: list[list[str]] = []

            def fake_version(dist: str) -> str:
                return "0.3.0+g47d75bf"

            def fake_install(args: list[str], *, dry_run: bool) -> int:
                calls.append(args)
                return 0

            buf = io.StringIO()
            with patch.object(dev_suite.metadata, "version", new=fake_version),                  patch.object(dev_suite, "_pip_install", new=fake_install),                  redirect_stdout(buf):
                rc = dev_suite.refresh_local(root)

            self.assertEqual(rc, 0)
            self.assertEqual(calls, [])
            self.assertIn("klanker: current 0.3.0+g47d75bf", buf.getvalue())

    def test_refresh_local_force_reinstalls_and_failure_fails(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write_pkg(root, "agents-workspace", "0.2.0")
            _write_pkg(root, "agents-relay", "0.2.0", ["agents-workspace>=0.2.0"])
            _write_pkg(root, "klanker", "0.3.0", ["agents-relay>=0.2.0"])
            calls: list[list[str]] = []

            def fake_version(dist: str) -> str:
                return {"agents-workspace": "0.2.0", "agents-relay": "0.2.0", "klanker": "0.3.0"}[dist]

            def fake_install(args: list[str], *, dry_run: bool) -> int:
                calls.append(args)
                return 1 if Path(args[1]).name == "agents-relay" else 0

            buf = io.StringIO()
            with patch.object(dev_suite.metadata, "version", new=fake_version), \
                 patch.object(dev_suite, "_pip_install", new=fake_install), \
                 redirect_stdout(buf):
                rc = dev_suite.refresh_local(root, force=True)

            self.assertEqual(rc, 1)
            self.assertEqual([Path(args[1]).name for args in calls], ["agents-workspace", "agents-relay", "klanker"])
            text = buf.getvalue()
            self.assertIn("agents-relay: refresh failed (pip exit 1)", text)
            self.assertIn("agents-workspace: refreshed 0.2.0 (forced)", text)


if __name__ == "__main__":
    unittest.main()

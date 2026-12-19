"""``klanker doctor --desktop`` readiness report tests (klanker#364)."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from klanker.doctor import (
    desktop_display_server,
    desktop_os_name,
    desktop_permissions,
    desktop_readiness,
    feeler_availability,
    run_desktop,
)


def run_cli(*argv: str, cwd: str | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, "-m", "klanker", *argv],
        capture_output=True, text=True, timeout=60, cwd=cwd,
    )


class DesktopOsDetectionTests(unittest.TestCase):
    def test_os_name_mapping(self):
        self.assertEqual(desktop_os_name("Darwin"), "macos")
        self.assertEqual(desktop_os_name("Windows"), "windows")
        self.assertEqual(desktop_os_name("Linux"), "linux")
        self.assertEqual(desktop_os_name("FreeBSD"), "other")

    def test_display_server_linux_only(self):
        if sys.platform != "linux":
            self.assertEqual(desktop_display_server({}), "")
        self.assertEqual(
            desktop_display_server({"WAYLAND_DISPLAY": "wayland-1"}) or "wayland",
            "wayland",
        )


class PermissionSchemaTests(unittest.TestCase):
    def test_macos_permissions(self):
        entries = desktop_permissions("macos")
        ids = [p["id"] for p in entries]
        self.assertEqual(ids, ["screen_recording", "accessibility", "microphone"])
        for entry in entries:
            self.assertTrue(entry["settings_url"].startswith("x-apple.systempreferences:"))
            self.assertIn(entry["status"], {"granted", "missing", "unknown"})
            self.assertIn(entry["scope"], {"app", "terminal"})

    def test_windows_permissions(self):
        entries = desktop_permissions("windows")
        ids = [p["id"] for p in entries]
        self.assertIn("ui_automation", ids)
        self.assertIn("microphone", ids)
        mic = next(p for p in entries if p["id"] == "microphone")
        self.assertEqual(mic["settings_url"], "ms-settings:privacy-microphone")
        uia = next(p for p in entries if p["id"] == "ui_automation")
        self.assertEqual(uia["status"], "granted")  # UIA is part of the OS

    def test_linux_permissions(self):
        entries = desktop_permissions("linux")
        ids = [p["id"] for p in entries]
        self.assertIn("portal", ids)
        self.assertIn("microphone", ids)

    def test_unknown_os_empty(self):
        self.assertEqual(desktop_permissions("other"), [])


class ReadinessReportTests(unittest.TestCase):
    def test_report_shape(self):
        report = desktop_readiness()
        for key in ("os", "arch", "display_server", "permissions", "ready", "feelers"):
            self.assertIn(key, report)
        self.assertIsInstance(report["ready"], bool)
        self.assertEqual(
            report["ready"],
            all(p["status"] != "missing" for p in report["permissions"]),
        )

    def test_feeler_inventory_covers_five(self):
        feelers = feeler_availability()
        self.assertEqual(
            sorted(feelers),
            ["agents-compute", "agents-ears", "agents-eyes", "agents-hands", "agents-voice"],
        )
        for entry in feelers.values():
            self.assertIn("installed", entry)
            self.assertIn("version", entry)

    def test_report_json_serializable(self):
        json.dumps(desktop_readiness())


class CliDesktopTests(unittest.TestCase):
    def test_doctor_desktop_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = run_cli("doctor", "--desktop", "--json", cwd=tmp)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            report = json.loads(proc.stdout)
            for key in ("os", "arch", "permissions", "ready", "feelers"):
                self.assertIn(key, report)

    def test_readiness_json_written(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = run_cli("doctor", "--desktop", cwd=tmp)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            path = Path(tmp) / "readiness.json"
            self.assertTrue(path.is_file(), f"readiness.json missing: {proc.stdout}")
            report = json.loads(path.read_text(encoding="utf-8"))
            self.assertIn("os", report)
            self.assertIn("feelers", report)
            self.assertIn("permissions", report)

    def test_readiness_json_permissions_shape(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = run_cli("doctor", "--desktop", cwd=tmp)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            report = json.loads((Path(tmp) / "readiness.json").read_text(encoding="utf-8"))
            for permission in report["permissions"]:
                for key in ("id", "label", "status", "settings_url", "scope"):
                    self.assertIn(key, permission)
                self.assertIn(permission["status"], {"granted", "missing", "unknown"})
                self.assertIn(permission["scope"], {"app", "terminal"})

    def test_human_output_mentions_feelers(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = run_cli("doctor", "--desktop", cwd=tmp)
            self.assertIn("feelers", proc.stdout)
            self.assertIn("agents-ears", proc.stdout)

    def test_run_desktop_function_writes_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            rc = run_desktop(as_json=False, cwd=Path(tmp))
            self.assertIn(rc, (0, 1))
            self.assertTrue((Path(tmp) / "readiness.json").is_file())

    def test_custom_output_name(self):
        with tempfile.TemporaryDirectory() as tmp:
            rc = run_desktop(as_json=True, output="custom.json", cwd=Path(tmp))
            self.assertIn(rc, (0, 1))
            self.assertTrue((Path(tmp) / "custom.json").is_file())


if __name__ == "__main__":
    unittest.main()

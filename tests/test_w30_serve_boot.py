"""Wave 30 serve boot contract: lazy CLI imports and early /health readiness."""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[1]
SRC_DIR = REPO_ROOT / "src"


def _pythonpath() -> str:
    existing = os.environ.get("PYTHONPATH", "")
    parts = [str(SRC_DIR)]
    if existing:
        parts.append(existing)
    return os.pathsep.join(parts)


class TestW30ServeBoot(unittest.TestCase):
    def test_cli_module_import_stays_lazy(self) -> None:
        script = (
            "import json, sys; import klanker.__main__; "
            "print(json.dumps({m: (m in sys.modules) for m in ["
            "'klanker.nucleus', 'klanker.wssync', 'klanker.mgmt', "
            "'agents_relay.telegram_adapter', 'klanker.serve_boot']}))"
        )
        env = os.environ.copy()
        env["PYTHONPATH"] = _pythonpath()
        proc = subprocess.run(
            [sys.executable, "-c", script],
            cwd=REPO_ROOT,
            env=env,
            text=True,
            capture_output=True,
            timeout=15,
            check=True,
        )
        loaded = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertEqual(
            loaded,
            {
                "klanker.nucleus": False,
                "klanker.wssync": False,
                "klanker.mgmt": False,
                "agents_relay.telegram_adapter": False,
                "klanker.serve_boot": False,
            },
        )

    def test_serve_binds_health_early_and_reaches_ready(self) -> None:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = int(sock.getsockname()[1])

        with tempfile.TemporaryDirectory() as td:
            host_dir = Path(td) / "host"
            env = os.environ.copy()
            env["PYTHONPATH"] = _pythonpath()
            env["AGENTS_HOST_DIR"] = str(host_dir)
            env["AGENTS_NO_UPDATE_CHECK"] = "1"
            env["RELAY_HOST"] = "127.0.0.1"
            env["RELAY_PORT"] = str(port)
            env["RELAY_NO_AUTH"] = "1"
            env["LOOP_PROVIDER"] = "echo"
            for key in (
                "RELAY_WEB_TOKEN",
                "RELAY_SECRET",
                "TELEGRAM_BOT_TOKEN",
                "DISCORD_BOT_TOKEN",
                "AGENTS_WORKSPACE",
            ):
                env.pop(key, None)

            proc = subprocess.Popen(
                [sys.executable, "-m", "klanker", "serve", "--no-auth", "--no-telegram"],
                cwd=REPO_ROOT,
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            health_url = f"http://127.0.0.1:{port}/health"
            first_payload: dict | None = None
            first_health_ms: float | None = None
            ready_payload: dict | None = None
            ready_ms: float | None = None
            start = time.monotonic()
            try:
                deadline = start + 25
                while time.monotonic() < deadline:
                    if proc.poll() is not None:
                        out, err = proc.communicate(timeout=2)
                        self.fail(
                            "klanker serve exited before readiness: "
                            f"rc={proc.returncode}\nstdout={out[-2000:]}\nstderr={err[-4000:]}"
                        )
                    try:
                        with urllib.request.urlopen(health_url, timeout=0.5) as resp:
                            payload = json.loads(resp.read().decode("utf-8"))
                    except Exception:
                        time.sleep(0.05)
                        continue
                    now_ms = (time.monotonic() - start) * 1000
                    if first_payload is None:
                        first_payload = payload
                        first_health_ms = now_ms
                    if payload.get("ready") is True:
                        ready_payload = payload
                        ready_ms = now_ms
                        break
                    time.sleep(0.05)

                self.assertIsNotNone(first_payload, "/health never answered")
                self.assertLess(first_health_ms or 999999, 8000, "/health bind was not early")
                self.assertIn("ready", first_payload or {})
                self.assertIn("status", first_payload or {})
                self.assertIsNotNone(ready_payload, "serve never reached ready=true")
                self.assertEqual((ready_payload or {}).get("status"), "ready")
                self.assertLess(ready_ms or 999999, 25000)
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait(timeout=5)
                if proc.stdout is not None:
                    proc.stdout.close()
                if proc.stderr is not None:
                    proc.stderr.close()


if __name__ == "__main__":
    unittest.main()

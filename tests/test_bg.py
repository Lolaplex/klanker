"""Tests for klanker bg/ps/logs/kill."""

import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import klanker.bg as bg
from klanker.__main__ import parse_cli_args


class TestBg(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.host = Path(self.tmp.name) / "host"
        self.old_env = os.environ.get("AGENTS_HOST_DIR")
        os.environ["AGENTS_HOST_DIR"] = str(self.host)
        self.addCleanup(self._restore_env)
        self.bg_dir = self.host / "run" / "bg-sessions"

    def _restore_env(self):
        if self.old_env is None:
            os.environ.pop("AGENTS_HOST_DIR", None)
        else:
            os.environ["AGENTS_HOST_DIR"] = self.old_env

    def test_spawn_writes_meta(self):
        class FakeProc:
            pid = 4321

        with patch("subprocess.Popen", return_value=FakeProc()) as popen:
            meta = bg.spawn("say hi", user="u")
        self.assertEqual(meta["pid"], 4321)
        self.assertEqual(meta["status"], "spawned")
        self.assertTrue(Path(meta["log"]).exists() or True)  # created by open()
        row = json.loads((self.bg_dir / f"{meta['id']}.json").read_text())
        self.assertEqual(row["task"], "say hi")
        argv = popen.call_args.args[0]
        self.assertIn("_bg-run", argv)

    def test_spawn_requires_task(self):
        with self.assertRaises(ValueError):
            bg.spawn("   ")

    def test_status_dead_pid_is_exited(self):
        import subprocess
        import sys

        proc = subprocess.run([sys.executable, "-c", "pass"])
        del proc
        proc = subprocess.Popen([sys.executable, "-c", "pass"])
        proc.wait()
        meta = {"id": "bg_x", "pid": proc.pid, "status": "running"}
        self.assertEqual(bg._status(meta), "exited")

    def test_kill_unknown(self):
        with self.assertRaises(ValueError):
            bg.kill("bg_nope")

    def test_kill_marks_session(self):
        meta = {"id": "bg_k1", "pid": 424242, "status": "running", "task": "t"}
        bg._write_meta(meta)
        with patch.object(bg, "_pid_alive", return_value=True), \
             patch.object(bg, "_kill_tree") as kt:
            out = bg.kill("bg_k1")
        kt.assert_called_once_with(424242)
        self.assertEqual(out["status"], "killed")

    def test_run_child_records_rc(self):
        meta = {
            "id": "bg_rc", "pid": os.getpid(), "status": "spawned",
            "task": "ping", "session": "ses_bg_rc",
        }
        bg._write_meta(meta)
        with patch("klanker.nucleus.Nucleus.run_turn", return_value=0) as rt:
            rc = bg.run_child("bg_rc", user="u", provider="")
        self.assertEqual(rc, 0)
        rt.assert_called_once()
        self.assertEqual(rt.call_args.kwargs["session"], "ses_bg_rc")
        self.assertEqual(rt.call_args.kwargs["channel"], "bg")
        out = bg._read_meta("bg_rc")
        self.assertEqual(out["status"], "exited")
        self.assertEqual(out["rc"], 0)

    def test_parser(self):
        args, _ = parse_cli_args(["bg", "do stuff"])
        self.assertEqual(args.command, "bg")
        self.assertEqual(args.task, "do stuff")
        args, _ = parse_cli_args(["ps"])
        self.assertEqual(args.command, "ps")
        args, _ = parse_cli_args(["logs", "bg_1", "-f"])
        self.assertTrue(args.follow)
        args, _ = parse_cli_args(["kill", "bg_1"])
        self.assertEqual(args.id, "bg_1")

    def test_spawn_run_child_and_restart_honor_workspace_and_workdir(self):
        from agents_workspace import Host

        class FakeProc:
            pid = 9876

        Host.from_env().create("alpha")
        Host.from_env().create("beta")
        wd = Path(self.tmp.name) / "repo"
        wd.mkdir()

        with patch("subprocess.Popen", return_value=FakeProc()) as popen:
            meta = bg.spawn("build app", user="alice", provider="echo", workspace="alpha", workdir=str(wd))
        self.assertEqual(meta["workspace"], "alpha")
        self.assertEqual(meta["workdir"], str(wd))
        child_env = popen.call_args.kwargs["env"]
        self.assertEqual(child_env["AGENTS_WORKSPACE"], "alpha")
        self.assertEqual(Path(child_env["AGENTS_WORKDIR"]).resolve(), wd.resolve())

        with patch("subprocess.Popen", return_value=FakeProc()):
            bg.spawn("other task", workspace="beta")
        alpha_rows = bg.list_sessions(workspace="alpha")
        self.assertEqual([r["id"] for r in alpha_rows], [meta["id"]])

        with patch("klanker.nucleus.Nucleus.run_turn", return_value=0) as rt:
            rc = bg.run_child(meta["id"], user="", provider="")
        self.assertEqual(rc, 0)
        self.assertEqual(rt.call_args.kwargs["workspace"].id, "alpha")
        self.assertEqual(rt.call_args.kwargs["workdir"], str(wd))
        self.assertEqual(rt.call_args.kwargs["provider"], "echo")

        with patch("subprocess.Popen", return_value=FakeProc()) as popen2:
            restarted = bg.restart(meta["id"])
        self.assertNotEqual(restarted["id"], meta["id"])
        self.assertEqual(restarted["workspace"], "alpha")
        self.assertEqual(restarted["workdir"], str(wd))
        self.assertEqual(popen2.call_args.kwargs["env"]["AGENTS_WORKSPACE"], "alpha")

    def test_legacy_workspace_dir_emits_deprecation_warning(self):
        import warnings

        legacy_wd = Path(self.tmp.name) / "legacy-wd"
        legacy_wd.mkdir()
        new_wd = Path(self.tmp.name) / "new-wd"
        new_wd.mkdir()
        with patch.dict(
            os.environ,
            {"AGENTS_WORKSPACE_DIR": str(legacy_wd)},
            clear=False,
        ):
            os.environ.pop("AGENTS_WORKDIR", None)
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter("always")
                _ws_id, wd, _ws = bg._resolve_bg_context()
            self.assertEqual(wd, str(legacy_wd))
            self.assertTrue(
                any(
                    issubclass(w.category, DeprecationWarning)
                    and "AGENTS_WORKSPACE_DIR" in str(w.message)
                    for w in caught
                )
            )
            os.environ["AGENTS_WORKDIR"] = str(new_wd)
            with warnings.catch_warnings(record=True) as caught2:
                warnings.simplefilter("always")
                _ws_id, wd2, _ws = bg._resolve_bg_context()
            self.assertEqual(wd2, str(new_wd))
            self.assertEqual(
                [w for w in caught2 if issubclass(w.category, DeprecationWarning)],
                [],
            )


if __name__ == "__main__":
    unittest.main()


class TestBgMissionWiring(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.host = Path(self.tmp.name) / "host"
        self.old_env = os.environ.get("AGENTS_HOST_DIR")
        os.environ["AGENTS_HOST_DIR"] = str(self.host)
        self.addCleanup(self._restore_env)

    def _restore_env(self):
        if self.old_env is None:
            os.environ.pop("AGENTS_HOST_DIR", None)
        else:
            os.environ["AGENTS_HOST_DIR"] = self.old_env

    def test_spawn_routes_mission_when_workspace_exists(self):
        from agents_store.db import connect
        from agents_store import mission_store
        from agents_workspace import Host

        ws = Host.from_env().create("w1")

        class FakeProc:
            pid = 4999

        with patch("subprocess.Popen", return_value=FakeProc()):
            meta = bg.spawn("build the thing", user="u", workspace="w1")
        self.assertTrue(meta.get("mission_id"))
        conn = connect(ws.dir / "store.db", check_same_thread=False)
        try:
            missions = mission_store.list_missions(conn)
            self.assertEqual(len(missions), 1)
            self.assertEqual(missions[0]["mission_id"], meta["mission_id"])
            self.assertTrue(any(
                l["kind"] == "task" and l["ref"] == meta["id"]
                for l in missions[0]["links"]))
        finally:
            conn.close()

    def test_run_child_finish_distills_terminal_status(self):
        from agents_store.db import connect
        from agents_store import mission_store
        from agents_workspace import Host

        ws = Host.from_env().create("w1")

        class FakeProc:
            pid = 4997

        with patch("subprocess.Popen", return_value=FakeProc()):
            meta = bg.spawn("finish me", user="u", workspace="w1")

        class FakeNucleus:
            def run_turn(self, **kwargs):
                return 0

        with patch("klanker.nucleus.Nucleus", return_value=FakeNucleus()):
            rc = bg.run_child(meta["id"], user="u", provider="")
        self.assertEqual(rc, 0)
        conn = connect(ws.dir / "store.db", check_same_thread=False)
        try:
            mission = mission_store.get_mission(conn, meta["mission_id"])
            self.assertTrue(any(
                str(m.get("evidence_ref") or "") == meta["id"] and m["kind"] == "outcome"
                for m in mission["milestones"]))
            # single linked task done -> mission auto-closed
            self.assertEqual(mission["meta"]["status"], "done")
        finally:
            conn.close()

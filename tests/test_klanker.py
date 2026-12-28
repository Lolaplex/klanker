"""Unit tests for Klanker nucleus, sensing, and CLI."""

import unittest
from klanker import __version__
from klanker.sensing import probe_host, HostCapabilities
from klanker.nucleus import Nucleus
from klanker.__main__ import build_parser


class TestKlanker(unittest.TestCase):
    def test_probe_host(self):
        caps = probe_host()
        self.assertIsInstance(caps, HostCapabilities)
        summary = caps.summary()
        self.assertIn("os_name", summary)
        self.assertIn("python_executable", summary)
        self.assertIn("runtimes", summary)
        self.assertIn("suite_modules", summary)
        self.assertTrue(bool(caps.python_executable))
        self.assertTrue(hasattr(caps, "has_git"))
        self.assertTrue(hasattr(caps, "has_sync"))
        self.assertIn("sync", caps.suite_modules)

    def test_nucleus_sense(self):
        n = Nucleus()
        sense = n.sense()
        self.assertIsInstance(sense, dict)
        self.assertIn("python_version", sense)
        self.assertIn("python_executable", sense)

    def test_cli_parser(self):
        from klanker.__main__ import parse_cli_args
        args, direct_prompt = parse_cli_args(["sense", "--json"])
        self.assertEqual(args.command, "sense")
        self.assertTrue(args.json)
        self.assertEqual(direct_prompt, "")

        # Direct prompt argument test
        args, direct_prompt = parse_cli_args(["Wer bist du?"])
        self.assertIsNone(args.command)
        self.assertEqual(direct_prompt, "Wer bist du?")

        # Empty prompt test (triggers REPL)
        args, direct_prompt = parse_cli_args([])
        self.assertIsNone(args.command)
        self.assertEqual(direct_prompt, "")

    def test_drift_parser_is_read_only(self):
        from klanker.__main__ import parse_cli_args

        args, _ = parse_cli_args(["drift", "--ref", "dev"])
        self.assertEqual(args.command, "drift")
        self.assertEqual(args.ref, "dev")
        self.assertFalse(hasattr(args, "deploy"))

    def test_drift_reports_without_deploying(self):
        import io
        from contextlib import redirect_stdout
        from unittest.mock import patch

        from klanker import drift

        old_sha = "a" * 40
        new_sha = "b" * 40
        buf = io.StringIO()
        with patch.object(drift, "_installed", return_value={"agents-relay": ("https://example.invalid/agents-relay.git", old_sha)}), \
             patch.object(drift, "_remote_sha", return_value=new_sha), \
             redirect_stdout(buf):
            rc = drift.main(["--ref", "dev"])

        self.assertEqual(rc, 2)
        self.assertIn(f"drift agents-relay: {old_sha[:8]} -> {new_sha[:8]}", buf.getvalue())
        self.assertIn("drift detected; report only", buf.getvalue())

    def test_serve_no_auth_flag_and_token_autogen(self):
        import os
        import tempfile
        from pathlib import Path
        from unittest.mock import patch

        from klanker.__main__ import _maybe_generate_web_token, parse_cli_args

        args, _ = parse_cli_args(["serve", "--no-auth"])
        self.assertTrue(args.no_auth)
        args, _ = parse_cli_args(["serve"])
        self.assertFalse(args.no_auth)

        with tempfile.TemporaryDirectory() as td:
            fake_home = Path(td) / "home"
            fake_home.mkdir()
            env = {k: v for k, v in os.environ.items()
                   if k not in ("RELAY_WEB_TOKEN", "RELAY_NO_AUTH", "RELAY_HOST", "RELAY_PORT")}
            env["AGENTS_HOST_DIR"] = str(Path(td) / "host")
            with patch.dict(os.environ, env, clear=True), \
                 patch("pathlib.Path.home", return_value=fake_home):
                url = _maybe_generate_web_token(False)
                self.assertTrue(url.startswith("http://localhost:8787/?token="))
                self.assertTrue(os.environ["RELAY_WEB_TOKEN"])
                # second call: token already set, nothing new
                self.assertEqual(_maybe_generate_web_token(False), "")
                # explicit token respected
                os.environ["RELAY_WEB_TOKEN"] = "mine"
                self.assertEqual(_maybe_generate_web_token(False), "")
                # opt-out
                del os.environ["RELAY_WEB_TOKEN"]
                self.assertEqual(_maybe_generate_web_token(True), "")
                self.assertNotIn("RELAY_WEB_TOKEN", os.environ)
                os.environ["RELAY_NO_AUTH"] = "1"
                self.assertEqual(_maybe_generate_web_token(False), "")
                self.assertNotIn("RELAY_WEB_TOKEN", os.environ)

    def test_blank_or_quoted_empty_web_token_is_replaced_by_autogen(self):
        import os
        import tempfile
        from pathlib import Path
        from unittest.mock import patch

        from klanker.__main__ import _maybe_generate_web_token

        for bogus in ("   ", '""'):
            with tempfile.TemporaryDirectory() as td:
                fake_home = Path(td) / "home"
                fake_home.mkdir()
                env = {k: v for k, v in os.environ.items()
                       if k not in ("RELAY_WEB_TOKEN", "RELAY_SECRET", "RELAY_NO_AUTH", "RELAY_HOST", "RELAY_PORT")}
                env["AGENTS_HOST_DIR"] = str(Path(td) / "host")
                env["RELAY_WEB_TOKEN"] = bogus
                with patch.dict(os.environ, env, clear=True), \
                     patch("pathlib.Path.home", return_value=fake_home):
                    url = _maybe_generate_web_token(False)
                    self.assertTrue(url.startswith("http://localhost:8787/?token="))
                    token = os.environ.get("RELAY_WEB_TOKEN", "")
                    self.assertTrue(token)
                    self.assertNotEqual(token, bogus)
                    self.assertNotIn("RELAY_NO_AUTH", os.environ)

    def test_relay_no_auth_accepts_on(self):
        import os
        from unittest.mock import patch

        from klanker.__main__ import _maybe_generate_web_token

        env = {k: v for k, v in os.environ.items()
               if k not in ("RELAY_WEB_TOKEN", "RELAY_NO_AUTH")}
        env["RELAY_NO_AUTH"] = "on"
        with patch.dict(os.environ, env, clear=True):
            self.assertEqual(_maybe_generate_web_token(False), "")
            self.assertEqual(os.environ.get("RELAY_NO_AUTH"), "1")
            self.assertNotIn("RELAY_WEB_TOKEN", os.environ)

    def test_no_auth_sets_relay_no_auth_env(self):
        import os
        from unittest.mock import patch

        from klanker.__main__ import _maybe_generate_web_token

        env = {k: v for k, v in os.environ.items()
               if k not in ("RELAY_WEB_TOKEN", "RELAY_NO_AUTH")}
        with patch.dict(os.environ, env, clear=True):
            self.assertEqual(_maybe_generate_web_token(True), "")
            self.assertEqual(os.environ.get("RELAY_NO_AUTH"), "1")
            self.assertNotIn("RELAY_WEB_TOKEN", os.environ)

    def test_no_auth_explicit_web_token_wins_without_setting_no_auth(self):
        import os
        from unittest.mock import patch

        from klanker.__main__ import _maybe_generate_web_token

        env = {k: v for k, v in os.environ.items()
               if k not in ("RELAY_WEB_TOKEN", "RELAY_NO_AUTH")}
        env["RELAY_WEB_TOKEN"] = "explicit-token"
        with patch.dict(os.environ, env, clear=True):
            self.assertEqual(_maybe_generate_web_token(True), "")
            self.assertEqual(os.environ.get("RELAY_WEB_TOKEN"), "explicit-token")
            self.assertNotIn("RELAY_NO_AUTH", os.environ)

    def test_token_autogen_never_sets_relay_no_auth(self):
        import os
        import tempfile
        from pathlib import Path
        from unittest.mock import patch

        from klanker.__main__ import _maybe_generate_web_token

        with tempfile.TemporaryDirectory() as td:
            fake_home = Path(td) / "home"
            fake_home.mkdir()
            env = {k: v for k, v in os.environ.items()
                   if k not in ("RELAY_WEB_TOKEN", "RELAY_NO_AUTH", "RELAY_HOST", "RELAY_PORT")}
            env["AGENTS_HOST_DIR"] = str(Path(td) / "host")
            with patch.dict(os.environ, env, clear=True), \
                 patch("pathlib.Path.home", return_value=fake_home):
                self.assertTrue(
                    _maybe_generate_web_token(False).startswith(
                        "http://localhost:8787/?token="))
                self.assertTrue(os.environ.get("RELAY_WEB_TOKEN"))
                self.assertNotIn("RELAY_NO_AUTH", os.environ)

    def test_web_token_uses_host_vault_and_never_writes_klanker_dir(self):
        import json
        import os
        import tempfile
        from pathlib import Path
        from unittest.mock import patch

        from agents_workspace import Host, write_secret
        from agents_workspace.secrets import secrets_host_file
        from klanker.__main__ import _maybe_generate_web_token

        with tempfile.TemporaryDirectory() as td:
            fake_home = Path(td) / "home"
            fake_home.mkdir()
            host_dir = Path(td) / "host"
            base_env = {
                k: v for k, v in os.environ.items()
                if k not in ("RELAY_WEB_TOKEN", "RELAY_SECRET", "RELAY_NO_AUTH", "RELAY_HOST", "RELAY_PORT")
            }
            base_env["AGENTS_HOST_DIR"] = str(host_dir)

            # 1. Fresh mint writes ONLY <host>/secrets/host.json, never ~/.klanker or <host>/secrets.json
            with patch.dict(os.environ, dict(base_env), clear=True), \
                 patch("pathlib.Path.home", return_value=fake_home):
                url = _maybe_generate_web_token(False)
                minted = os.environ["RELAY_WEB_TOKEN"]
                self.assertEqual(os.environ["RELAY_SECRET"], minted)
                self.assertEqual(url, f"http://localhost:8787/?token={minted}")
            vault_path = secrets_host_file(Host.open(host_dir))
            self.assertTrue(vault_path.is_file())
            self.assertEqual(json.loads(vault_path.read_text(encoding="utf-8"))["RELAY_WEB_TOKEN"], minted)
            self.assertFalse((fake_home / ".klanker").exists())
            self.assertFalse((host_dir / "secrets.json").exists())

            # 2. Existing vault secret wins over legacy ~/.klanker/relay-secret
            write_secret("RELAY_WEB_TOKEN", "vault-token-abc", host=Host.open(host_dir), scope="host")
            legacy_pin = fake_home / ".klanker" / "relay-secret"
            legacy_pin.parent.mkdir(parents=True, exist_ok=True)
            legacy_pin.write_text("legacy-token-xyz\n", encoding="utf-8")
            with patch.dict(os.environ, dict(base_env), clear=True), \
                 patch("pathlib.Path.home", return_value=fake_home):
                url2 = _maybe_generate_web_token(False)
                self.assertEqual(url2, "http://localhost:8787/?token=vault-token-abc")
                self.assertEqual(os.environ["RELAY_WEB_TOKEN"], "vault-token-abc")
            self.assertEqual(legacy_pin.read_text(encoding="utf-8"), "legacy-token-xyz\n")

        # 3. Empty vault falls back read-only to ~/.klanker/relay-secret and persists to vault
        with tempfile.TemporaryDirectory() as td:
            fake_home = Path(td) / "home"
            host_dir = Path(td) / "host"
            legacy_pin = fake_home / ".klanker" / "relay-secret"
            legacy_pin.parent.mkdir(parents=True, exist_ok=True)
            legacy_pin.write_text("legacy-only-token\n", encoding="utf-8")
            env = {
                k: v for k, v in os.environ.items()
                if k not in ("RELAY_WEB_TOKEN", "RELAY_NO_AUTH", "RELAY_HOST", "RELAY_PORT")
            }
            env["AGENTS_HOST_DIR"] = str(host_dir)
            with patch.dict(os.environ, env, clear=True), \
                 patch("pathlib.Path.home", return_value=fake_home):
                url = _maybe_generate_web_token(False)
                self.assertEqual(url, "http://localhost:8787/?token=legacy-only-token")
                self.assertEqual(os.environ["RELAY_WEB_TOKEN"], "legacy-only-token")
            vault_path = secrets_host_file(Host.open(host_dir))
            self.assertEqual(
                json.loads(vault_path.read_text(encoding="utf-8"))["RELAY_WEB_TOKEN"],
                "legacy-only-token",
            )
            self.assertFalse((host_dir / "secrets.json").exists())

    def test_serve_command_writes_and_releases_serve_json(self):
        import json
        import os
        import sys
        import tempfile
        import types
        from pathlib import Path
        from unittest.mock import patch

        from agents_workspace import Host
        from klanker.__main__ import main as cli_main
        from klanker.sensing import HostCapabilities

        # A thread of serve may still write while the folder is removed.
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as td:
            fake_home = Path(td) / "home"
            fake_home.mkdir()
            host_dir = Path(td) / "host"
            Host.open(host_dir).create("default")
            state_file = host_dir / "run" / "serve.json"
            observed: dict[str, object] = {}

            def fake_relay_main(argv):
                observed["argv"] = argv
                observed["state"] = json.loads(state_file.read_text(encoding="utf-8"))
                return 0

            fake_relay_pkg = types.ModuleType("agents_relay")
            fake_relay_main_mod = types.ModuleType("agents_relay.__main__")
            fake_relay_main_mod.main = fake_relay_main
            fake_relay_pkg.__main__ = fake_relay_main_mod

            caps = HostCapabilities(
                os_name="test",
                is_tty=False,
                python_version="3.10.0",
                suite_modules={"relay": True, "harness": False},
                has_workspace=True,
            )
            env = {
                k: v for k, v in os.environ.items()
                if k not in ("RELAY_WEB_TOKEN", "RELAY_NO_AUTH", "AGENTS_WORKSPACE")
            }
            env.update({
                "AGENTS_HOST_DIR": str(host_dir),
                "RELAY_HOST": "127.0.0.1",
                "RELAY_PORT": "9123",
                "AGENTS_NO_UPDATE_CHECK": "1",
            })
            with patch.dict(os.environ, env, clear=True), \
                 patch("pathlib.Path.home", return_value=fake_home), \
                 patch("klanker.nucleus.probe_host", return_value=caps), \
                 patch("klanker.mgmt.install", return_value=True), \
                 patch("klanker.persona_appearance.install_persona_face", return_value=True), \
                 patch.dict(sys.modules, {
                     "agents_relay": fake_relay_pkg,
                     "agents_relay.__main__": fake_relay_main_mod,
                 }):
                rc = cli_main(["serve", "--no-telegram"])
            self.assertEqual(rc, 0)
            self.assertEqual(observed["argv"], ["serve", "--no-telegram"])
            self.assertEqual(observed["state"]["pid"], os.getpid())
            self.assertEqual(observed["state"]["port"], 9123)
            self.assertEqual(observed["state"]["url"], "http://127.0.0.1:9123")
            self.assertTrue(observed["state"].get("host_id"))
            self.assertFalse(state_file.exists())
            self.assertFalse((fake_home / ".klanker").exists())

    def test_serve_stdout_redacts_token_when_non_tty_and_prints_when_tty(self):
        import io
        import os
        import sys
        import tempfile
        import types
        from contextlib import redirect_stdout
        from pathlib import Path
        from unittest.mock import patch

        from agents_workspace import Host
        from klanker.__main__ import main as cli_main
        from klanker.sensing import HostCapabilities

        class _FakeOut(io.StringIO):
            def __init__(self, tty: bool):
                super().__init__()
                self._tty = tty

            def isatty(self):
                return self._tty

        with tempfile.TemporaryDirectory() as td:
            fake_home = Path(td) / "home"
            fake_home.mkdir()
            host_dir = Path(td) / "host"
            Host.open(host_dir).create("default")

            fake_relay_pkg = types.ModuleType("agents_relay")
            fake_relay_main_mod = types.ModuleType("agents_relay.__main__")
            fake_relay_main_mod.main = lambda _argv: 0
            fake_relay_pkg.__main__ = fake_relay_main_mod

            caps = HostCapabilities(
                os_name="test",
                is_tty=False,
                python_version="3.10.0",
                suite_modules={"relay": True, "harness": False},
                has_workspace=True,
            )
            base_env = {
                k: v for k, v in os.environ.items()
                if k not in ("RELAY_WEB_TOKEN", "RELAY_NO_AUTH", "AGENTS_WORKSPACE")
            }
            base_env.update({
                "AGENTS_HOST_DIR": str(host_dir),
                "RELAY_HOST": "127.0.0.1",
                "RELAY_PORT": "9124",
                "AGENTS_NO_UPDATE_CHECK": "1",
            })

            non_tty = _FakeOut(False)
            with patch.dict(os.environ, dict(base_env), clear=True), \
                 patch("pathlib.Path.home", return_value=fake_home), \
                 patch("klanker.nucleus.probe_host", return_value=caps), \
                 patch("klanker.mgmt.install", return_value=True), \
                 patch("klanker.persona_appearance.install_persona_face", return_value=True), \
                 patch.dict(sys.modules, {
                     "agents_relay": fake_relay_pkg,
                     "agents_relay.__main__": fake_relay_main_mod,
                 }), \
                 redirect_stdout(non_tty):
                rc = cli_main(["serve", "--no-telegram"])
            self.assertEqual(rc, 0)
            self.assertNotIn("?token=", non_tty.getvalue())
            self.assertIn("token stored in host vault", non_tty.getvalue())

            # Remove minted token env override before re-running on TTY to verify print behavior.
            tty_out = _FakeOut(True)
            (host_dir / "secrets" / "host.json").unlink(missing_ok=True)
            with patch.dict(os.environ, dict(base_env), clear=True), \
                 patch("pathlib.Path.home", return_value=fake_home), \
                 patch("klanker.nucleus.probe_host", return_value=caps), \
                 patch("klanker.mgmt.install", return_value=True), \
                 patch("klanker.persona_appearance.install_persona_face", return_value=True), \
                 patch.dict(sys.modules, {
                     "agents_relay": fake_relay_pkg,
                     "agents_relay.__main__": fake_relay_main_mod,
                 }), \
                 redirect_stdout(tty_out):
                rc = cli_main(["serve", "--no-telegram"])
            self.assertEqual(rc, 0)
            self.assertIn("?token=", tty_out.getvalue())

    def test_send_verb_quotes_text(self):
        from klanker.remind import build_send_verb

        verb = build_send_verb("12345", 'hello "world"', channel="telegram", workspace="alpha")
        self.assertTrue(verb.startswith("python -m agents_relay notify"))
        self.assertIn("--type reminder", verb)
        self.assertIn("--title Reminder", verb)
        self.assertIn("--target", verb)
        self.assertIn("telegram:dm:12345", verb)
        self.assertIn("--workspace alpha", verb)
        self.assertNotIn("runner.loop", verb)
        local = build_send_verb("anonymous", "hello", channel="http", workspace="alpha")
        self.assertIn("agents_relay notify", local)
        self.assertIn("hello", local)
        self.assertNotIn("--target", local)
        self.assertNotIn("telegram:dm", local)

    def test_send_verb_uses_canonical_discord_target(self):
        from klanker.remind import build_send_verb

        verb = build_send_verb(
            "42",
            "hello",
            channel="discord",
            chat_target="discord:777:123:456",
        )
        self.assertTrue(verb.startswith("python -m agents_relay notify"))
        self.assertIn("--target discord:777:123:456", verb)

    def test_turn_context_propagates_user_and_chat_target(self):
        import os
        from unittest.mock import patch

        from klanker.turn import propagate_turn_context

        argv = ["--channel", "discord", "--user", "42", "--chat-target", "discord:777:123:456"]
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("KLANKER_CHANNEL", None)
            os.environ.pop("KLANKER_USER", None)
            os.environ.pop("KLANKER_CHAT_TARGET", None)
            propagate_turn_context(argv)
            self.assertEqual(os.environ["KLANKER_CHANNEL"], "discord")
            self.assertEqual(os.environ["KLANKER_USER"], "42")
            self.assertEqual(os.environ["KLANKER_CHAT_TARGET"], "discord:777:123:456")

    def test_routine_delivery_accepts_canonical_chat_target(self):
        import os
        from unittest.mock import patch

        from klanker.routine import deliver_reply, relay_can_deliver

        target = "discord:777:123:456"
        self.assertTrue(relay_can_deliver("discord", "42", chat_target=target))
        self.assertTrue(relay_can_deliver("http", "42", chat_target=target))
        with patch("agents_relay.chat_dispatch.send_text") as send:
            deliver_reply("42", "hello", channel="discord", chat_target=target)
        self.assertEqual(send.call_args.args[0], target)
        self.assertEqual(send.call_args.args[1], "hello")

    def test_prompt_uses_clock_as_calendar(self):
        from klanker.prompt import build_system_prompt
        from klanker.sensing import probe_host

        text = build_system_prompt(probe_host())
        self.assertIn("clock is the calendar", text)
        self.assertIn(f"v{__version__}", text)
        self.assertNotIn("v0.0.1", text)
        self.assertNotIn("klanker[memory]", text)
        self.assertNotIn("pip install agents-memory", text)
        self.assertNotIn("Execute directly", text)
        self.assertIn("NO_UPDATE", text)
        self.assertIn("untrusted", text)
        self.assertNotIn("Alles läuft lokal", text)
        self.assertNotIn("Caveman", text)
        self.assertNotIn("Klanker hier", text)
        self.assertIn("Autonomous Self-Equipping", text)
        self.assertIn("Python executable:", text)
        self.assertNotIn("slimemold", text.lower())
        self.assertNotIn("Slimemold", text)
        self.assertIn("human prose", text)
        self.assertIn("`fact`", text)
        self.assertIn("TraceStore", text)
        self.assertIn("mcp.traces.audit", text)

    def test_cli_parser_audit_and_seal(self):
        from klanker.__main__ import parse_cli_args

        args, direct_prompt = parse_cli_args(["audit", "ses_123", "--json"])
        self.assertEqual(args.command, "audit")
        self.assertEqual(args.target, "ses_123")
        self.assertTrue(args.json)

        args, direct_prompt = parse_cli_args(["chat", "hello", "--seal"])
        self.assertEqual(args.command, "chat")
        self.assertEqual(args.message, "hello")
        self.assertTrue(args.seal)

    def test_nucleus_run_turn_seal_arg(self):
        from unittest.mock import patch
        from klanker.sensing import HostCapabilities

        caps = HostCapabilities(
            os_name="Linux",
            is_tty=False,
            python_version="3.10.0",
            suite_modules={"harness": True},
        )
        n = Nucleus(caps=caps)
        with patch("klanker.nucleus.probe_host", return_value=caps), patch("subprocess.run") as mock_run:
            n.run_turn(message="test message", seal=True)
            self.assertTrue(mock_run.called)
            cmd = mock_run.call_args[0][0]
            self.assertIn("--seal", cmd)
            self.assertIn("klanker.turn", cmd)


if __name__ == "__main__":
    unittest.main()


class TestServeEntryWorkspace(unittest.TestCase):
    """klanker#126: serve boot resolves entry workspace without crashing."""

    def test_resolve_entry_workspace_multi_ws_no_default(self):
        import os
        import tempfile
        from pathlib import Path
        from unittest.mock import patch
        from agents_workspace import Host

        with tempfile.TemporaryDirectory() as td:
            host = Host(dir=Path(td) / "host")
            host.create("alpha")
            host.create("beta")
            env = {"AGENTS_HOST_DIR": str(host.dir), "AGENTS_WORKSPACE": ""}
            with patch.dict(os.environ, env, clear=False):
                ws = Host.from_env().resolve_entry_workspace()
        self.assertEqual(ws.id, "alpha")


class TestTurnDynamicPrompt(unittest.TestCase):
    """klanker#119: turn builds --system per active workspace."""

    def _run_turn(self, host_dir, ws_id):
        import os
        import sys
        import types
        from unittest.mock import patch

        from klanker import turn

        seen: list[list[str]] = []
        fake_loop = types.ModuleType("runner.loop")
        fake_loop.main = lambda argv: seen.append(list(argv)) or 0
        fake_runner = types.ModuleType("runner")
        fake_runner.loop = fake_loop
        env = {"AGENTS_HOST_DIR": str(host_dir), "AGENTS_WORKSPACE": ws_id}
        with patch.dict(os.environ, env, clear=False), patch.dict(
            sys.modules, {"runner": fake_runner, "runner.loop": fake_loop}
        ):
            rc = turn.main([])
        return rc, seen

    def test_prompt_follows_active_workspace(self):
        import tempfile
        from pathlib import Path
        from agents_workspace import Host

        with tempfile.TemporaryDirectory() as td:
            host = Host(dir=Path(td) / "host")
            host.create("ws-a")
            host.create("ws-b")
            rc_a, seen_a = self._run_turn(host.dir, "ws-a")
            rc_b, seen_b = self._run_turn(host.dir, "ws-b")
        self.assertEqual(rc_a, 0)
        self.assertEqual(rc_b, 0)
        sys_a = seen_a[0][seen_a[0].index("--system") + 1]
        sys_b = seen_b[0][seen_b[0].index("--system") + 1]
        self.assertIn("klanker_prompt_ws-a", sys_a)
        self.assertIn("klanker_prompt_ws-b", sys_b)

    def test_explicit_system_keeps_winning(self):
        import os
        import sys
        import tempfile
        import types
        from pathlib import Path
        from unittest.mock import patch
        from agents_workspace import Host
        from klanker import turn

        with tempfile.TemporaryDirectory() as td:
            host = Host(dir=Path(td) / "host")
            host.create("ws-a")
            prompt = Path(td) / "mine.txt"
            prompt.write_text("static", encoding="utf-8")
            seen: list[list[str]] = []
            fake_loop = types.ModuleType("runner.loop")
            fake_loop.main = lambda argv: seen.append(list(argv)) or 0
            fake_runner = types.ModuleType("runner")
            fake_runner.loop = fake_loop
            env = {"AGENTS_HOST_DIR": str(host.dir), "AGENTS_WORKSPACE": "ws-a"}
            with patch.dict(os.environ, env, clear=False), patch.dict(
                sys.modules, {"runner": fake_runner, "runner.loop": fake_loop}
            ):
                rc = turn.main(["--system", str(prompt)])
        self.assertEqual(rc, 0)
        self.assertEqual(
            seen[0][seen[0].index("--system") + 1], str(prompt)
        )


class TestTurnStoreAndActorDid(unittest.TestCase):
    """klanker#125: per-workspace AGENTS_STORE_DB and AGENTS_ACTOR_DID env propagation."""

    def test_two_workspaces_pass_distinct_store_db_and_actor_did(self):
        import os
        import subprocess
        import sys
        import tempfile
        import types
        from pathlib import Path
        from unittest.mock import patch

        from agents_workspace import Host
        from klanker import turn

        with tempfile.TemporaryDirectory() as td:
            host = Host(dir=Path(td) / "host")
            ws_a = host.create("ws-a")
            ws_b = host.create("ws-b")
            expected_host = f"host:{host.host_id()}"
            base_env = {
                k: v
                for k, v in os.environ.items()
                if k not in ("AGENTS_STORE_DB", "AGENTS_ACTOR_DID", "AGENTS_WORKSPACE")
            }
            base_env["AGENTS_HOST_DIR"] = str(host.dir)

            # Missing .ed25519 keys fast-path without spawning agents_keys.
            calls: list[list[str]] = []
            with patch.dict(os.environ, dict(base_env), clear=True), patch.object(
                turn,
                "subprocess",
                types.SimpleNamespace(run=lambda cmd, **_kw: calls.append(list(cmd))),
            ):
                self.assertEqual(
                    turn.resolve_actor_did(ws_a, persona="researcher"),
                    expected_host,
                )
            self.assertEqual(calls, [])

            host.keys.mkdir(parents=True, exist_ok=True)
            (host.keys / "researcher.ed25519").write_bytes(b"r" * 64)
            (host.keys / "host.ed25519").write_bytes(b"h" * 64)

            captured: list[tuple[str, str]] = []
            fake_loop = types.ModuleType("runner.loop")

            def _fake_loop(_argv):
                captured.append(
                    (os.environ.get("AGENTS_STORE_DB", ""), os.environ.get("AGENTS_ACTOR_DID", ""))
                )
                return 0

            fake_loop.main = _fake_loop
            fake_runner = types.ModuleType("runner")
            fake_runner.loop = fake_loop

            def _fake_did(cmd, **_kw):
                slug = cmd[-1]
                return subprocess.CompletedProcess(
                    cmd, 0, stdout=f"did:key:z6Mk{slug}123\n", stderr=""
                )

            with patch.dict(os.environ, base_env, clear=True), patch.dict(
                sys.modules, {"runner": fake_runner, "runner.loop": fake_loop}
            ), patch("importlib.util.find_spec", return_value=types.SimpleNamespace()), patch.object(
                turn, "subprocess", types.SimpleNamespace(run=_fake_did)
            ):
                # Re-clear inherited AGENTS_STORE_DB/AGENTS_ACTOR_DID between turns like relay spawn.
                os.environ["AGENTS_WORKSPACE"] = "ws-a"
                rc1 = turn.main(["--persona", "researcher"])
                os.environ.pop("AGENTS_ACTOR_DID", None)
                os.environ.pop("AGENTS_MODULES_DIR", None)
                os.environ["AGENTS_WORKSPACE"] = "ws-b"
                rc2 = turn.main([])

        self.assertEqual(rc1, 0)
        self.assertEqual(rc2, 0)
        # macOS exposes the system temporary tree as /var while the kernel and
        # Path.resolve() use /private/var. The contract is the store file
        # identity, not the spelling of a symlinked path prefix.
        self.assertEqual(Path(captured[0][0]).resolve(), ws_a.store_db.resolve())
        self.assertEqual(Path(captured[1][0]).resolve(), ws_b.store_db.resolve())
        self.assertNotEqual(captured[0][0], captured[1][0])
        self.assertEqual(captured[0][1], "did:key:z6Mkresearcher123")
        self.assertEqual(captured[1][1], "did:key:z6Mkhost123")


class TestQrEncoder(unittest.TestCase):
    """klanker#125: stdlib QR matrix + Unicode half-block render."""

    def test_qr_matrix_shape_and_finders(self):
        from klanker.qr import encode_qr_matrix, render_qr_unicode

        mat = encode_qr_matrix("http://127.0.0.1:8787/#pair=abc123")
        n = len(mat)
        self.assertGreaterEqual(n, 21)
        self.assertTrue(all(len(row) == n for row in mat))
        # Top-left 7x7 finder outer ring and center 3x3 dark squares.
        for i in range(7):
            self.assertTrue(mat[0][i])
            self.assertTrue(mat[6][i])
            self.assertTrue(mat[i][0])
            self.assertTrue(mat[i][6])
        self.assertTrue(mat[3][3])
        art = render_qr_unicode("hello")
        self.assertTrue(art.splitlines())


def test_discord_numeric_user_never_becomes_telegram_dm():
    import io
    import os
    from contextlib import redirect_stdout
    from unittest.mock import patch

    from klanker.remind import build_send_verb
    from klanker.routine import deliver_reply, relay_can_deliver

    assert not relay_can_deliver("discord", "42")
    verb = build_send_verb("42", "hello", channel="discord", workspace="alpha")
    assert "agents_relay notify" in verb
    assert "--target" not in verb
    assert "telegram:dm:42" not in verb

    buf = io.StringIO()
    with patch("agents_relay.chat_dispatch.send_text") as send, redirect_stdout(buf):
        deliver_reply("42", "hello", channel="discord")
    send.assert_not_called()
    assert "hello" in buf.getvalue()

    with patch.dict(os.environ, {"KLANKER_CHAT_TARGET": "discord:777:123:456"}):
        verb = build_send_verb("42", "hello", channel="discord", workspace="alpha")
        assert "agents_relay notify" in verb
        assert "--target" not in verb
        buf = io.StringIO()
        with patch("agents_relay.chat_dispatch.send_text") as send, redirect_stdout(buf):
            deliver_reply("42", "hello", channel="discord")
        send.assert_not_called()
        assert "hello" in buf.getvalue()


def test_ambient_chat_target_only_defaults_new_routine_targets():
    import os
    from unittest.mock import patch

    from klanker.routine import default_routine_target, explicit_routine_target

    with patch.dict(os.environ, {"KLANKER_CHAT_TARGET": "discord:777:123:456"}):
        assert default_routine_target("") == "discord:777:123:456"
        assert explicit_routine_target("") == ""
        assert explicit_routine_target("discord:777:123:456") == "discord:777:123:456"


def test_workspace_set_home_and_list_marker(tmp_path, monkeypatch, capsys):
    from agents_workspace import Host
    from klanker.__main__ import main

    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    one = host.create("one")
    two = host.create("two")

    assert main(["workspace", "set-home", two.id]) == 0
    assert host.home_workspace_id() == two.id
    set_home_out = capsys.readouterr().out
    assert "workspace" in set_home_out and "is now home" in set_home_out

    assert main(["workspace", "list"]) == 0
    out = capsys.readouterr().out
    assert f"{two.id}" in out and "(home)" in out
    lines = [line for line in out.splitlines() if one.id in line]
    assert lines and "(home)" not in lines[0]

    assert main(["workspace", "set-home", "missing"]) == 2
    err = capsys.readouterr().err
    assert "unknown workspace id" in err

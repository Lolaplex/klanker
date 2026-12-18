"""Wave-0 signed inter-persona A2A persona CLI contract."""
import contextlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from agents_keys.store import load, mint, sodium_secret_bytes
from agents_store.db import connect
from agents_workspace import Host

from klanker import __main__ as cli
from klanker.a2a_dispatch import dispatch_one
from klanker.a2a_ops import create_a2a_message
from klanker.a2a_store import _msg_envelope
from klanker.store_domains import ensure_domains


class A2ACli(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.env = {"AGENTS_HOST_DIR": str(Path(self._tmp.name) / "host")}
        self._env_patch = patch.dict(os.environ, self.env, clear=False)
        self._env_patch.start()
        self.ws = Host.from_env().create("demo")
        mint("device")

    def tearDown(self):
        self._env_patch.stop()
        self._tmp.cleanup()

    def capture(self, argv):
        out, err = io.StringIO(), io.StringIO()
        with patch.dict(os.environ, self.env, clear=False), \
             contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = cli.main(argv)
        return rc, out.getvalue(), err.getvalue()

    def conn(self):
        conn = connect(self.ws.dir / "store.db", check_same_thread=False)
        ensure_domains(conn)
        return conn

    def send(self, body="hello beta"):
        rc, out, err = self.capture([
            "persona", "send", "beta", *body.split(), "--workspace", "demo",
        ])
        self.assertEqual(rc, 0, err)
        self.assertIn("a2a msg-", out)
        mid = out.split()[1]
        self.assertTrue(mid.startswith("msg-"))
        return mid, out

    def test_send_signs_and_appends(self):
        mid, out = self.send()
        self.assertIn("-> beta", out)
        self.assertIn("[conv-", out)
        conn = self.conn()
        try:
            env = _msg_envelope(conn, mid)
            self.assertIsNotNone(env)
            self.assertEqual(env["payload"]["text"], "hello beta")
            self.assertEqual(env["to"]["persona"], "beta")
            self.assertTrue(str(env["auth"]["signer"]).startswith("did:key:"))
        finally:
            conn.close()

    def test_reply_and_threads_json(self):
        parent, _ = self.send("question for beta")
        rc, out, err = self.capture([
            "persona", "reply", parent, "answer", "for", "default",
            "--from", "beta", "--workspace", "demo",
        ])
        self.assertEqual(rc, 0, err)
        self.assertIn("reply-to " + parent, out)

        rc, out, err = self.capture(["persona", "threads", "--workspace", "demo", "--json"])
        self.assertEqual(rc, 0, err)
        rows = json.loads(out)
        self.assertEqual(len(rows), 1)
        thread = rows[0]
        self.assertEqual(thread["status"], "pending")
        self.assertEqual(thread["dead_letter_count"], 0)
        self.assertEqual(len(thread["messages"]), 2)
        self.assertEqual(thread["messages"][0]["message_id"], parent)
        self.assertEqual(thread["messages"][1]["parent_message_id"], parent)
        self.assertEqual(thread["messages"][1]["payload"]["text"], "answer for default")

    def test_dlq_lists_and_retries_dead_letter(self):
        conn = self.conn()
        try:
            made = create_a2a_message(conn, self.ws, to_persona="beta", body="retry this")
            env = made["envelope"]
            key, did, _path = load("device")
            secret = sodium_secret_bytes(key)

            def fail(*_args):
                raise RuntimeError("boom")

            out = dispatch_one(
                conn,
                env,
                executor=fail,
                claimer_device_id="dev-local",
                claimer_secret=secret,
                claimer_did=did,
                lease_ttl=30,
                max_attempts=1,
            )
            self.assertEqual(out["status"], "dead_letter")
        finally:
            conn.close()

        rc, out, err = self.capture(["persona", "dlq", "--workspace", "demo", "--json"])
        self.assertEqual(rc, 0, err)
        rows = json.loads(out)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["message_id"], env["message_id"])
        self.assertEqual(rows[0]["state"], "dead_letter")
        self.assertEqual(rows[0]["error"], "max_attempts_exceeded")

        rc, out, err = self.capture([
            "persona", "dlq", "--workspace", "demo", "--retry", env["message_id"],
        ])
        self.assertEqual(rc, 0, err)
        self.assertIn("retry-of " + env["message_id"], out)
        retry_mid = out.split()[1]
        self.assertNotEqual(retry_mid, env["message_id"])

        conn = self.conn()
        try:
            retry_env = _msg_envelope(conn, retry_mid)
            self.assertIsNotNone(retry_env)
            self.assertEqual(retry_env["payload"]["text"], "retry this")
            self.assertEqual(retry_env["conversation_id"], env["conversation_id"])
        finally:
            conn.close()

    def test_pause_workspace_and_conversation_status(self):
        mid, _ = self.send()
        conn = self.conn()
        try:
            env = _msg_envelope(conn, mid)
            conv = env["conversation_id"]
        finally:
            conn.close()

        rc, out, err = self.capture(["persona", "pause", "--status", "--workspace", "demo"])
        self.assertEqual(rc, 0, err)
        self.assertIn("workspace active", out)

        rc, out, err = self.capture(["persona", "pause", "--on", "--workspace", "demo"])
        self.assertEqual(rc, 0, err)
        self.assertIn("workspace paused", out)
        rc, out, err = self.capture([
            "persona", "pause", "--status", "--conversation", conv, "--workspace", "demo",
        ])
        self.assertEqual(rc, 0, err)
        self.assertIn(conv + " paused", out)

        rc, out, err = self.capture(["persona", "pause", "--off", "--workspace", "demo"])
        self.assertEqual(rc, 0, err)
        self.assertIn("workspace resumed", out)
        rc, out, err = self.capture([
            "persona", "pause", "--on", "--conversation", conv, "--workspace", "demo",
        ])
        self.assertEqual(rc, 0, err)
        self.assertIn(conv + " paused", out)
        rc, out, err = self.capture([
            "persona", "pause", "--off", "--conversation", conv, "--workspace", "demo",
        ])
        self.assertEqual(rc, 0, err)
        self.assertIn(conv + " resumed", out)

    def test_cli_fail_closed_paths(self):
        rc, _out, err = self.capture([
            "persona", "send", "beta", "hello", "--workspace", "missing",
        ])
        self.assertEqual(rc, 2)
        self.assertIn("unknown workspace", err)
        rc, _out, err = self.capture([
            "persona", "reply", "missing", "hello", "--workspace", "demo",
        ])
        self.assertEqual(rc, 2)
        self.assertIn("parent message not found", err)
        mid, _ = self.send()
        rc, _out, err = self.capture([
            "persona", "dlq", "--workspace", "demo", "--retry", mid,
        ])
        self.assertEqual(rc, 2)
        self.assertIn("only failed or dead_letter", err)


if __name__ == "__main__":
    unittest.main()

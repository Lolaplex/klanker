"""Board #263 pinning tests: klanker workspace create always mints the
id; the positional argument is the label, never the id."""

from __future__ import annotations

import io
import os
import re
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from agents_workspace import Host

from klanker import __main__ as cli


class WorkspaceCreateMinting(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.host_dir = Path(self._tmp.name) / "host"
        self.env = {"AGENTS_HOST_DIR": str(self.host_dir)}

    def tearDown(self):
        self._tmp.cleanup()

    def _create(self, argv: list[str]) -> tuple[int, str]:
        buf = io.StringIO()
        with patch.dict(os.environ, self.env, clear=False):
            with redirect_stdout(buf):
                code = cli.main(["workspace", "create", *argv])
        return code, buf.getvalue()

    def test_positional_is_label_id_is_minted(self):
        code, out = self._create(["myproject"])
        self.assertEqual(code, 0)
        match = re.search(r"workspace (ws_[0-9a-f]{12}) created", out)
        self.assertIsNotNone(match, out)
        ws_id = match.group(1)
        self.assertIn(f"label: myproject", out)
        host = Host(dir=self.host_dir)
        self.assertTrue(host.workspace_exists(ws_id))
        self.assertEqual(host.workspace(ws_id).label, "myproject")
        # the typed string never became an id
        self.assertFalse(host.workspace_exists("myproject"))

    def test_output_prints_id_and_label(self):
        code, out = self._create(["alpha"])
        self.assertEqual(code, 0)
        self.assertRegex(out, r"workspace ws_[0-9a-f]{12} created \(label: alpha\)")

    def test_same_label_twice_mints_distinct_ids(self):
        code, out_one = self._create(["dup"])
        self.assertEqual(code, 0)
        code, out_two = self._create(["dup"])
        self.assertEqual(code, 0)
        id_one = re.search(r"workspace (\S+) created", out_one).group(1)
        id_two = re.search(r"workspace (\S+) created", out_two).group(1)
        self.assertNotEqual(id_one, id_two)

    def test_conflicting_positional_and_label_flag_fails(self):
        code, _ = self._create(["one", "--label", "two"])
        self.assertEqual(code, 2)

    def test_freeform_unicode_label(self):
        code, out = self._create(["mein projekt ü.ä"])
        self.assertEqual(code, 0)
        match = re.search(r"workspace (ws_[0-9a-f]{12}) created", out)
        self.assertIsNotNone(match, out)
        ws = Host(dir=self.host_dir).workspace(match.group(1))
        self.assertEqual(ws.label, "mein projekt ü.ä")

    def test_dotted_label_fine_dotted_id_impossible(self):
        """Dots are valid in labels (free-form) and can never reach an id."""
        code, out = self._create(["my.proj v2"])
        self.assertEqual(code, 0)
        match = re.search(r"workspace (ws_[0-9a-f]{12}) created", out)
        self.assertIsNotNone(match, out)
        ws = Host(dir=self.host_dir).workspace(match.group(1))
        self.assertEqual(ws.label, "my.proj v2")

    def test_legacy_ids_still_resolve(self):
        """Zero migration: pre-existing operator-chosen ids like 'default'
        stay valid and addressable under the unified grammar."""
        with patch.dict(os.environ, self.env, clear=False):
            host = Host.from_env()
            host.create("default", label="Default")
            host.create("testing", label="Testing")
            self.assertTrue(host.workspace_exists("default"))
            self.assertTrue(host.workspace_exists("testing"))
            self.assertEqual(host.workspace("testing").label, "Testing")


if __name__ == "__main__":
    unittest.main()

"""The chosen look is stored on the persona manifest."""
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from agents_relay.workspaces import create_persona, get_persona
from agents_workspace import Host

from klanker.persona_appearance import allow_persona_appearance


class PersonaAppearance(unittest.TestCase):
    def setUp(self):
        from agents_relay import workspaces as ws

        self._fields = ws.WS_PERSONA_FIELDS

    def tearDown(self):
        from agents_relay import workspaces as ws

        ws.WS_PERSONA_FIELDS = self._fields

    def test_create_keeps_the_look(self):
        self.assertTrue(allow_persona_appearance())
        with tempfile.TemporaryDirectory() as tmp:
            env = {"AGENTS_HOST_DIR": str(Path(tmp) / "host")}
            with patch.dict(os.environ, env, clear=False):
                host = Host.from_env()
                host.create("default")
                ws = host.select_workspace()
                look = {"seed": 9, "hue": 40, "eye": 1.1}
                create_persona(ws, "nova", {"name": "Nova", "appearance": look})
                row = get_persona(ws, "nova")
                self.assertEqual(row["appearance"], look)
                # A rename writes the name and leaves the look in place.
                create_persona(ws, "nova", {"name": "Rex", "appearance": look})
                renamed = json.loads((ws.personas / "nova" / "persona.json").read_text(encoding="utf-8"))
                self.assertEqual(renamed["name"], "Rex")
                self.assertEqual(renamed["appearance"], look)
                # A name-only write also leaves the look in place.
                create_persona(ws, "nova", {"name": "Quill"})
                named = json.loads((ws.personas / "nova" / "persona.json").read_text(encoding="utf-8"))
                self.assertEqual(named["name"], "Quill")
                self.assertEqual(named["appearance"], look)

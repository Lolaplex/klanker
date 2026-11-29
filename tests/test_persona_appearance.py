"""The look and the picture stay on the instance, not in the relay."""
import base64
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from agents_relay import workspaces as wsmod
from agents_workspace import Host

from klanker.persona_appearance import (
    FaceError,
    install_persona_face,
    uninstall_persona_face,
)

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)


class PersonaAppearance(unittest.TestCase):
    def setUp(self):
        self._fields = wsmod.WS_PERSONA_FIELDS
        install_persona_face()

    def tearDown(self):
        uninstall_persona_face()
        from agents_relay import workspaces as ws

        ws.WS_PERSONA_FIELDS = self._fields

    def test_relay_field_set_does_not_learn_the_look(self):
        self.assertNotIn("appearance", wsmod.WS_PERSONA_FIELDS)
        self.assertNotIn("avatar", wsmod.WS_PERSONA_FIELDS)

    def test_look_is_stored_beside_the_manifest_and_a_rename_keeps_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = {"AGENTS_HOST_DIR": str(Path(tmp) / "host")}
            with patch.dict(os.environ, env, clear=False):
                host = Host.from_env()
                host.create("default")
                ws = host.select_workspace()
                look = {"seed": 9, "hue": 40, "eye": 1.1}
                picture = {
                    "renderer": "image",
                    "mime": "image/png",
                    "data": base64.b64encode(PNG).decode("ascii"),
                }
                wsmod.create_persona(ws, "nova", {"name": "Nova", "appearance": look, "avatar": picture})
                manifest = json.loads((ws.personas / "nova" / "persona.json").read_text(encoding="utf-8"))
                self.assertNotIn("appearance", manifest)
                self.assertNotIn("avatar", manifest)
                self.assertEqual(manifest["name"], "Nova")
                row = next(item for item in wsmod.list_personas(ws) if item["id"] == "nova")
                self.assertEqual(row["appearance"], look)
                self.assertEqual(row["avatar"]["mime"], "image/png")
                self.assertEqual(row["avatar"]["renderer"], "image")
                # A name-only write leaves the look and the picture in place.
                wsmod.create_persona(ws, "nova", {"name": "Rex"})
                renamed = json.loads((ws.personas / "nova" / "persona.json").read_text(encoding="utf-8"))
                self.assertEqual(renamed["name"], "Rex")
                self.assertNotIn("appearance", renamed)
                again = next(item for item in wsmod.list_personas(ws) if item["id"] == "nova")
                self.assertEqual(again["appearance"], look)
                self.assertEqual(again["avatar"]["data"], picture["data"])
                # An explicit empty picture clears the upload and keeps the look.
                wsmod.create_persona(ws, "nova", {"avatar": None})
                cleared = next(item for item in wsmod.list_personas(ws) if item["id"] == "nova")
                self.assertEqual(cleared["appearance"], look)
                self.assertNotIn("avatar", cleared)

    def test_rejects_a_file_that_is_not_an_image(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = {"AGENTS_HOST_DIR": str(Path(tmp) / "host")}
            with patch.dict(os.environ, env, clear=False):
                host = Host.from_env()
                host.create("default")
                ws = host.select_workspace()
                wsmod.create_persona(ws, "nova", {"name": "Nova"})
                with self.assertRaises(FaceError):
                    wsmod.create_persona(ws, "nova", {
                        "avatar": {
                            "renderer": "image",
                            "mime": "image/png",
                            "data": base64.b64encode(b"not an image!!").decode("ascii"),
                        },
                    })

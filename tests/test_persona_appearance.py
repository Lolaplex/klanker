"""The look and the picture stay on the instance, not in the relay."""
import base64
import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from agents_relay import workspaces as wsmod
from agents_workspace import Host

from klanker.persona_appearance import (
    FaceError,
    install_persona_face,
    local_node_id,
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
                look = {"seed": 9, "hue": 40, "eye": 1.1, "shape": "star"}
                stored = {
                    "seed": 9,
                    "hue": 40,
                    "eye": 1.1,
                    "body": {"v": 1, "n": 5, "depth": 80, "round": 170, "turn": 0, "aspect": 128, "wobble": 0},
                }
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
                self.assertEqual(row["appearance"], stored)
                self.assertEqual(row["avatar"]["mime"], "image/png")
                self.assertEqual(row["avatar"]["renderer"], "image")
                # A name-only write leaves the look and the picture in place.
                wsmod.create_persona(ws, "nova", {"name": "Rex"})
                renamed = json.loads((ws.personas / "nova" / "persona.json").read_text(encoding="utf-8"))
                self.assertEqual(renamed["name"], "Rex")
                self.assertNotIn("appearance", renamed)
                again = next(item for item in wsmod.list_personas(ws) if item["id"] == "nova")
                self.assertEqual(again["appearance"], stored)
                self.assertEqual(again["avatar"]["data"], picture["data"])
                # An explicit empty picture clears the upload and keeps the look.
                wsmod.create_persona(ws, "nova", {"avatar": None})
                cleared = next(item for item in wsmod.list_personas(ws) if item["id"] == "nova")
                self.assertEqual(cleared["appearance"], stored)
                self.assertNotIn("avatar", cleared)
                host_face = _stored_face(host.dir / "store.db", "nova", "ws_persona:default:nova")
                self.assertEqual(host_face["appearance"], stored)
                self.assertIsNone(host_face["avatar"])
                self.assertNotEqual(ws.store_db, host.dir / "store.db")
                host.create("beta")
                other = host.workspace("beta")
                wsmod.create_persona(other, "nova", {"name": "N"})
                isolated = next(item for item in wsmod.list_personas(other) if item["id"] == "nova")
                self.assertNotIn("appearance", isolated)
                self.assertNotIn("avatar", isolated)
                beta_look = {"seed": 21, "hue": 120, "eye": 1, "shape": "circle"}
                wsmod.create_persona(other, "nova", {"name": "Pax", "appearance": beta_look})
                renamed_b = next(item for item in wsmod.list_personas(other) if item["id"] == "nova")
                renamed_manifest = json.loads((other.personas / "nova" / "persona.json").read_text(encoding="utf-8"))
                self.assertEqual(renamed_manifest["name"], "Pax")
                self.assertEqual(renamed_b["appearance"]["hue"], 120)
                still_manifest = json.loads((ws.personas / "nova" / "persona.json").read_text(encoding="utf-8"))
                self.assertEqual(still_manifest["name"], "Rex")
                still = next(item for item in wsmod.list_personas(ws) if item["id"] == "nova")
                self.assertEqual(still["appearance"], stored)
                self.assertNotEqual(
                    _stored_face(host.dir / "store.db", "nova", "ws_persona:default:nova")["appearance"]["hue"],
                    _stored_face(host.dir / "store.db", "nova", "ws_persona:beta:nova")["appearance"]["hue"],
                )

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
                        "appearance": {"seed": 3, "hue": 10, "eye": 1, "shape": "spike"},
                    })
                wsmod.create_persona(ws, "nova", {
                    "appearance": {
                        "seed": 3,
                        "hue": 10,
                        "eye": 1,
                        "body": {"v": 1, "n": 9, "depth": 255, "round": 400, "turn": -4, "aspect": 10, "wobble": 0},
                    },
                })
                clamped = next(item for item in wsmod.list_personas(ws) if item["id"] == "nova")
                self.assertEqual(clamped["appearance"]["body"]["n"], 8)
                self.assertEqual(clamped["appearance"]["body"]["round"], 255)
                self.assertEqual(clamped["appearance"]["body"]["turn"], 0)
                self.assertEqual(clamped["appearance"]["body"]["aspect"], 64)
                with self.assertRaises(FaceError):
                    wsmod.create_persona(ws, "nova", {
                        "appearance": {"seed": 3, "hue": 10, "eye": 1, "body": {"v": 2, "n": 4, "depth": 1, "round": 1, "turn": 1, "aspect": 128, "wobble": 0}},
                    })
                with self.assertRaises(FaceError):
                    wsmod.create_persona(ws, "nova", {
                        "avatar": {
                            "renderer": "image",
                            "mime": "image/png",
                            "data": base64.b64encode(b"not an image!!").decode("ascii"),
                        },
                    })

    def test_a_sprite_keeps_its_motion_and_frame_grid(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = {"AGENTS_HOST_DIR": str(Path(tmp) / "host")}
            with patch.dict(os.environ, env, clear=False):
                host = Host.from_env()
                host.create("default")
                ws = host.select_workspace()
                look = {"seed": 5, "hue": 80, "eye": 1, "shape": "circle"}
                picture = {
                    "renderer": "sprite",
                    "mime": "image/png",
                    "data": base64.b64encode(PNG).decode("ascii"),
                    "cols": 4,
                    "rows": 7,
                    "motion": False,
                    "fps": 6,
                    "frames": 4,
                    "tracks": {"error": {"row": 5, "frames": 4, "fps": 8}, "done": {"row": 4, "frames": 4, "fps": 6}},
                }
                wsmod.create_persona(ws, "nova", {"name": "Nova", "appearance": look, "avatar": picture})
                row = next(item for item in wsmod.list_personas(ws) if item["id"] == "nova")
                self.assertEqual(row["appearance"]["body"]["n"], 4)
                self.assertEqual(row["appearance"]["body"]["round"], 255)
                self.assertNotIn("shape", row["appearance"])
                self.assertEqual(row["avatar"]["motion"], False)
                self.assertEqual(row["avatar"]["fps"], 6)
                self.assertEqual(row["avatar"]["frames"], 4)
                self.assertEqual(row["avatar"]["cols"], 4)
                self.assertEqual(row["avatar"]["tracks"]["error"]["row"], 5)
                wsmod.create_persona(ws, "nova", {"name": "Rex"})
                again = next(item for item in wsmod.list_personas(ws) if item["id"] == "nova")
                self.assertEqual(again["appearance"]["body"]["round"], 255)
                self.assertEqual(again["avatar"]["motion"], False)
                self.assertEqual(again["avatar"]["fps"], 6)
                host.create("beta")
                other = host.workspace("beta")
                wsmod.create_persona(other, "nova", {"name": "N"})
                isolated = next(item for item in wsmod.list_personas(other) if item["id"] == "nova")
                self.assertNotIn("appearance", isolated)
                self.assertNotIn("avatar", isolated)

    def test_a_workspace_value_stays_workspace_scoped(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = {"AGENTS_HOST_DIR": str(Path(tmp) / "host")}
            with patch.dict(os.environ, env, clear=False):
                host = Host.from_env()
                host.create("alpha")
                ws = host.workspace("alpha")
                wsmod.create_persona(ws, "nova", {"name": "Nova"})
                look = {"seed": 4, "hue": 12, "eye": 1}
                payload = json.dumps(
                    {"appearance": look, "avatar": None},
                    sort_keys=True,
                    separators=(",", ":"),
                )
                _seed_workspace_face(ws.store_db, "nova", payload)
                self.assertFalse((host.dir / "store.db").is_file())
                row = next(item for item in wsmod.list_personas(ws) if item["id"] == "nova")
                self.assertEqual(row["appearance"], look)
                self.assertFalse((host.dir / "store.db").is_file())
                self.assertEqual(_stored_face(ws.store_db, "nova")["appearance"], look)
                host.create("beta")
                other = host.workspace("beta")
                wsmod.create_persona(other, "nova", {"name": "Nova"})
                isolated = next(item for item in wsmod.list_personas(other) if item["id"] == "nova")
                self.assertNotIn("appearance", isolated)


    def test_get_persona_returns_the_same_face(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = {"AGENTS_HOST_DIR": str(Path(tmp) / "host")}
            with patch.dict(os.environ, env, clear=False):
                host = Host.from_env()
                host.create("default")
                ws = host.select_workspace()
                look = {"seed": 6, "hue": 90, "eye": 1, "shape": "star"}
                wsmod.create_persona(ws, "default", {"appearance": look})
                row = wsmod.get_persona(ws, "default")
                self.assertEqual(row["appearance"]["hue"], 90)
                self.assertEqual(row["appearance"]["body"]["n"], 5)

    def test_newer_two_host_workspace_face_is_not_shadowed_by_host_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = {"AGENTS_HOST_DIR": str(Path(tmp) / "host")}
            with patch.dict(os.environ, env, clear=False):
                host = Host.from_env()
                host.create("alpha")
                ws = host.workspace("alpha")
                wsmod.create_persona(ws, "default", {"appearance": {"seed": 1, "hue": 10, "eye": 1}})
                newer = {"appearance": {"seed": 2, "hue": 220, "eye": 1}, "avatar": None}
                payload = json.dumps(newer, sort_keys=True, separators=(",", ":"))
                from agents_store.db import connect
                from agents_store.ingest import ingest

                conn = connect(ws.store_db)
                try:
                    peer_hlc = f"{int(time.time() * 1000) + 2000:013d}.00000.k_peer"
                    result = ingest(
                        conn,
                        "host_b",
                        1,
                        peer_hlc,
                        [("persona:default", "persona:face", payload, True)],
                        local_node_id=local_node_id(host),
                    )
                    self.assertEqual(result.refused, 0)
                finally:
                    conn.close()
                row = wsmod.get_persona(ws, "default")
                self.assertEqual(row["appearance"]["hue"], 220)
                self.assertEqual(row["appearance"]["seed"], 2)

    def test_writes_use_the_real_host_node_identity(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = {"AGENTS_HOST_DIR": str(Path(tmp) / "host")}
            with patch.dict(os.environ, env, clear=False):
                host = Host.from_env()
                host.create("alpha")
                ws = host.workspace("alpha")
                node = local_node_id(host)
                self.assertNotEqual(node, "face")
                wsmod.create_persona(ws, "nova", {"appearance": {"seed": 1, "hue": 10, "eye": 1}})
                from agents_store.db import connect

                conn = connect(ws.store_db)
                try:
                    rows = conn.execute("SELECT hlc FROM tx WHERE op = 'assert'").fetchall()
                finally:
                    conn.close()
                self.assertTrue(any(str(row[0]).endswith("." + node) for row in rows), rows)


def _seed_workspace_face(path, persona_id: str, payload: str) -> None:
    from agents_store.contracts import Change
    from agents_store.db import connect
    from agents_store.store import Store

    from klanker.store_domains import ensure_domains

    conn = connect(path)
    try:
        ensure_domains(conn)
        store = Store(conn, "face")
        eid = f"persona:{persona_id}"
        exists = conn.execute("SELECT 1 FROM entity WHERE id = ?", (eid,)).fetchone() is not None
        if not exists:
            minted = store.transact(
                [Change(e=None, a="persona:id", v=persona_id)],
                wrapper="store",
                entity=eid,
                note="seed",
            )
            assert not minted.refusals
        current = store.view(eid).get("persona:face")
        if isinstance(current, str) and current:
            cleared = store.transact(
                [Change(e=eid, a="persona:face", v=current, added=False)],
                wrapper="store",
                note="seed clear",
            )
            assert not cleared.refusals
        saved = store.transact(
            [Change(e=eid, a="persona:face", v=payload)],
            wrapper="store",
            note="seed",
        )
        assert not saved.refusals
    finally:
        conn.close()


def _stored_face(path, persona_id: str, entity: str | None = None) -> dict:
    from agents_store.db import connect
    from agents_store.store import Store

    conn = connect(path)
    try:
        raw = Store(conn, "face").view(entity or f"persona:{persona_id}").get("persona:face")
    finally:
        conn.close()
    return json.loads(raw)

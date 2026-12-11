import json
from pathlib import Path

from agents_workspace import Host

from klanker.migrate import migrate_legacy_provider_refs


def _write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def _read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def _host(tmp_path: Path) -> Host:
    return Host(dir=tmp_path / "host")


def _seed_all_locations(host: Host) -> dict[str, Path]:
    ws = host.workspaces_dir / "alpha"
    paths = {
        "config": ws / "config.json",
        "persona": ws / "personas" / "nova" / "persona.json",
        "sessions": host.clients / "sessions.json",
        "favorites": host.clients / "favorites.json",
    }
    _write_json(paths["config"], {
        "provider": "openrouter.local",
        "model": {"provider": "openrouter.local", "id": "openai/gpt-4o-mini"},
    })
    _write_json(paths["persona"], {
        "name": "Nova",
        "provider": "openrouter.local",
        "model": "openai/gpt-4o-mini",
    })
    _write_json(paths["sessions"], {
        "ses_one": {"provider": "openrouter.local", "model": "openai/gpt-4o-mini"},
        "ses_two": {"provider": "openai", "model": "gpt-4o-mini"},
    })
    _write_json(paths["favorites"], [
        {"provider": "openrouter.local", "model": "openai/gpt-4o-mini"},
    ])
    return paths


def test_migrates_every_legacy_provider_file_location(tmp_path):
    host = _host(tmp_path)
    paths = _seed_all_locations(host)

    summary = migrate_legacy_provider_refs(host)

    assert summary == {
        "workspaces": 1,
        "personas": 1,
        "sessions": 1,
        "favorites": 1,
        "total": 4,
    }
    config = _read_json(paths["config"])
    assert config["provider"] == "openrouter"
    assert config["model"]["provider"] == "openrouter"
    assert _read_json(paths["persona"])["provider"] == "openrouter"
    sessions = _read_json(paths["sessions"])
    assert sessions["ses_one"]["provider"] == "openrouter"
    assert sessions["ses_two"]["provider"] == "openai"
    assert _read_json(paths["favorites"]) == [
        {"provider": "openrouter", "model": "openai/gpt-4o-mini"},
    ]


def test_migration_rewrites_versioned_session_user_pick_schema(tmp_path):
    host = _host(tmp_path)
    sessions = host.clients / "sessions.json"
    _write_json(sessions, {
        "version": 2,
        "sessions": {
            "ses_one": {
                "pick": {"provider": "openrouter.local", "model": "legacy", "ts": 1},
                "users": {
                    "u_a": {
                        "provider": "openrouter.local",
                        "model": "m",
                        "ts": 2,
                        "options": {"reasoning": "high"},
                    },
                },
            },
        },
        "users": {
            "u_a": {
                "provider": "openrouter.local",
                "model": "m",
                "ts": 2,
                "session": "ses_one",
                "options": {"reasoning": "high"},
            },
        },
    })

    summary = migrate_legacy_provider_refs(host)

    assert summary["sessions"] == 1
    data = _read_json(sessions)
    row = data["sessions"]["ses_one"]["users"]["u_a"]
    assert data["sessions"]["ses_one"]["pick"]["provider"] == "openrouter"
    assert row["provider"] == "openrouter"
    assert row["options"] == {"reasoning": "high"}
    assert data["users"]["u_a"]["provider"] == "openrouter"
    assert data["users"]["u_a"]["session"] == "ses_one"


def test_legacy_session_id_named_sessions_is_not_mistaken_for_v2(tmp_path):
    host = _host(tmp_path)
    sessions = host.clients / "sessions.json"
    _write_json(sessions, {
        "sessions": {"provider": "openrouter.local", "model": "legacy"},
    })

    summary = migrate_legacy_provider_refs(host)

    assert summary["sessions"] == 1
    assert _read_json(sessions)["sessions"]["provider"] == "openrouter"


def test_migration_is_idempotent_and_does_not_touch_clean_files(tmp_path):
    host = _host(tmp_path)
    paths = _seed_all_locations(host)
    assert migrate_legacy_provider_refs(host)["total"] == 4
    before = {
        key: (path.read_bytes(), path.stat().st_mtime_ns)
        for key, path in paths.items()
    }

    summary = migrate_legacy_provider_refs(host)

    assert summary == {
        "workspaces": 0,
        "personas": 0,
        "sessions": 0,
        "favorites": 0,
        "total": 0,
    }
    assert {
        key: (path.read_bytes(), path.stat().st_mtime_ns)
        for key, path in paths.items()
    } == before


def test_custom_legacy_provider_manifest_disables_migration(tmp_path):
    host = _host(tmp_path)
    paths = _seed_all_locations(host)
    _write_json(host.providers / "openrouter.local.json", {
        "kind": "openai_compat",
        "url": "https://example.invalid/v1",
    })
    before = {key: path.read_bytes() for key, path in paths.items()}

    summary = migrate_legacy_provider_refs(host)

    assert summary["total"] == 0
    assert {key: path.read_bytes() for key, path in paths.items()} == before


def test_favorites_dedupe_collision_preserves_first_appearance(tmp_path):
    host = _host(tmp_path)
    favorites = host.clients / "favorites.json"
    _write_json(favorites, {
        "favorites": [
            {"provider": "openrouter.local", "model": "model-a", "note": "first"},
            {"provider": "openrouter", "model": "model-a", "note": "second"},
            {"provider": "openai", "model": "model-a"},
            {"provider": "openai", "model": "model-a", "note": "duplicate"},
        ],
        "ts": 123,
    })

    summary = migrate_legacy_provider_refs(host)

    assert summary["favorites"] == 1
    assert _read_json(favorites) == {
        "favorites": [
            {"provider": "openrouter", "model": "model-a", "note": "first"},
            {"provider": "openai", "model": "model-a"},
        ],
        "ts": 123,
    }


def test_malformed_json_is_skipped_without_blocking_other_files(tmp_path):
    host = _host(tmp_path)
    ws = host.workspaces_dir / "alpha"
    bad = ws / "config.json"
    bad.parent.mkdir(parents=True, exist_ok=True)
    bad.write_text('{"provider": "openrouter.local", broken\n', encoding="utf-8")
    persona = ws / "personas" / "nova" / "persona.json"
    _write_json(persona, {"provider": "openrouter.local"})

    summary = migrate_legacy_provider_refs(host)

    assert summary["workspaces"] == 0
    assert summary["personas"] == 1
    assert summary["total"] == 1
    assert bad.read_text(encoding="utf-8") == '{"provider": "openrouter.local", broken\n'
    assert _read_json(persona)["provider"] == "openrouter"

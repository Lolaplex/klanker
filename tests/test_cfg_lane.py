"""agents-board #272 — the cfg:* lane is dead: no writer may project
config.json into datoms, while the attrs stay registered so historical
or in-flight ops never hit unknown_attr refusals."""
import json

from agents_store.db import connect

from klanker.migrate import migrate_to_store


def _ws(tmp_path):
    ws = tmp_path / "ws"
    (ws / "personas" / "coder").mkdir(parents=True)
    (ws / "memory").mkdir(parents=True)
    return ws


def test_migrated_workspace_produces_zero_cfg_datoms(tmp_path):
    ws = _ws(tmp_path)
    (ws / "config.json").write_text(json.dumps({
        "model": "k2",
        "theme": "dark",
        "providers": {"openrouter": {"model": "x/y"}},
    }), encoding="utf-8")
    (ws / "memory" / "N.md").write_text("# n", encoding="utf-8")
    stats = migrate_to_store(ws, archive=True)
    assert "config" not in stats
    conn = connect(ws / "store.db")
    try:
        rows = list(conn.execute(
            "SELECT e FROM datom WHERE e LIKE 'cfg:%'"))
        assert rows == []
        # the migration did produce datoms — the zero above is meaningful
        assert list(conn.execute("SELECT e FROM datom LIMIT 1")) != []
    finally:
        conn.close()


def test_config_file_is_never_archived(tmp_path):
    """config.json was only archived because its content lived on as
    datoms; with the projection dead, archiving would lose live config."""
    ws = _ws(tmp_path)
    cfg = ws / "config.json"
    cfg.write_text(json.dumps({"model": "k2"}), encoding="utf-8")
    migrate_to_store(ws, archive=True)
    assert cfg.is_file()
    assert not (ws / "archive" / "pre-store" / "config.json").exists()


def test_cfg_attrs_stay_registered(tmp_path):
    """Historical cfg:* ops still in flight must ingest without
    unknown_attr refusals — the registry keeps the dead lane's attrs."""
    ws = _ws(tmp_path)
    migrate_to_store(ws)
    conn = connect(ws / "store.db")
    try:
        names = {r[0] for r in conn.execute("SELECT name FROM attr")}
    finally:
        conn.close()
    for a in ("cfg:key", "cfg:value", "cfg:key_env"):
        assert a in names

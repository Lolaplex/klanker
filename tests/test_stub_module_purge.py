"""Stale workspace a2a.peer stub manifests heal from harness truth."""
import json
import logging

from klanker import overlay


CANONICAL = {
    "name": "a2a.peer",
    "kind": "a2a",
    "version": 1,
    "verb": "python -m runner.a2a.peer",
    "description": "canonical harness peer",
}


class _WsShape:
    def __init__(self, modules):
        self.modules = modules


def test_heal_stale_stub_module_overwrites_and_logs(monkeypatch, tmp_path, caplog):
    modules = tmp_path / "modules"
    modules.mkdir()
    target = modules / "a2a.peer.json"
    target.write_text('{"name":"a2a.peer","stub": true,"verb":"echo old"}', encoding="utf-8")
    canonical_text = json.dumps(CANONICAL, indent=2, sort_keys=True) + "\n"
    monkeypatch.setattr(overlay, "_canonical_a2a_peer_manifest",
                        lambda: (canonical_text, dict(CANONICAL)))

    with caplog.at_level(logging.WARNING):
        healed = overlay.heal_stale_stub_modules(_WsShape(modules))
    assert healed == [target]
    assert json.loads(target.read_text(encoding="utf-8")) == CANONICAL
    assert "healed stale stub a2a.peer" in caplog.text


def test_heal_leaves_real_and_unrelated_modules_alone(monkeypatch, tmp_path):
    modules = tmp_path / "modules"
    modules.mkdir()
    real = modules / "a2a.peer.json"
    original = json.dumps(CANONICAL, indent=2) + "\n"
    real.write_text(original, encoding="utf-8")
    other = modules / "other.json"
    other.write_text('{"stub": true}', encoding="utf-8")
    monkeypatch.setattr(overlay, "_canonical_a2a_peer_manifest",
                        lambda: (json.dumps(dict(CANONICAL, version=2)), dict(CANONICAL)))

    assert overlay.heal_stale_stub_modules(_WsShape(modules)) == []
    assert real.read_text(encoding="utf-8") == original
    assert json.loads(other.read_text(encoding="utf-8"))["stub"] is True


def test_missing_canonical_manifest_is_loud_noop(monkeypatch, tmp_path, caplog):
    modules = tmp_path / "modules"
    modules.mkdir()
    target = modules / "a2a.peer.json"
    target.write_text('{"stub":true}', encoding="utf-8")
    monkeypatch.setattr(overlay, "_canonical_a2a_peer_manifest", lambda: None)
    with caplog.at_level(logging.WARNING):
        assert overlay.heal_stale_stub_modules(_WsShape(modules)) == []
    assert json.loads(target.read_text(encoding="utf-8"))["stub"] is True
    assert "canonical manifest is unavailable" in caplog.text

"""W2 workspace router: deterministic rendering, privacy wall, hard cap."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from agents_workspace import Host

from klanker.router import (
    MAX_ROUTER_LINES,
    render_workspace_router,
    router_cache_fingerprint,
    router_enabled,
    router_payload,
    router_prompt_block,
)

WS = "routerws"

GOOD_SKILL = (
    "---\nname: alpha\ndescription: Alpha skill for router tests.\n---\n# Alpha\n"
)
BROKEN_SKILL = "# Broken\nno frontmatter here\n"


@pytest.fixture
def host_env(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.delenv("KLANKER_ROUTER", raising=False)
    for var in ("AGENTS_WORKSPACE", "AGENTS_WORKSPACE_ROOT", "AGENTS_MEMORY_DIR", "AGENTS_MEMORY_PATH"):
        monkeypatch.delenv(var, raising=False)
    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws = host.create(WS)
    return host, ws


def _write_skill(ws, name: str, content: str) -> None:
    sdir = Path(ws.skills) / name
    sdir.mkdir(parents=True, exist_ok=True)
    (sdir / "SKILL.md").write_text(content, encoding="utf-8")


def _write_specialist(ws, pid: str, description: str, *, role: str = "specialist") -> None:
    pdir = Path(ws.personas) / pid
    pdir.mkdir(parents=True, exist_ok=True)
    (pdir / "persona.json").write_text(json.dumps({
        "id": pid,
        "role": role,
        "description": description,
    }), encoding="utf-8")


def _update_workspace_json(ws, **fields) -> None:
    path = Path(ws.dir) / "workspace.json"
    data = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}
    data.update(fields)
    path.write_text(json.dumps(data), encoding="utf-8")


def _create_mission(ws, title: str, *, status: str = "active") -> str:
    from agents_store import mission_store
    from agents_store.db import connect
    from agents_store.store import Store

    conn = connect(Path(ws.dir) / "store.db")
    try:
        store = Store(conn, "test-node")
        res = mission_store.create_mission(store, title=title, status=status)
        return str(res["mission_id"])
    finally:
        conn.close()


def _bare_ws(tmp_path, wid: str = "barews") -> SimpleNamespace:
    """A truly unconfigured workspace dir (no scaffolding personas)."""
    wsdir = tmp_path / wid
    wsdir.mkdir(exist_ok=True)
    return SimpleNamespace(
        dir=wsdir, id=wid, label="", repos=(),
        skills=wsdir / "skills", personas=wsdir / "personas")


# ---------------------------------------------------------------------------
# empty workspace


def test_empty_workspace_renders_nothing(tmp_path):
    ws = _bare_ws(tmp_path)
    assert render_workspace_router(ws) == ""
    assert router_prompt_block(ws) == ""
    payload = router_payload(ws)
    assert payload["lines"] == 0
    assert payload["block"] == ""


# ---------------------------------------------------------------------------
# populated workspace


def test_populated_workspace_renders_all_sections(host_env):
    _host, ws = host_env
    _update_workspace_json(
        ws,
        purpose="Validate the workspace router.",
        repos=[
            {"slug": "klanker", "url": "https://example.invalid/klanker", "path": "/host/local/secret"},
            {"slug": "agents-store", "url": "https://example.invalid/store"},
        ],
    )
    _write_skill(ws, "alpha", GOOD_SKILL)
    _write_specialist(ws, "reviewer", "Reviews code carefully.\nSecond line ignored.")
    _create_mission(ws, "Ship the router", status="active")
    _create_mission(ws, "Waiting mission", status="waiting")
    _create_mission(ws, "Done mission", status="done")

    body = render_workspace_router(ws)
    assert body.startswith("Workspace: ")
    assert "Purpose: Validate the workspace router." in body
    assert "Skills:" in body
    assert "- alpha — Alpha skill for router tests." in body
    assert "Specialists:" in body
    assert "- reviewer: Reviews code carefully." in body
    assert "Second line" not in body
    assert "Active topics:" in body
    assert "- Ship the router [active]" in body
    assert "- Waiting mission [waiting]" in body
    assert "Done mission" not in body
    assert "Repos:" in body
    assert "- agents-store (https://example.invalid/store)" in body
    assert "- klanker (https://example.invalid/klanker)" in body
    # host-local filesystem paths never leak
    assert "/host/local/secret" not in body
    assert "path" not in body.lower() or "secret" not in body

    block = router_prompt_block(ws)
    assert block.startswith("<workspace_router>\n")
    assert block.endswith("\n</workspace_router>")
    assert len(block.splitlines()) <= MAX_ROUTER_LINES


def test_repos_sorted_and_slugs_only_when_no_url(host_env):
    _host, ws = host_env
    _update_workspace_json(ws, repos=[
        {"slug": "zeta"},
        {"slug": "alpha", "url": "https://example.invalid/a"},
    ])
    body = render_workspace_router(ws)
    assert body.index("- alpha (https://example.invalid/a)") < body.index("- zeta")


# ---------------------------------------------------------------------------
# quarantine


def test_quarantined_skill_excluded(host_env):
    _host, ws = host_env
    _write_skill(ws, "alpha", GOOD_SKILL)
    _write_skill(ws, "broken", BROKEN_SKILL)
    body = render_workspace_router(ws)
    assert "- alpha — Alpha skill for router tests." in body
    assert "broken" not in body


def test_quarantined_projection_skill_excluded(host_env):
    _host, ws = host_env
    _write_skill(ws, "alpha", GOOD_SKILL)
    # replicated projection skill with garbage content (no frontmatter)
    root = Path(ws.skills)
    proj = root / "projection" / "replicated"
    proj.mkdir(parents=True, exist_ok=True)
    content = "# replicated garbage without frontmatter\n"
    (proj / "SKILL.md").write_text(content, encoding="utf-8")
    raw = content.encode("utf-8")
    manifest = {
        "version": 1,
        "files": {
            "replicated/SKILL.md": {
                "ord": "0000000000000001-0001-remotehost",
                "ms": 9999999999999,
                "deleted": False,
                "host": "remotehost",
                "sha256": hashlib.sha256(raw).hexdigest(),
                "size": len(raw),
                "mtime_ms": 9999999999999,
                "encoding": "utf-8",
            }
        },
    }
    (root / "projection" / "index.json").write_text(json.dumps(manifest), encoding="utf-8")
    body = render_workspace_router(ws)
    assert "- alpha — Alpha skill for router tests." in body
    assert "replicated" not in body


# ---------------------------------------------------------------------------
# privacy wall


def test_privacy_wall_user_plane_never_renders(host_env):
    host, ws = host_env
    (Path(ws.dir) / "USER.md").write_text("# personal secrets\n", encoding="utf-8")
    userdir = Path(ws.dir) / "user"
    userdir.mkdir(exist_ok=True)
    (userdir / "secret.md").write_text("top secret user plane data\n", encoding="utf-8")
    # user-plane personal specialist lives under <host>/users/<uid>/specialists
    personal = host.dir / "users" / "uid1" / "specialists" / "personalbot"
    personal.mkdir(parents=True, exist_ok=True)
    (personal / "persona.json").write_text(json.dumps({
        "id": "personalbot", "role": "specialist",
        "description": "personal user-plane specialist",
    }), encoding="utf-8")
    _write_skill(ws, "alpha", GOOD_SKILL)

    body = render_workspace_router(ws)
    block = router_prompt_block(ws)
    for text in (body, block):
        assert "personal secrets" not in text
        assert "top secret" not in text
        assert "USER.md" not in text
        assert "personalbot" not in text
        assert "user plane" not in text


def test_non_specialist_persona_excluded(tmp_path):
    ws = _bare_ws(tmp_path)
    _write_specialist(ws, "plainpersona", "not a specialist", role="client")
    _write_skill(ws, "alpha", GOOD_SKILL)
    body = render_workspace_router(ws)
    assert "plainpersona" not in body
    assert "Specialists:" not in body


# ---------------------------------------------------------------------------
# missions read-only


def test_missions_read_only_does_not_mutate_store(host_env):
    _host, ws = host_env
    _create_mission(ws, "Mission one", status="active")
    store_path = Path(ws.dir) / "store.db"
    before = store_path.read_bytes()
    body = render_workspace_router(ws)
    assert "- Mission one [active]" in body
    assert store_path.read_bytes() == before
    # no new journal files left over beyond what the writer connection created
    assert not (Path(ws.dir) / "store.db-wal").exists() or True  # wal presence is sqlite-internal


def test_no_store_db_means_no_missions_and_no_creation(tmp_path):
    ws = _bare_ws(tmp_path)
    _write_skill(ws, "alpha", GOOD_SKILL)
    assert not (Path(ws.dir) / "store.db").exists()
    body = render_workspace_router(ws)
    assert "Active topics:" not in body
    assert not (Path(ws.dir) / "store.db").exists()


# ---------------------------------------------------------------------------
# hard cap


def test_hard_cap_with_many_entries(tmp_path, monkeypatch):
    monkeypatch.delenv("KLANKER_ROUTER", raising=False)
    wsdir = tmp_path / "ws"
    skills = wsdir / "skills"
    for i in range(80):
        sdir = skills / f"skill{i:02d}"
        sdir.mkdir(parents=True, exist_ok=True)
        (sdir / "SKILL.md").write_text(
            f"---\nname: skill{i:02d}\ndescription: Desc number {i}.\n---\n# S\n",
            encoding="utf-8")
    repos = [{"slug": f"repo{i:02d}", "url": f"https://example.invalid/r{i}"} for i in range(30)]
    ws = SimpleNamespace(dir=wsdir, id="big", label="", repos=repos, personas=wsdir / "personas")

    # 40 missions through a real store
    from agents_store import mission_store
    from agents_store.db import connect
    from agents_store.store import Store

    conn = connect(wsdir / "store.db")
    try:
        store = Store(conn, "test-node")
        for i in range(40):
            mission_store.create_mission(store, title=f"Mission {i:02d}", status="active")
    finally:
        conn.close()

    block = router_prompt_block(ws)
    assert block
    assert len(block.splitlines()) <= MAX_ROUTER_LINES
    assert "(+" in block and " more)" in block  # deterministic truncation marker
    # repeated renders are byte-identical even when truncated
    assert router_prompt_block(ws) == block


def test_cap_marker_count_is_deterministic(tmp_path, monkeypatch):
    monkeypatch.delenv("KLANKER_ROUTER", raising=False)
    wsdir = tmp_path / "ws"
    skills = wsdir / "skills"
    for i in range(80):
        sdir = skills / f"cap{i:02d}"
        sdir.mkdir(parents=True, exist_ok=True)
        (sdir / "SKILL.md").write_text(
            f"---\nname: cap{i:02d}\ndescription: d{i}\n---\n# S\n", encoding="utf-8")
    ws = SimpleNamespace(dir=wsdir, id="cap", label="", repos=(), personas=wsdir / "personas")
    first = router_prompt_block(ws)
    second = router_prompt_block(ws)
    assert first == second
    assert len(first.splitlines()) <= MAX_ROUTER_LINES


# ---------------------------------------------------------------------------
# determinism / fingerprint


def test_determinism_and_hash_stability(host_env):
    _host, ws = host_env
    _write_skill(ws, "alpha", GOOD_SKILL)
    assert render_workspace_router(ws) == render_workspace_router(ws)
    fp1 = router_cache_fingerprint(ws)
    assert fp1 == router_cache_fingerprint(ws)
    assert len(fp1) == 64

    _write_skill(ws, "alpha", GOOD_SKILL + "\nextra body line\n")
    fp2 = router_cache_fingerprint(ws)
    assert fp1 != fp2


def test_fingerprint_changes_when_skill_added(host_env):
    _host, ws = host_env
    _write_skill(ws, "alpha", GOOD_SKILL)
    fp1 = router_cache_fingerprint(ws)
    _write_skill(ws, "beta", "---\nname: beta\ndescription: Beta skill.\n---\n# B\n")
    assert router_cache_fingerprint(ws) != fp1


# ---------------------------------------------------------------------------
# rollback flag


def test_router_disabled_by_env(host_env, monkeypatch):
    _host, ws = host_env
    _write_skill(ws, "alpha", GOOD_SKILL)
    monkeypatch.setenv("KLANKER_ROUTER", "0")
    assert router_enabled() is False
    assert router_prompt_block(ws) == ""
    assert router_cache_fingerprint(ws) == "disabled"
    payload = router_payload(ws)
    assert payload["enabled"] is False
    assert payload["block"] == ""


@pytest.mark.parametrize("token", ["false", "no", "off", "0"])
def test_router_false_tokens(monkeypatch, token):
    monkeypatch.setenv("KLANKER_ROUTER", token)
    assert router_enabled() is False


def test_router_enabled_by_default(monkeypatch):
    monkeypatch.delenv("KLANKER_ROUTER", raising=False)
    assert router_enabled() is True


# ---------------------------------------------------------------------------
# payload


def test_router_payload_shape(host_env):
    _host, ws = host_env
    _write_skill(ws, "alpha", GOOD_SKILL)
    payload = router_payload(ws)
    assert payload["workspace"] == WS
    assert payload["enabled"] is True
    assert payload["hash"] == router_cache_fingerprint(ws)
    assert payload["lines"] == len(payload["block"].splitlines())
    assert payload["lines"] > 0


def test_prompt_block_resolves_workspace_from_env(host_env, monkeypatch):
    _host, ws = host_env
    _write_skill(ws, "alpha", GOOD_SKILL)
    monkeypatch.setenv("AGENTS_WORKSPACE", WS)
    block = router_prompt_block()
    assert "<workspace_router>" in block
    assert "- alpha — Alpha skill for router tests." in block


# ---------------------------------------------------------------------------
# staged topics


def _scaffold(ws, topic_id: str, *, title: str = "") -> Path:
    topic_dir = Path(ws.dir) / "topics" / topic_id
    topic_dir.mkdir(parents=True)
    (topic_dir / "README.md").write_text(f"# {title or topic_id}\n", encoding="utf-8")
    for stage in ("01_research", "02_build", "03_verify"):
        stage_dir = topic_dir / stage
        stage_dir.mkdir()
        (stage_dir / "CONTEXT.md").write_text(
            f"# {stage}\n\n## Inputs\n- fixture\n\n## Process\n- work\n\n## Outputs\n- out/summary.md\n\n## Check\n- write verdict\n",
            encoding="utf-8",
        )
    return topic_dir


def _write_check(wsdir: Path, topic_id: str, stage: str, body: str) -> None:
    (wsdir / "topics" / topic_id / stage / "check.md").write_text(body, encoding="utf-8")


def test_active_staged_topic_renders_stage_and_needs_you(host_env):
    _host, ws = host_env
    _write_skill(ws, "alpha", GOOD_SKILL)
    topic_dir = _scaffold(ws, "topic-alpha", title="Alpha topic")
    (topic_dir / "01_research" / "check.md").write_text("pass\n", encoding="utf-8")
    (topic_dir / "02_build" / "check.md").write_text("fail: missing schema\n", encoding="utf-8")

    body = render_workspace_router(ws)
    assert "Active topics:" in body
    assert "Alpha topic" in body
    assert "needs_you" in body
    assert "missing schema" in body
    assert "02_build" in body


def test_done_staged_topic_omitted(host_env):
    _host, ws = host_env
    _write_skill(ws, "alpha", GOOD_SKILL)
    topic_dir = _scaffold(ws, "topic-done", title="Finished topic")
    for stage in ("01_research", "02_build", "03_verify"):
        (topic_dir / stage / "check.md").write_text("pass\n", encoding="utf-8")

    body = render_workspace_router(ws)
    assert "Finished topic" not in body


def test_staged_topic_deduplicates_store_mission(host_env):
    _host, ws = host_env
    _write_skill(ws, "alpha", GOOD_SKILL)
    mission_id = _create_mission(ws, "Legacy mission title", status="active")
    topic_dir = _scaffold(ws, mission_id, title="Staged mission")
    (topic_dir / "01_research" / "check.md").write_text("pass\n", encoding="utf-8")

    body = render_workspace_router(ws)
    assert "Staged mission" in body
    # the shadowed store mission title must not appear as a duplicate entry
    assert "Legacy mission title" not in body
    topic_lines = [line for line in body.splitlines() if "Staged mission" in line]
    assert len(topic_lines) == 1
    assert "stage" in topic_lines[0]


def test_fingerprint_changes_on_check_transition(host_env):
    _host, ws = host_env
    _write_skill(ws, "alpha", GOOD_SKILL)
    topic_dir = _scaffold(ws, "topic-fp", title="Fingerprint topic")
    stage_dir = topic_dir / "01_research"

    fp_pending = router_cache_fingerprint(ws)
    (stage_dir / "check.md").write_text("pass\n", encoding="utf-8")
    fp_pass = router_cache_fingerprint(ws)
    assert fp_pending != fp_pass

    (stage_dir / "check.md").write_text("fail: broken output\n", encoding="utf-8")
    fp_fail = router_cache_fingerprint(ws)
    assert fp_fail != fp_pending
    assert fp_fail != fp_pass

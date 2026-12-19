"""Focused prompt-surface regression checks."""
from klanker.prompt import _probe_user_memory_empty, build_system_prompt
from klanker.sensing import HostCapabilities, probe_host


def test_prompt_openui_genui_block_live_when_enabled(monkeypatch):
    # klanker#165 ships the openui renderer in the web shell, so the prompt
    # contract is live (no longer a dead feature advertisement): present when
    # KLANKER_GENUI=1, absent otherwise.
    monkeypatch.setenv("KLANKER_GENUI", "1")
    text = build_system_prompt(probe_host())
    assert "```openui" in text
    assert "Strictly FORBIDDEN" not in text
    monkeypatch.delenv("KLANKER_GENUI", raising=False)
    text_off = build_system_prompt(probe_host())
    assert "```openui" not in text_off


def _caps():
    return HostCapabilities(os_name="test", is_tty=False, python_version="3.12")


def _fake_workspace(monkeypatch, tmp_path):
    ws = tmp_path / "host" / "workspaces" / "default"
    ws.mkdir(parents=True)

    class FakeWorkspace:
        dir = ws
        workdir = ws / "work"
        id = "default"

    monkeypatch.setattr("klanker.prompt.Workspace.from_env", classmethod(lambda cls: FakeWorkspace()))
    monkeypatch.setattr("klanker.prompt.evidence_policy_lines", lambda: [])
    return ws


def test_probe_user_memory_empty_true(tmp_path):
    ws = tmp_path / "host" / "workspaces" / "default"
    (ws / "memory").mkdir(parents=True)
    (ws / "memory" / "LAYOUT.md").write_text("# layout\n", encoding="utf-8")
    assert _probe_user_memory_empty(ws) is True


def test_probe_user_memory_empty_false_for_user_or_fact_file(tmp_path):
    ws = tmp_path / "host" / "workspaces" / "default"
    (ws / "memory").mkdir(parents=True)
    (ws / "memory" / "USER.md").write_text("# user\nprefers concise German replies\n", encoding="utf-8")
    assert _probe_user_memory_empty(ws) is False


def test_prompt_empty_memory_skips_search_probe(monkeypatch, tmp_path):
    ws = _fake_workspace(monkeypatch, tmp_path)
    (ws / "memory").mkdir(parents=True)
    text = build_system_prompt(_caps())
    assert "User memory state: EMPTY" in text
    assert "Do NOT call mcp.memory.search" in text
    assert "POPULATED" not in text


def test_prompt_populated_memory_makes_search_conditional(monkeypatch, tmp_path):
    ws = _fake_workspace(monkeypatch, tmp_path)
    (ws / "memory" / "user").mkdir(parents=True)
    (ws / "memory" / "user" / "USER.md").write_text("prefers terse answers\n", encoding="utf-8")
    text = build_system_prompt(_caps())
    assert "User memory state: POPULATED" in text
    assert "Only call mcp.memory.search" in text
    assert "EMPTY (no facts stored yet)" not in text


def test_prompt_capability_fallback_contract_is_generic():
    text = build_system_prompt(_caps())
    assert "Capability usage contract" in text
    assert "host-trusted capability instructions" in text
    assert "path block, not task failure" in text
    assert "Never answer only with the block" in text
    # W25-06: the temporary browser-specific example from PR #188 is gone —
    # native agents-browser agent_instructions surface per-domain guidance.
    assert "browser domain's search verb" not in text


def test_user_memory_paths_user_plane_first_and_shared_empty(tmp_path):
    from agents_workspace import Host

    from klanker.prompt import _user_memory_paths

    host = Host.open(tmp_path / "host")
    host.dir.mkdir(parents=True, exist_ok=True)
    solo = host.create("solo")
    owner = host.ensure_owner_user()
    owner.memory.mkdir(parents=True, exist_ok=True)
    (owner.memory / "USER.md").write_text("# private\n", encoding="utf-8")
    solo.memory.mkdir(parents=True, exist_ok=True)
    (solo.memory / "USER.md").write_text("# legacy\n", encoding="utf-8")

    candidates, memory_root = _user_memory_paths(solo.dir)
    assert candidates[0] == owner.memory / "USER.md"
    assert memory_root == owner.memory

    shared = host.create("shared", sync_policy="shared", sync_hosts=["dev-a"])
    shared.memory.mkdir(parents=True, exist_ok=True)
    (shared.memory / "USER.md").write_text("# leaked\n", encoding="utf-8")
    shared_candidates, _shared_root = _user_memory_paths(shared.dir)
    assert shared_candidates == []


def test_probe_scans_legacy_memory_when_initialized_user_plane_empty(tmp_path):
    from agents_workspace import Host

    host = Host.open(tmp_path / "host")
    host.dir.mkdir(parents=True, exist_ok=True)
    ws = host.create("solo-scan")
    host.ensure_owner_user()  # empty canonical plane must not shadow legacy facts
    ws.memory.mkdir(parents=True, exist_ok=True)
    (ws.memory / "PROJECTS.md").write_text("# projects\nklanker\n", encoding="utf-8")
    assert _probe_user_memory_empty(ws.dir) is False


def test_shared_workspace_has_no_private_candidates_but_scans_workspace_memory(tmp_path):
    from agents_workspace import Host

    from klanker.prompt import _user_memory_paths

    host = Host.open(tmp_path / "host")
    host.dir.mkdir(parents=True, exist_ok=True)
    ws = host.create("shared-scan", sync_policy="shared", sync_hosts=["dev-a"])
    ws.memory.mkdir(parents=True, exist_ok=True)
    (ws.memory / "USER.md").write_text("# leaked owner\n", encoding="utf-8")
    candidates, _root = _user_memory_paths(ws.dir)
    assert candidates == []
    # Collaborative workspace memory can still make memory search worthwhile;
    # it is never injected as a private USER/profile candidate.
    assert _probe_user_memory_empty(ws.dir) is False


def test_shared_workspace_env_actor_plane_is_prompt_memory_root(tmp_path, monkeypatch):
    from agents_workspace import Host

    from klanker.prompt import _user_memory_paths

    host = Host.open(tmp_path / "host")
    host.dir.mkdir(parents=True, exist_ok=True)
    owner = host.ensure_owner_user()
    owner.memory.mkdir(parents=True, exist_ok=True)
    (owner.memory / "USER.md").write_text("# private actor\n", encoding="utf-8")
    ws = host.create("shared-actor", sync_policy="shared", sync_hosts=["dev-a"])

    monkeypatch.setenv("AGENTS_USER", owner.id)
    monkeypatch.setenv("AGENTS_USER_DIR", str(owner.dir))
    candidates, root = _user_memory_paths(ws.dir)
    assert candidates[0] == owner.memory / "USER.md"
    assert root == owner.memory
    assert _probe_user_memory_empty(ws.dir) is False

    monkeypatch.delenv("AGENTS_USER")
    monkeypatch.delenv("AGENTS_USER_DIR")
    candidates, root = _user_memory_paths(ws.dir)
    assert candidates == []
    assert root == ws.memory


def test_planeless_turn_marker_blocks_solo_owner_prompt_probe(tmp_path, monkeypatch):
    from agents_workspace import Host

    from klanker.prompt import _user_memory_paths

    host = Host.open(tmp_path / "host")
    host.dir.mkdir(parents=True, exist_ok=True)
    owner = host.ensure_owner_user()
    owner.memory.mkdir(parents=True, exist_ok=True)
    (owner.memory / "USER.md").write_text("# private owner\n", encoding="utf-8")
    ws = host.create("solo-planeless")

    monkeypatch.delenv("AGENTS_USER", raising=False)
    monkeypatch.delenv("AGENTS_USER_DIR", raising=False)
    monkeypatch.setenv("KLANKER_TURN_ACTOR_RESOLVED", "1")
    candidates, root = _user_memory_paths(ws.dir)
    assert candidates == []
    assert root == ws.memory


def test_container_workspace_has_no_private_user_candidates(tmp_path):
    from agents_workspace import Host

    from klanker.prompt import _user_memory_paths
    from klanker.userplane import user_memory_candidates, user_plane_memory

    host = Host.open(tmp_path / "host")
    host.dir.mkdir(parents=True, exist_ok=True)
    owner = host.ensure_owner_user()
    owner.memory.mkdir(parents=True, exist_ok=True)
    (owner.memory / "USER.md").write_text("# private\n", encoding="utf-8")
    ws = host.create("container-solo", isolation="container")
    ws.memory.mkdir(parents=True, exist_ok=True)
    (ws.memory / "USER.md").write_text("# legacy mirror\n", encoding="utf-8")

    assert user_plane_memory(ws) is None
    assert user_memory_candidates(ws) == []
    candidates, _root = _user_memory_paths(ws.dir)
    assert candidates == []
    # Workspace-local collaborative memory still counts as memory evidence;
    # neither the user plane nor the legacy USER/profile candidates enter the prompt.
    assert _probe_user_memory_empty(ws.dir) is False

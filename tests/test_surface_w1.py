"""W1 surface validation: skill frontmatter, quarantine, specialists, health."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest
from agents_workspace import Host

from klanker import mgmt
from klanker.kernel import Kernel
from klanker.kernel.errors import VerbError

WS = "w1"

GOOD_SKILL = (
    "---\nname: good\ndescription: Good skill used for surface validation tests.\n---\n# Good\n"
)
BROKEN_SKILL = "# Broken\nno frontmatter here\n"
BAD_SYNC_SKILL = "# Bad Sync\nreplicated garbage without frontmatter\n"


class H:
    def __init__(self, path: str, *, body: dict | None = None, ctx: dict | None = None):
        self.path = path
        self.relay_secret = "sec"
        self._body = body if body is not None else {}
        self._ctx = ctx or {"kind": "admin"}
        self.error: tuple[int, str] | None = None
        self.json_body: dict | None = None
        self.status: int | None = None

    def _auth_ctx(self) -> dict:
        return self._ctx

    def _read_json(self):
        return self._body

    def _write_json(self, payload: dict, status: int = 200) -> None:
        self.json_body = payload
        self.status = status

    def send_error(self, code: int, msg: str = "") -> None:
        self.error = (code, msg)


@pytest.fixture
def host_env(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    for var in ("AGENTS_WORKSPACE", "AGENTS_WORKSPACE_ROOT", "AGENTS_MEMORY_DIR", "AGENTS_MEMORY_PATH"):
        monkeypatch.delenv(var, raising=False)
    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    ws = host.create(WS)
    return host, ws


@pytest.fixture
def authed(monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)


@pytest.fixture
def kernel(host_env):
    host, _ws = host_env
    k = Kernel(
        host=host,
        relay_config=None,
        include_harness_catalog=False,
        register_core_capabilities=False,
    )
    yield k
    k.close()


def call(h, method):
    assert mgmt._dispatch(h, method) is True
    return h


def _write_skill(ws, name: str, content: str) -> None:
    sdir = Path(ws.skills) / name
    sdir.mkdir(parents=True, exist_ok=True)
    (sdir / "SKILL.md").write_text(content, encoding="utf-8")


def _write_projection_skill(ws, name: str, content: str) -> None:
    """Replicated replica: bytes under skills/projection/<name>/ plus a manifest row."""
    root = Path(ws.skills)
    proj = root / "projection" / name
    proj.mkdir(parents=True, exist_ok=True)
    target = proj / "SKILL.md"
    target.write_text(content, encoding="utf-8")
    raw = content.encode("utf-8")
    manifest = {
        "version": 1,
        "files": {
            f"{name}/SKILL.md": {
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


# ---------------------------------------------------------------------------
# a) _skills_rows: description passthrough + quarantine hiding


def test_skills_rows_include_description_and_hide_quarantined(host_env):
    _host, ws = host_env
    _write_skill(ws, "good", GOOD_SKILL)
    _write_skill(ws, "broken", BROKEN_SKILL)
    _write_projection_skill(ws, "bad-sync", BAD_SYNC_SKILL)

    rows = mgmt._skills_rows(ws)
    names = [row["name"] for row in rows]
    assert "good" in names
    assert "broken" not in names
    assert "bad-sync" not in names
    good = next(row for row in rows if row["name"] == "good")
    assert good["description"] == "Good skill used for surface validation tests."


# ---------------------------------------------------------------------------
# b) skills.list binding


def test_b_skills_list_returns_description_and_omits_quarantined(kernel, host_env):
    _host, ws = host_env
    _write_skill(ws, "good", GOOD_SKILL)
    _write_skill(ws, "broken", BROKEN_SKILL)

    from klanker.abi_packs import _b_skills_list

    out = _b_skills_list(kernel, {}, None, {"workspace_id": WS})
    names = [row["name"] for row in out["skills"]]
    assert names == ["good"]
    assert out["skills"][0]["description"] == "Good skill used for surface validation tests."


# ---------------------------------------------------------------------------
# c) PUT /v1/klanker/skills/<name> validation semantics


def test_put_skill_invalid_frontmatter_422_and_no_write(host_env, authed):
    _host, ws = host_env
    h = call(H("/v1/klanker/skills/bad-skill", body={
        "workspace": WS, "content": "# No frontmatter at all\n",
    }), "PUT")
    assert h.error is None
    assert h.status == 422
    assert h.json_body["ok"] is False
    assert isinstance(h.json_body["issues"], list) and h.json_body["issues"]
    codes = {issue["code"] for issue in h.json_body["issues"]}
    assert "skill_missing_name" in codes
    assert not (Path(ws.skills) / "bad-skill" / "SKILL.md").exists()

    h = call(H("/v1/klanker/skills/bad-skill", body={
        "workspace": WS,
        "content": "---\nname: other\ndescription: Mismatched name against the directory.\n---\n# X\n",
    }), "PUT")
    assert h.status == 422
    assert h.json_body["ok"] is False
    codes = {issue["code"] for issue in h.json_body["issues"]}
    assert "skill_name_mismatch" in codes
    assert not (Path(ws.skills) / "bad-skill" / "SKILL.md").exists()


def test_put_skill_valid_frontmatter_200(host_env, authed):
    _host, ws = host_env
    content = "---\nname: bad-skill\ndescription: Valid skill written through the route.\n---\n# Bad Skill\n"
    h = call(H("/v1/klanker/skills/bad-skill", body={"workspace": WS, "content": content}), "PUT")
    assert h.error is None
    assert h.status == 200
    assert h.json_body["ok"] is True
    assert "warnings" not in h.json_body
    assert (Path(ws.skills) / "bad-skill" / "SKILL.md").read_text(encoding="utf-8") == content


def test_put_skill_short_description_200_with_warnings(host_env, authed):
    _host, ws = host_env
    content = "---\nname: weak-skill\ndescription: Too short.\n---\n# Weak\n"
    assert len("Too short.") < 20
    h = call(H("/v1/klanker/skills/weak-skill", body={"workspace": WS, "content": content}), "PUT")
    assert h.error is None
    assert h.status == 200
    assert h.json_body["ok"] is True
    warnings = h.json_body.get("warnings")
    assert warnings and any(w["code"] == "skill_description_weak" for w in warnings)
    assert (Path(ws.skills) / "weak-skill" / "SKILL.md").is_file()


# ---------------------------------------------------------------------------
# d) skills.write verb binding


def test_b_skills_write_rejects_invalid_frontmatter(kernel, host_env):
    _host, ws = host_env
    from klanker.abi_packs import _b_skills_write

    with pytest.raises(VerbError) as excinfo:
        _b_skills_write(
            kernel,
            {"name": "verb-skill", "content": "# no frontmatter\n"},
            None,
            {"workspace_id": WS},
        )
    err = excinfo.value
    assert err.code == "invalid_request"
    assert err.details.get("issues")
    assert not (Path(ws.skills) / "verb-skill" / "SKILL.md").exists()


def test_b_skills_write_accepts_valid_content(kernel, host_env):
    _host, ws = host_env
    from klanker.abi_packs import _b_skills_write

    content = "---\nname: verb-skill\ndescription: Verb-written skill for surface tests.\n---\n# Verb\n"
    out = _b_skills_write(
        kernel,
        {"name": "verb-skill", "content": content},
        None,
        {"workspace_id": WS},
    )
    assert out["name"] == "verb-skill"
    assert out["bytes"] == len(content.encode("utf-8"))
    assert (Path(ws.skills) / "verb-skill" / "SKILL.md").read_text(encoding="utf-8") == content


# ---------------------------------------------------------------------------
# e) POST /v1/specialists role validation


def test_post_specialist_rejects_admin_role(host_env, authed):
    host, ws = host_env
    host.ensure_owner_user()
    h = call(H("/v1/specialists", body={
        "workspace": WS, "slug": "badadmin", "role": "admin", "name": "Bad Admin",
    }), "POST")
    assert h.error is None
    assert h.status == 422
    assert h.json_body["ok"] is False
    assert isinstance(h.json_body["issues"], list) and h.json_body["issues"]
    codes = {issue["code"] for issue in h.json_body["issues"]}
    assert "specialist_invalid_role" in codes


def test_post_specialist_accepts_valid_payload(host_env, authed):
    host, ws = host_env
    host.ensure_owner_user()
    h = call(H("/v1/specialists", body={
        "workspace": WS, "slug": "accounting", "name": "Accounting",
        "system_prompt": "keep the books",
    }), "POST")
    assert h.error is None
    assert h.status == 201
    assert h.json_body["ok"] is True
    assert h.json_body["specialist"]["id"] == "accounting"
    assert h.json_body["specialist"]["role"] == "specialist"


# ---------------------------------------------------------------------------
# f) GET /v1/klanker/surface/health


def _assert_health_shape(payload: dict) -> None:
    assert "healthy" in payload
    budget = payload["rules_budget"]
    for key in ("lines", "max_lines", "chars", "max_chars", "truncated"):
        assert key in budget
    for key in ("quarantined", "skill_warnings", "issues"):
        assert key in payload


def test_surface_health_healthy_workspace(host_env, authed):
    _host, ws = host_env
    _write_skill(ws, "good", GOOD_SKILL)
    h = call(H(f"/v1/klanker/surface/health?workspace={WS}"), "GET")
    assert h.error is None
    assert h.status == 200
    payload = h.json_body
    _assert_health_shape(payload)
    assert payload["healthy"] is True
    assert payload["quarantined"] == []
    assert payload["skill_warnings"] == []
    assert payload["issues"] == []


def test_surface_health_quarantined_and_weak_skills_with_rules(host_env, authed):
    _host, ws = host_env
    _write_skill(ws, "good", GOOD_SKILL)
    _write_skill(ws, "broken", BROKEN_SKILL)
    _write_skill(ws, "weakling", "---\nname: weakling\ndescription: Tiny.\n---\n# Weak\n")
    rules_dir = Path(ws.rules)
    rules_dir.mkdir(parents=True, exist_ok=True)
    (rules_dir / "main.md").write_text("Always be terse.\nNever leak secrets.\n", encoding="utf-8")

    h = call(H(f"/v1/klanker/surface/health?workspace={WS}"), "GET")
    assert h.error is None
    assert h.status == 200
    payload = h.json_body
    _assert_health_shape(payload)
    assert payload["healthy"] is False
    assert "skills/broken/SKILL.md" in payload["quarantined"]
    assert "skills/weakling/SKILL.md" not in payload["quarantined"]
    weak = [w for w in payload["skill_warnings"] if w["path"] == "skills/weakling/SKILL.md"]
    assert weak and weak[0]["code"] == "skill_description_weak"
    budget = payload["rules_budget"]
    assert budget["lines"] == 2
    assert budget["chars"] > 0
    assert budget["truncated"] is False
    assert any(issue["path"] == "skills/broken/SKILL.md" for issue in payload["issues"])

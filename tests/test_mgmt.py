"""Live hub-link + session host switch management (agents-relay#43)."""
import hashlib
import json
import threading
import time

import pytest
from agents_store.db import connect
from agents_workspace import Host

from klanker import mgmt
from klanker import wssync


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    h = Host.from_env()
    h.dir.mkdir(parents=True, exist_ok=True)
    (h.clients).mkdir(parents=True, exist_ok=True)
    return h


def _write_hubs(host, rows):
    p = host.clients / "hubs.json"
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps({"hubs": rows}))


def test_hub_links_lists_public_metadata(host, monkeypatch):
    _write_hubs(host, {"h1": {"hub_url": "https://hub:8787",
                              "device_id": "dev-me", "label": "vps",
                              "connected_at": 5, "last_seq": 0}})
    monkeypatch.setattr(mgmt, "_runtime", lambda: None)
    out = mgmt.hub_links()
    assert out["links"][0]["hub_id"] == "h1"
    assert out["links"][0]["device_id"] == "dev-me"
    assert out["links"][0]["connected"] is False
    assert "token" not in json.dumps(out)


def test_parse_connect_pair_url_and_bare():
    url, code = mgmt._parse_connect(
        {"url": "https://hub.example:8787/#pair=ABCD-EF_12"})
    assert url == "https://hub.example:8787"
    assert code == "ABCD-EF_12"
    url, code = mgmt._parse_connect(
        {"url": "http://h:1", "code": "zz99"})
    assert (url, code) == ("http://h:1", "zz99")
    # no url / bad code -> rejected
    assert mgmt._parse_connect({"url": "ftp://x", "code": "ab1"}) == ("", "")
    assert mgmt._parse_connect({"url": "http://h"}) == ("http://h", "")


def test_hub_connect_redeems_persists_and_attaches(host, monkeypatch):
    monkeypatch.setattr(mgmt, "_hubs_path",
                        lambda: host.clients / "hubs.json")
    attached = []

    class _FakeRt:
        def _attach_new_hubs(self):
            attached.append(1)

        def client_connected(self, hid):
            return True

    monkeypatch.setattr(mgmt, "_runtime", lambda: _FakeRt())

    import agents_relay.channel_client as cc

    def fake_connect(url, cred, *, label=""):
        assert url == "https://hub:8787"
        assert cred == "ABCD"
        return {"hub_id": "hub1", "device_id": "dev-me",
                "ws": "w9", "reused": True,
                "hub_url": url, "label": label}

    monkeypatch.setattr(cc, "connect_hub", fake_connect)
    out = mgmt.hub_connect(
        {"url": "https://hub:8787/#pair=ABCD", "label": "vps"})
    assert out["ok"] is True
    assert out["hub_id"] == "hub1"
    assert out["ws"] == "w9"
    assert out["reused"] is True
    assert out["connected"] is True
    assert attached == [1]


def test_hub_connect_bad_body_400(host, monkeypatch):
    monkeypatch.setattr(mgmt, "_runtime", lambda: None)
    out = mgmt.hub_connect({"url": "https://h"})
    assert out["ok"] is False
    assert out["status"] == 400


def test_hub_disconnect_stops_client_and_drops_row(host, monkeypatch):
    _write_hubs(host, {"h1": {"hub_url": "http://h",
                              "device_id": "dev-me"}})
    stopped = []

    class _FakeRt:
        def detach_client(self, hid):
            stopped.append(hid)
            return True

    monkeypatch.setattr(mgmt, "_runtime", lambda: _FakeRt())

    import agents_relay.channel_client as cc
    gone = []
    monkeypatch.setattr(cc, "disconnect_hub",
                        lambda hid: gone.append(hid) or True)
    out = mgmt.hub_disconnect("h1")
    assert out["ok"] is True
    assert stopped == ["h1"]
    assert gone == ["h1"]


def test_detach_client_retires_workers(host, monkeypatch):
    rt = wssync.SyncRuntime()

    class _Client:
        hub_id = "h1"
        device_id = "dev-me"
        stopped = False

        def stop(self):
            self.stopped = True

    class _W:
        ws_id = "w1"
        closed = False

        def close(self):
            self.closed = True

    c = _Client()
    w = _W()
    rt._clients["h1"] = c
    rt._client_workers["h1"] = [w]
    assert rt.detach_client("h1") is True
    assert c.stopped is True
    assert w.closed is True
    assert "h1" not in rt._clients
    assert rt.detach_client("h1") is False


def test_session_host_switch_rebinds(host, tmp_path, monkeypatch):
    from klanker.session import bind_session, session_view

    ws = host.create("w1")
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    bind_session(conn, "s1", "dev-a")
    conn.close()
    monkeypatch.setattr(
        "klanker.session._lease_holder_for", lambda w, s: "")
    out = mgmt.session_host_switch("w1", "s1", "dev-b")
    assert out.get("host") == "dev-b"
    conn = connect(ws.dir / "store.db")
    try:
        assert session_view(conn, "s1")["host"] == "dev-b"
    finally:
        conn.close()


def test_session_host_switch_conflict_passthrough(host, monkeypatch):
    from klanker.session import bind_session

    ws = host.create("w1")
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    bind_session(conn, "s1", "dev-a")
    conn.close()
    monkeypatch.setattr(
        "klanker.session._lease_holder_for", lambda w, s: "dev-c")
    monkeypatch.setattr(
        "klanker.session._own_holder_id", lambda: "dev-a")
    out = mgmt.session_host_switch("w1", "s1", "dev-b")
    assert out["error"] == "lease_held"
    assert out["status"] == 409


def test_session_host_switch_unknown_ws_404(host):
    out = mgmt.session_host_switch("nope", "s1", "dev-b")
    assert out["status"] == 404


def test_ws_policy_changed_runs_reconcile(host, monkeypatch):
    calls = []

    class _FakeRt:
        def _reconcile_shares(self):
            calls.append(1)

    monkeypatch.setattr(mgmt, "_runtime", lambda: _FakeRt())
    mgmt.ws_policy_changed("w1")
    assert calls == [1]
    # no runtime -> silent no-op (never blocks a PATCH)
    monkeypatch.setattr(mgmt, "_runtime", lambda: None)
    mgmt.ws_policy_changed("w1")
    assert calls == [1]


class _HttpDouble:
    def __init__(self, path: str, *, ctx: dict | None = None, body: dict | None = None):
        self.path = path
        self.relay_secret = "sec"
        self._ctx = ctx if ctx is not None else {"kind": "admin"}
        self._body = body
        self.error = None
        self.json_body = None
        self.status = None

    def _auth_ctx(self):
        return self._ctx

    def _read_json(self):
        return self._body

    def send_error(self, code: int, msg: str = ""):
        self.error = (code, msg)

    def _write_json(self, payload: dict, status: int = 200):
        self.json_body = payload
        self.status = status


def test_user_memory_api_round_trip_and_device_denied(host, monkeypatch):
    owner = host.ensure_owner_user()
    with monkeypatch.context() as mp:
        mp.setattr("agents_relay.http_adapter._check_secret", lambda *_a, **_k: True)
        put = _HttpDouble(
            "/v1/klanker/user/memory/file",
            body={"path": "USER.md", "content": "# private\n"},
        )
        assert mgmt._dispatch(put, "PUT") is True
        assert put.status == 200
        assert (owner.memory / "USER.md").read_text(encoding="utf-8") == "# private\n"

        got = _HttpDouble("/v1/klanker/user/memory/file?path=USER.md")
        assert mgmt._dispatch(got, "GET") is True
        assert got.json_body["content"] == "# private\n"

        listed = _HttpDouble("/v1/klanker/user/memory")
        assert mgmt._dispatch(listed, "GET") is True
        assert {row["path"] for row in listed.json_body["files"]} == {"USER.md"}

        profile = _HttpDouble("/v1/klanker/user")
        assert mgmt._dispatch(profile, "GET") is True
        assert profile.json_body["user"]["id"] == owner.id

        traversal = _HttpDouble(
            "/v1/klanker/user/memory/file",
            body={"path": "../escape.md", "content": "no"},
        )
        assert mgmt._dispatch(traversal, "PUT") is True
        assert traversal.error[0] in (400, 403)
        assert not (owner.dir / "escape.md").exists()

        denied = _HttpDouble(
            "/v1/klanker/user/memory",
            ctx={"kind": "device", "role": "host", "device_id": "dev-host"},
        )
        assert mgmt._dispatch(denied, "GET") is True
        assert denied.error[0] == 403


def test_member_profile_self_service_and_operator_acl(host, monkeypatch):
    from agents_workspace.members import add_member, read_members

    ws = host.create("team")
    add_member(ws, "dev-guest", role="member")
    add_member(ws, "web", role="owner")
    with monkeypatch.context() as mp:
        mp.setattr("agents_relay.http_adapter._check_secret", lambda *_a, **_k: True)
        ctx = {
            "kind": "device",
            "role": "ws_member",
            "device_id": "dev-guest",
            "allowlist": frozenset({"team"}),
        }
        put = _HttpDouble(
            "/v1/workspaces/team/members/self/profile",
            ctx=ctx,
            body={"profile": {
                "display_name": "Guest",
                "language": "en",
                "tone": "concise",
                "style_note": "direct",
            }},
        )
        assert mgmt._dispatch(put, "PUT") is True
        assert put.status == 200
        row = next(row for row in read_members(ws) if row["id"] == "dev-guest")
        assert row["profile"]["display_name"] == "Guest"
        assert row["profile"]["tone"] == "concise"

        other = _HttpDouble(
            "/v1/workspaces/team/members/web/profile",
            ctx=ctx,
            body={"profile": {"display_name": "pwned"}},
        )
        assert mgmt._dispatch(other, "PUT") is True
        assert other.error[0] == 403

        cookie = _HttpDouble(
            "/v1/workspaces/team/members/self/profile",
            ctx={"kind": "cookie", "user": "web"},
        )
        assert mgmt._dispatch(cookie, "GET") is True
        assert cookie.json_body["member"]["id"] == "web"

        host_device = _HttpDouble(
            "/v1/workspaces/team/members/dev-guest/profile",
            ctx={"kind": "device", "role": "host", "device_id": "dev-host"},
            body={"profile": {"display_name": "Edited", "tone": "terse"}},
        )
        assert mgmt._dispatch(host_device, "PUT") is True
        assert host_device.status == 200
        assert host_device.json_body["profile"]["display_name"] == "Edited"

        invalid = _HttpDouble(
            "/v1/workspaces/team/members/dev-guest/profile",
            body={"profile": {"display_name": "x", "password": "no"}},
        )
        assert mgmt._dispatch(invalid, "PUT") is True
        assert invalid.error[0] == 400


def test_member_profile_cookie_self_never_falls_back_to_owner(host, monkeypatch):
    from agents_workspace.members import add_member

    ws = host.create("team-owner-fallback")
    owner = host.ensure_owner_user()
    add_member(ws, owner.id, role="owner")
    with monkeypatch.context() as mp:
        mp.setattr("agents_relay.http_adapter._check_secret", lambda *_a, **_k: True)
        req = _HttpDouble(
            "/v1/workspaces/team-owner-fallback/members/self/profile",
            ctx={"kind": "cookie", "user": "web"},
        )
        assert mgmt._dispatch(req, "GET") is True
        assert req.error[0] == 404
        assert "no member binding" in req.error[1]


def test_hub_connect_persists_owner_link_marker(host, monkeypatch):
    """The redeem discriminates owner-fleet pairings from ws-invite links:
    only the former may ever carry the owner user plane (klanker user-sync
    reconcile reads the marker — ws_member credentials must never authorize
    it)."""
    monkeypatch.setattr(mgmt, "_hubs_path",
                        lambda: host.clients / "hubs.json")
    monkeypatch.setattr(mgmt, "_runtime", lambda: None)

    import agents_relay.channel_client as cc

    def make_fake(ws_grant):
        def fake_connect(url, cred, *, label=""):
            rows = json.loads((host.clients / "hubs.json").read_text()) \
                if (host.clients / "hubs.json").exists() else {"hubs": {}}
            rows["hubs"]["hub1"] = {
                "hub_url": url, "device_id": "dev-me", "label": label,
                "last_seq": 0, "connected_at": 1}
            (host.clients / "hubs.json").write_text(json.dumps(rows))
            return {"hub_id": "hub1", "device_id": "dev-me",
                    "ws": ws_grant, "reused": False,
                    "hub_url": url, "label": label}
        return fake_connect

    monkeypatch.setattr(cc, "connect_hub", make_fake("ws-abc"))
    out = mgmt.hub_connect({"url": "https://hub:8787/#pair=ABCD"})
    assert out["ok"] is True
    rows = json.loads((host.clients / "hubs.json").read_text())["hubs"]
    assert rows["hub1"]["owner_link"] is False

    monkeypatch.setattr(cc, "connect_hub", make_fake(""))
    out = mgmt.hub_connect({"url": "https://hub:8787/#pair=ABCD"})
    assert out["ok"] is True
    rows = json.loads((host.clients / "hubs.json").read_text())["hubs"]
    assert rows["hub1"]["owner_link"] is True


def test_generated_projection_is_not_a_management_write_surface(tmp_path):
    target, status, err = mgmt._safe_source_write_rel(tmp_path, "projection/x.md")
    assert target is None
    assert status == 400
    assert "generated" in err

    ws = type("Ws", (), {"skills": tmp_path / "skills"})()
    target, status, err = mgmt._skill_md_path(ws, "Projection")
    assert target is None
    assert status == 400
    assert "generated" in err


def test_projection_winning_skill_delete_is_refused_without_unlinking(tmp_path):
    from klanker.abi_packs import _b_skills_delete
    from klanker.kernel.errors import VerbError

    ws = type("Ws", (), {"skills": tmp_path / "skills"})()
    source = ws.skills / "deploy" / "SKILL.md"
    source.parent.mkdir(parents=True)
    source.write_text("stale source", encoding="utf-8")
    generated = ws.skills / "projection" / "deploy" / "SKILL.md"
    generated.parent.mkdir(parents=True)
    body = b"replicated winner"
    generated.write_bytes(body)
    ms = int(time.time() * 1000) + 10000
    manifest = {
        "version": 1,
        "files": {
            "deploy/SKILL.md": {
                "ord": f"{ms:013d}.00000.nodeRemote",
                "ms": ms,
                "deleted": False,
                "host": "nodeRemote",
                "sha256": hashlib.sha256(body).hexdigest(),
                "encoding": "utf-8",
                "size": len(body),
                "mtime_ms": ms,
            },
        },
    }
    (ws.skills / "projection" / "index.json").write_text(
        json.dumps(manifest), encoding="utf-8")

    class Kernel:
        def _workspace(self, _ref):
            return ws

    with pytest.raises(VerbError) as raised:
        _b_skills_delete(Kernel(), {"name": "deploy"}, None, {"workspace_id": "ws"})
    assert raised.value.code == "conflict"
    assert source.is_file()
    assert generated.is_file()


def test_workspace_home_endpoint_marks_home(host):
    class FakeHandler:
        relay_secret = "secret"
        config = None

        class _Headers:
            def get(self, name, default=""):
                return "secret" if name in ("X-Relay-Secret", "Authorization") else default

        headers = _Headers()

        def __init__(self):
            self.rows = []
            self.errors = []

        def _auth_ctx(self):
            return {"kind": "operator"}

        def _read_json(self):
            return {}

        def _write_json(self, row, status=200):
            self.rows.append((status, row))

        def send_error(self, status, message=""):
            self.errors.append((status, message))

    ws = host.create("home-alpha")
    h = FakeHandler()
    mgmt._post(h, f"/v1/klanker/workspaces/{ws.id}/home", {})
    assert h.errors == []
    assert h.rows[0][0] == 200
    assert h.rows[0][1]["ok"] is True
    assert h.rows[0][1]["home_workspace"] == ws.id
    assert h.rows[0][1]["workspace"]["is_home"] is True
    assert host.home_workspace_id() == ws.id

    class DeviceHandler(FakeHandler):
        def _auth_ctx(self):
            return {"kind": "device"}

    device = DeviceHandler()
    mgmt._post(device, f"/v1/klanker/workspaces/{ws.id}/home", {})
    assert device.errors and device.errors[0][0] == 403

    missing = FakeHandler()
    mgmt._post(missing, "/v1/klanker/workspaces/nope/home", {})
    assert missing.errors and missing.errors[0][0] == 404


def test_routine_rows_include_scope_and_run_history(host):
    from klanker.routine import add_routine, record_schedule_run_datom

    ws = host.create("routine-alpha", label="Routine Alpha")
    job = add_routine(
        name="backup-check",
        prompt="check backups",
        user="felix",
        cron="0 8 * * *",
        ws=ws,
    )
    record_schedule_run_datom(
        ws,
        name="backup-check",
        minute="2026-01-01T08:00",
        status="delivered",
        reply_summary="backup ok",
        fired_at="2026-01-01T08:00:01Z",
        fired_by="host-a",
        one_shot=True,
    )
    personal = add_routine(
        name="morning-briefing",
        prompt="brief me",
        user="felix",
        cron="30 7 * * *",
        scope="user",
    )

    rows = mgmt._routine_rows(scope="all")
    by_name = {row["name"]: row for row in rows}
    assert by_name["backup-check"]["scope"] == "workspace"
    assert by_name["backup-check"]["workspace"] == "routine-alpha"
    assert by_name["backup-check"]["last_run"]["status"] == "delivered"
    assert by_name["backup-check"]["last_run"]["fired_by"] == "host-a"
    assert by_name["backup-check"]["recent_runs"][0]["reply_summary"] == "backup ok"
    assert by_name["morning-briefing"]["scope"] == "user"
    assert by_name["morning-briefing"]["last_run"] is None

    from klanker.routine import record_user_schedule_run_datom

    record_user_schedule_run_datom(
        name="morning-briefing",
        minute="2026-01-01T07:30",
        status="delivered",
        reply_summary="briefing sent",
        fired_at="2026-01-01T07:30:01Z",
        fired_by="host-a",
        one_shot=True,
    )
    user_rows = {row["name"]: row for row in mgmt._routine_rows(scope="user")}
    assert user_rows["morning-briefing"]["last_run"]["status"] == "delivered"
    assert user_rows["morning-briefing"]["recent_runs"][0]["reply_summary"] == "briefing sent"

    assert [row["name"] for row in mgmt._routine_rows(scope="user")] == ["morning-briefing"]
    assert "morning-briefing" not in {row["name"] for row in mgmt._routine_rows(scope="workspace")}
    assert job["scope"] == "workspace"
    assert personal["scope"] == "user"


def test_workspace_omnisearch_endpoint_maps_hits_and_planes(host, monkeypatch):
    ws = host.create("omni-alpha")
    import agents_memory.omnisearch as omni

    def fake_search(query, limit=20, workspace=None):
        assert query == "roadmap"
        assert workspace.id == ws.id
        assert limit == 12
        return {"ok": True, "hits": [
            {"plane": "memory", "id": "m1", "title": "Roadmap memory",
             "snippet": "mission control", "score": 0.9, "ref": "mem/roadmap"},
            {"plane": "docs", "id": "d1", "title": "Docs",
             "snippet": "ctrl-k", "score": 0.4, "ref": "docs/x.md"},
        ]}

    monkeypatch.setattr(omni, "omnisearch", fake_search)
    monkeypatch.setattr("agents_relay.http_adapter._check_secret", lambda *_a, **_k: True)
    req = _HttpDouble(f"/v1/workspaces/{ws.id}/omnisearch?q=roadmap&limit=12")
    assert mgmt._dispatch(req, "GET") is True
    assert req.error is None
    assert req.status == 200
    assert req.json_body["workspace"] == ws.id
    assert req.json_body["results"][0] == {
        "source": "memory", "title": "Roadmap memory", "path": "mem/roadmap",
        "snippet": "mission control", "score": 0.9,
    }
    assert req.json_body["results"][1]["source"] == "docs"

    empty = _HttpDouble(f"/v1/workspaces/{ws.id}/omnisearch?q=")
    assert mgmt._dispatch(empty, "GET") is True
    assert empty.status == 200
    assert empty.json_body["results"] == []


def test_workspace_omnisearch_optional_plane_failure_is_soft_503(host, monkeypatch):
    ws = host.create("omni-beta")
    import agents_memory.omnisearch as omni

    def broken(*_args, **_kwargs):
        raise RuntimeError("plane down")

    monkeypatch.setattr(omni, "omnisearch", broken)
    monkeypatch.setattr("agents_relay.http_adapter._check_secret", lambda *_a, **_k: True)
    req = _HttpDouble(f"/v1/workspaces/{ws.id}/omnisearch?q=roadmap")
    assert mgmt._dispatch(req, "GET") is True
    assert req.status == 503
    assert req.json_body["ok"] is False
    assert req.json_body["results"] == []
    assert "plane down" in req.json_body["error"]


def test_workspace_jobs_list_and_cancel_contract(host, monkeypatch):
    ws = host.create("jobs-alpha")
    rows = [{
        "id": "job-1", "status": "running", "goal": "ship it",
        "created_at": "2026-01-01T00:00:00Z", "persona": "default",
    }]
    import agents_relay.coding_jobs as coding_jobs

    monkeypatch.setattr(coding_jobs, "list_jobs", lambda _ws: list(rows))
    monkeypatch.setattr(coding_jobs, "get_job", lambda _ws, job_id: dict(rows[0]) if job_id == "job-1" else None)
    monkeypatch.setattr("agents_relay.http_adapter._check_secret", lambda *_a, **_k: True)

    class Store:
        def __init__(self):
            self.rec = type("Rec", (), {"status": "running", "result": ""})()

        def get(self, *_args, **_kwargs):
            return self.rec

        def put(self, rec, persona=""):
            self.rec = rec

    store = Store()
    monkeypatch.setattr(mgmt, "_workspace_job_store", lambda _ws: store)
    listed = _HttpDouble(f"/v1/workspaces/{ws.id}/jobs")
    assert mgmt._dispatch(listed, "GET") is True
    assert listed.status == 200
    assert listed.json_body["jobs"][0]["status"] == "running"
    assert listed.json_body["jobs"][0]["prompt"] == "ship it"

    cancel = _HttpDouble(f"/v1/workspaces/{ws.id}/jobs/job-1/cancel")
    assert mgmt._dispatch(cancel, "POST") is True
    assert cancel.error is None
    assert cancel.status == 200
    assert cancel.json_body["job"]["status"] == "cancelled"
    assert store.rec.status == "cancelled"

    conflict = _HttpDouble(f"/v1/workspaces/{ws.id}/jobs/job-1/cancel")
    rows[0]["status"] = "done"
    assert mgmt._dispatch(conflict, "POST") is True
    assert conflict.error[0] == 409


def test_workspace_jobs_include_supervised_orchestrator_rows(host, monkeypatch):
    ws = host.create("jobs-orch")
    from agents_relay.run_supervisor import RunSupervisor

    supervisor = RunSupervisor(ws.relay_state / "runs")
    supervisor.register(
        "orch-job-1",
        pid=0,
        ws_id=ws.id,
        persona="nova",
        session_id="sess-1",
        mode="background",
        mission_id="m1",
        specialist_id="nova",
        title="inspect ledger",
        trigger_id="cron-1",
    )
    supervisor.update_progress(
        "orch-job-1",
        step_summary="collecting rows",
        turn_entry={"id": "turn-1", "title": "collect", "steps": [{"title": "read", "status": "done"}]},
        artifact={"name": "ledger.md"},
    )
    monkeypatch.setattr("agents_relay.http_adapter._check_secret", lambda *_a, **_k: True)
    import agents_relay.coding_jobs as coding_jobs

    monkeypatch.setattr(coding_jobs, "list_jobs", lambda _ws: [])
    listed = _HttpDouble(f"/v1/workspaces/{ws.id}/jobs")
    assert mgmt._dispatch(listed, "GET") is True
    assert listed.status == 200
    row = listed.json_body["jobs"][0]
    assert row["id"] == "orch-job-1"
    assert row["mission_id"] == "m1"
    assert row["specialist_id"] == "nova"
    assert row["trigger_id"] == "cron-1"
    assert row["step_summary"] == "collecting rows"
    assert row["turns"][0]["steps"][0]["title"] == "read"
    assert row["artifacts"][0]["name"] == "ledger.md"

    import agents_relay.web as relay_web
    from agents_relay.run_journal import RunJournal

    journal = RunJournal(ws.relay_state / "runs")
    entry = {
        "cancel": threading.Event(),
        "done": False,
        "cond": threading.Condition(),
        "journal": journal,
        "supervisor": supervisor,
        "meta": {"workspace": ws.id, "session": "sess-1", "persona": "nova"},
    }
    with relay_web._ACTIVE_LOCK:
        relay_web._ACTIVE["orch-job-1"] = entry
    try:
        cancel = _HttpDouble(f"/v1/workspaces/{ws.id}/jobs/orch-job-1/cancel")
        assert mgmt._dispatch(cancel, "POST") is True
    finally:
        with relay_web._ACTIVE_LOCK:
            relay_web._ACTIVE.pop("orch-job-1", None)
        journal.close_run("orch-job-1")
    assert cancel.error is None
    assert cancel.status == 200
    assert cancel.json_body["job"]["status"] == "canceled"
    terminal = supervisor.get_run("orch-job-1")
    assert terminal is not None
    assert terminal["status"] == "canceled"


def test_other_agent_apps_are_listed_and_switched(tmp_path, monkeypatch):
    from pathlib import Path

    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    (tmp_path / ".cursor").mkdir()

    class _Request:
        def __init__(self, body=None):
            self.body, self.status, self.payload = body, 0, None

        def _read_json(self):
            return self.body

        def _write_json(self, payload, status):
            self.payload, self.status = payload, status

        def send_error(self, status, message=""):
            self.status = status

    def post(body):
        h = _Request(body)
        mgmt._post(h, "/v1/klanker/apps", {})
        return h

    h = _Request()
    mgmt._get(h, "/v1/klanker/apps", {})
    cursor = next(a for a in h.payload["apps"] if a["id"] == "cursor")
    assert cursor["connected"] is False

    out = post({"app": "cursor", "connected": True})
    assert out.payload["apps"][0]["connected"] is True
    assert "agents-memory" in (tmp_path / ".cursor" / "mcp.json").read_text()
    assert post({"app": "cursor", "connected": False}).payload["apps"][0]["tools"] == []
    assert post({"app": "cursor", "connected": "no"}).status == 400
    assert post({"app": "nothing", "connected": True}).status == 404

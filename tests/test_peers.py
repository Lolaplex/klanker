"""Peer-to-peer workspace sharing: two hubs in one process, fake transport."""
from __future__ import annotations

import base64
import copy
import hashlib
import json
import os
import time
from contextlib import contextmanager
from pathlib import Path

import pytest
from agents_keys.frames import sign_frame
from agents_store import mission_store
from agents_store.db import connect
from agents_workspace import Host

from klanker import peers
from klanker.migrate import project_memory
from klanker.onboarding import key_slug, mint_user_did
from klanker.store_domains import ensure_domains


def _decode_code(code: str) -> dict:
    raw = code.removeprefix("klanker-share:")
    raw += "=" * (-len(raw) % 4)
    return json.loads(base64.urlsafe_b64decode(raw.encode()).decode())


def _encode_code(data: dict) -> str:
    blob = json.dumps(data, separators=(",", ":"), sort_keys=True).encode()
    return "klanker-share:" + base64.urlsafe_b64encode(blob).decode().rstrip("=")


@contextmanager
def store(ws):
    conn = connect(ws.dir / "store.db", check_same_thread=False)
    ensure_domains(conn)
    try:
        yield conn
    finally:
        conn.close()


class Pair:
    """Two (or three) independent hosts, wired together by a fake transport."""

    def __init__(self, root: Path, count: int = 2):
        self.root = root
        self.hosts = []
        self.users = {}
        self.names = {}
        self.by_url = {}
        self.seen_frames = []
        letters = "abc"
        for index in range(count):
            letter = letters[index]
            host = Host.open(root / f"host-{letter}")
            host.create("home", label="Home")
            host.set_home_workspace("home")
            user = host.ensure_owner_user()
            did = mint_user_did(host, user.id)
            name = f"Person {letter.upper()}"
            host.update_user(user.id, did=did, display_name=name)
            self.hosts.append(host)
            self.users[letter] = user.id
            self.names[letter] = name
            self.by_url[f"https://{letter}.test"] = host
        self.a = self.hosts[0]
        self.b = self.hosts[1]
        self.a_uid = self.users["a"]
        self.b_uid = self.users["b"]
        self.a.create("w1", label="Shared workspace")

    def transport(self, url: str, path: str, frame: dict):
        self.seen_frames.append((url, path, copy.deepcopy(frame)))
        host = self.by_url[url.rstrip("/")]
        return peers.handle_peer_request(host, "POST", path, frame, remote_addr="192.0.2.20")

    def invite(self, target_uid: str | None = None) -> str:
        return peers.create_invite(
            self.a, "w1", target_uid or self.b_uid,
            advertised_url="https://a.test")["code"]

    def join(self, code: str | None = None):
        return peers.join_share(self.b, code or self.invite(), transport=self.transport)

    def sync(self):
        return peers.sync_once(self.b, "w1", self.a_uid, transport=self.transport)


@pytest.fixture
def pair(tmp_path):
    return Pair(tmp_path)


def node(host) -> str:
    return str(host.host_id())


def write_memory(host, ws_id: str, rel: str, text: str) -> None:
    ws = host.workspace(ws_id)
    path = ws.memory / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    with store(ws) as conn:
        project_memory(conn, ws.dir, node=node(host))


def delete_memory(host, ws_id: str, rel: str) -> None:
    ws = host.workspace(ws_id)
    (ws.memory / rel).unlink()
    with store(ws) as conn:
        project_memory(conn, ws.dir, node=node(host))


def read_memory(host, ws_id: str, rel: str) -> str:
    return (host.workspace(ws_id).memory / rel).read_text(encoding="utf-8")


def add_task(host, ws_id: str, title: str, *, goal: str = "", status: str = "active",
             mission_id: str | None = None, now: str = "2024-01-01T00:00:00+00:00") -> str:
    with store(host.workspace(ws_id)) as conn:
        return mission_store.create_mission(
            conn, title=title, goal=goal, status=status, workspace_id=ws_id,
            auto_managed=False, mission_id=mission_id, now=now)["mission_id"]


def get_task(host, ws_id: str, mission_id: str) -> dict:
    with store(host.workspace(ws_id)) as conn:
        row = mission_store.get_mission(conn, mission_id)
    assert row is not None
    return row


def update_task(host, ws_id: str, mission_id: str, *, now: str, **fields) -> None:
    with store(host.workspace(ws_id)) as conn:
        mission_store.update_mission(conn, mission_id, now=now, actor="test", **fields)


def peers_file(host, ws_id: str) -> dict:
    return json.loads((host.workspace(ws_id).dir / "peers.json").read_text(encoding="utf-8"))


def test_invite_preview_code_and_stored_hash(pair, monkeypatch):
    monkeypatch.delenv("AGENTS_RELAY_PUBLIC_URL", raising=False)
    write_memory(pair.a, "w1", "notes/alpha.md", "# Alpha\n")
    task_id = add_task(pair.a, "w1", "shared task", goal="finish it")
    pair.a.update_workspace(
        "w1", repos=[{"slug": "org/app", "url": "https://example.com/org/app.git", "checkout_mode": "shared"}])

    out = peers.create_invite(pair.a, "w1", pair.b_uid, advertised_url="https://a.test")
    assert out["ok"] is True
    assert out["code"].startswith("klanker-share:")
    invite = _decode_code(out["code"])
    assert invite["v"] == 1
    assert invite["url"] == "https://a.test"
    assert invite["ws"] == "w1"
    assert invite["label"] == "Shared workspace"
    assert invite["from"]["uid"] == pair.a_uid
    assert invite["from"]["name"] == "Person A"
    assert invite["from"]["did"].startswith("did:key:")
    assert invite["to"] == pair.b_uid
    assert len(invite["token"]) >= 32

    raw = (pair.a.workspace("w1").dir / "peers.json").read_text(encoding="utf-8")
    assert invite["token"] not in raw
    assert hashlib.sha256(invite["token"].encode()).hexdigest() in raw

    overview = peers.people_overview(pair.a, "w1")
    assert overview["me"] == {"uid": pair.a_uid, "name": "Person A"}
    assert overview["people"][0]["uid"] == pair.b_uid
    assert overview["people"][0]["state"] == "invited"
    assert overview["shares"] == {"memory": ["notes/alpha.md"], "tasks": 1, "repos": ["org/app"]}
    assert task_id


def test_invite_without_advertised_url_and_home_workspace_refused(pair, monkeypatch):
    for key in ("AGENTS_RELAY_PUBLIC_URL", "KLANKER_PUBLIC_URL", "AGENTS_RELAY_URL"):
        monkeypatch.delenv(key, raising=False)
    with pytest.raises(peers.PeerError) as no_url:
        peers.create_invite(pair.a, "w1", pair.b_uid)
    assert no_url.value.status == 409
    assert "advertised" in str(no_url.value).lower()

    with pytest.raises(peers.PeerError) as home:
        peers.create_invite(pair.a, "home", pair.b_uid, advertised_url="https://a.test")
    assert home.value.status == 400


def test_join_exchanges_memory_tasks_repos_and_both_directions(pair):
    write_memory(pair.a, "w1", "notes/alpha.md", "# Alpha\nfrom a\n")
    task_id = add_task(pair.a, "w1", "alpha task", goal="build it")
    pair.a.update_workspace(
        "w1", repos=[{"slug": "org/app", "url": "https://example.com/org/app.git", "checkout_mode": "shared"}])

    out = pair.join()
    assert out["ok"] is True
    assert pair.b.workspace_exists("w1")
    assert pair.b.workspace("w1").label == "Shared workspace"
    assert read_memory(pair.b, "w1", "notes/alpha.md") == "# Alpha\nfrom a\n"
    copied = get_task(pair.b, "w1", task_id)
    assert copied["meta"]["title"] == "alpha task"
    assert copied["meta"]["goal"] == "build it"
    assert peers.people_overview(pair.a, "w1")["people"][0]["state"] == "active"
    assert peers.people_overview(pair.b, "w1")["people"][0]["state"] == "active"
    assert peers.people_overview(pair.b, "w1")["repos_from_people"] == [
        {"name": "org/app", "url": "https://example.com/org/app.git"}]

    write_memory(pair.b, "w1", "notes/beta.md", "# Beta\nfrom b\n")
    pair.sync()
    assert read_memory(pair.a, "w1", "notes/beta.md") == "# Beta\nfrom b\n"

    second = add_task(pair.a, "w1", "second task", goal="ship it")
    pair.sync()
    assert get_task(pair.b, "w1", second)["meta"]["goal"] == "ship it"


def test_join_rejects_wrong_user_id_before_any_call(pair):
    invite = _decode_code(pair.invite())
    invite["to"] = "u_somebodyelse"
    with pytest.raises(peers.PeerError) as exc:
        peers.join_share(pair.b, _encode_code(invite), transport=pair.transport)
    assert exc.value.status == 403
    assert str(exc.value) == "this invitation is for somebody else"
    assert pair.seen_frames == []


def test_join_rejects_conflicting_existing_workspace(pair):
    pair.b.create("w1", label="Another workspace")
    with pytest.raises(peers.PeerError) as exc:
        pair.join()
    assert exc.value.status == 409


def test_used_and_expired_invite_tokens_are_rejected(pair, monkeypatch):
    used = pair.invite()
    pair.join(used)
    thief = Host.open(pair.root / "host-thief")
    user = thief.ensure_owner_user()
    thief.update_user(user.id, did=mint_user_did(thief, user.id), display_name="Thief")
    state = {"memory": {}, "tasks": {}, "repos": [], "names": {}}
    monkeypatch.setenv("AGENTS_KEYS_DIR", str(thief.keys))
    frame = sign_frame(key_slug(user.id), "peer-join", {
        "ws": "w1", "from": pair.b_uid, "to": pair.a_uid, "ts": time.time() + 1, "full": True,
        "token": _decode_code(used)["token"], "base_hash": "x", "state": state})
    monkeypatch.delenv("AGENTS_KEYS_DIR")
    status, _answer = peers.handle_peer_request(pair.a, "POST", "/v1/peer/join", frame, remote_addr="192.0.2.40")
    assert status == 403

    fresh = Pair(pair.root / "expired")
    code = fresh.invite()
    path = fresh.a.workspace("w1").dir / "peers.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    data["people"][fresh.b_uid]["expires_at"] = time.time() - 1
    path.write_text(json.dumps(data), encoding="utf-8")
    with pytest.raises(peers.PeerError) as expired:
        peers.join_share(fresh.b, code, transport=fresh.transport)
    assert expired.value.status == 403


def test_foreign_did_and_replayed_frame_are_rejected(pair, monkeypatch):
    pair.join()
    pair.sync()

    foreign = Host.open(pair.root / "host-foreign")
    foreign.create("home", label="Home")
    user = foreign.ensure_owner_user(display_name="Foreign")
    foreign.update_user(user.id, did=mint_user_did(foreign, user.id), display_name="Foreign")
    monkeypatch.setenv("AGENTS_KEYS_DIR", str(foreign.keys))
    frame = sign_frame(key_slug(user.id), "peer-sync", {
        "ws": "w1", "from": pair.b_uid, "to": pair.a_uid, "ts": time.time(),
        "state": {"memory": {}, "tasks": {}, "repos": []}, "base_hash": "x",
    })
    status, _payload = peers.handle_peer_request(
        pair.a, "POST", "/v1/peer/sync", frame, remote_addr="192.0.2.21")
    assert status == 403

    replay = next(frame for _url, path, frame in reversed(pair.seen_frames) if path == "/v1/peer/sync")
    status, _payload = peers.handle_peer_request(
        pair.a, "POST", "/v1/peer/sync", copy.deepcopy(replay), remote_addr="192.0.2.20")
    assert status == 403


def test_memory_conflict_places_versions_and_deletion(pair):
    write_memory(pair.a, "w1", "notes/shared.md", "start\nmiddle\nend\n")
    write_memory(pair.a, "w1", "notes/deleteme.md", "temporary\n")
    pair.join()

    write_memory(pair.a, "w1", "notes/shared.md", "start\nmiddle\nend\na only\n")
    write_memory(pair.b, "w1", "notes/shared.md", "b only\nstart\nmiddle\nend\n")
    pair.sync()
    merged = read_memory(pair.a, "w1", "notes/shared.md")
    assert "a only" in merged and "b only" in merged
    assert read_memory(pair.b, "w1", "notes/shared.md") == merged
    kept = [path.read_text(encoding="utf-8") for path in
            (pair.a.workspace("w1").memory / ".versions").glob("notes/shared.md.*")]
    assert sorted(kept) == ["b only\nstart\nmiddle\nend\n", "start\nmiddle\nend\na only\n"]

    write_memory(pair.a, "w1", "notes/shared.md", merged.replace("middle", "middle a"))
    write_memory(pair.b, "w1", "notes/shared.md", merged.replace("middle", "middle b"))
    pair.sync()
    conflicted = read_memory(pair.a, "w1", "notes/shared.md")
    assert "middle a" in conflicted and "middle b" in conflicted
    versions_a = sorted((pair.a.workspace("w1").memory / ".versions").glob("notes/shared.md.*"))
    versions_b = sorted((pair.b.workspace("w1").memory / ".versions").glob("notes/shared.md.*"))
    assert len(versions_a) >= 2
    assert len(versions_b) >= 2
    assert any(pair.a_uid in path.name for path in versions_a)
    assert any(pair.b_uid in path.name for path in versions_a)
    assert read_memory(pair.b, "w1", "notes/shared.md") == conflicted

    delete_memory(pair.b, "w1", "notes/deleteme.md")
    pair.sync()
    assert not (pair.a.workspace("w1").memory / "notes/deleteme.md").exists()
    assert not (pair.b.workspace("w1").memory / "notes/deleteme.md").exists()


def test_concurrent_tasks_merge_new_different_and_same_task_fields(pair):
    base_id = add_task(pair.a, "w1", "base title", goal="base goal", now="2024-01-01T00:00:00+00:00")
    pair.join()

    update_task(pair.a, "w1", base_id, title="title from a", now="2024-01-02T00:00:00+00:00")
    update_task(pair.b, "w1", base_id, status="done", now="2024-01-03T00:00:00+00:00")
    a_new = add_task(pair.a, "w1", "a new", now="2024-01-02T00:00:00+00:00")
    b_new = add_task(pair.b, "w1", "b new", now="2024-01-02T00:00:00+00:00")
    pair.sync()

    for host in (pair.a, pair.b):
        merged = get_task(host, "w1", base_id)["meta"]
        assert merged["title"] == "title from a"
        assert merged["status"] == "done"
        assert get_task(host, "w1", a_new)["meta"]["title"] == "a new"
        assert get_task(host, "w1", b_new)["meta"]["title"] == "b new"

    update_task(pair.a, "w1", base_id, title="older title", now="2024-01-04T00:00:00+00:00")
    update_task(pair.b, "w1", base_id, title="newer title", now="2024-01-05T00:00:00+00:00")
    pair.sync()
    assert get_task(pair.a, "w1", base_id)["meta"]["title"] == "newer title"
    assert get_task(pair.b, "w1", base_id)["meta"]["title"] == "newer title"


def test_leave_from_inviting_and_joined_side_keeps_copies(pair):
    write_memory(pair.a, "w1", "notes/kept.md", "kept\n")
    pair.join()

    peers.end_share(pair.a, "w1", pair.b_uid)
    with pytest.raises(peers.PeerError) as exc:
        pair.sync()
    assert exc.value.status == 410
    assert peers.people_overview(pair.b, "w1")["people"][0]["state"] == "left"
    assert read_memory(pair.a, "w1", "notes/kept.md") == "kept\n"
    assert read_memory(pair.b, "w1", "notes/kept.md") == "kept\n"

    fresh = Pair(pair.root / "leave-joiner")
    fresh.join()
    peers.end_share(fresh.b, "w1", fresh.a_uid, transport=fresh.transport)
    assert peers.people_overview(fresh.a, "w1")["people"][0]["state"] == "left"
    assert peers.people_overview(fresh.b, "w1")["people"][0]["state"] == "left"


def test_allow_list_excludes_private_memory_and_all_nonshared_kinds(pair, monkeypatch):
    ws = pair.a.workspace("w1")
    forbidden = {
        "USER.md": "user memory marker",
        "SOUL.md": "soul marker",
        "persona/PERSONA.md": "persona name marker",
        "private/secret.md": "private memory marker",
        "projection/out.md": "projection marker",
        "staging/inbox.md": "staging marker",
        "user/profile.md": "user dir marker",
        "personas/persona.md": "personas marker",
        ".versions/old.md": "versions marker",
        "notes/typed.md": "---\ntype: user\n---\ntyped user marker\n",
        "notes/data.yaml": "yaml marker",
    }
    for rel, text in forbidden.items():
        path = ws.memory / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    write_memory(pair.a, "w1", "notes/ok.md", "ordinary shared memory")
    for rel, marker in {
        "traces/chat.jsonl": "chat transcript marker",
        "sessions/session.json": "session marker",
        "agents/agent.json": "agent marker",
        "teams/team.json": "team marker",
        "models/model.json": "model marker",
        "permissions/permission.json": "permission marker",
        "files/file.txt": "workspace file marker",
        "devices/device.json": "device marker",
    }.items():
        path = ws.dir / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(marker, encoding="utf-8")

    task_id = add_task(pair.a, "w1", "curated", goal="only the goal")
    with store(ws) as conn:
        mission_store.add_link(conn, task_id, kind="thread", ref="chat id marker")
        mission_store.add_milestone(conn, task_id, kind="note", text="milestone marker")
        mission_store.add_participant(conn, task_id, "participant marker")
        mission_store.set_summary(conn, task_id, decisions=["summary marker"])

    import agents_memory.redact as redact
    calls = []
    original = redact.redact_secrets

    def spy(text):
        calls.append(text)
        return original(text)

    monkeypatch.setattr(redact, "redact_secrets", spy)
    state = peers.collect_state(pair.a, ws)
    assert calls, "every outgoing memory text must pass through redact_secrets"
    assert list(state["memory"]) == ["notes/ok.md"]
    assert set(state["tasks"][task_id]) == {"id", "title", "goal", "status", "updated_at", "who"}

    blob = json.dumps(state, ensure_ascii=False)
    for marker in (
        "user memory marker", "soul marker", "persona name marker", "private memory marker",
        "projection marker", "staging marker", "user dir marker", "personas marker",
        "versions marker", "typed user marker", "yaml marker", "chat transcript marker",
        "session marker", "agent marker", "team marker", "model marker", "permission marker",
        "workspace file marker", "device marker", "chat id marker", "milestone marker",
        "participant marker", "summary marker",
    ):
        assert marker not in blob


def test_hostile_unknown_memory_path_is_refused_and_never_written(pair, monkeypatch):
    pair.join()
    base = peers_file(pair.b, "w1")["people"][pair.a_uid]["base"]
    base_hash = hashlib.sha256(
        json.dumps(base, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()
    monkeypatch.setenv("AGENTS_KEYS_DIR", str(pair.b.keys))
    frame = sign_frame(key_slug(pair.b_uid), "peer-sync", {
        "ws": "w1", "from": pair.b_uid, "to": pair.a_uid, "ts": time.time() + 1,
        "base_hash": base_hash,
        "state": {"memory": {"../evil.md": "hostile write"}, "tasks": {}, "repos": []},
    })
    status, _payload = peers.handle_peer_request(
        pair.a, "POST", "/v1/peer/sync", frame, remote_addr="192.0.2.30")
    assert status == 403
    assert not (pair.a.workspace("w1").dir / "evil.md").exists()
    assert not (pair.a.workspace("w1").memory / "../evil.md").exists()


def test_third_person_receives_changes_through_serial_merges(pair):
    third = Host.open(pair.root / "host-c")
    third.create("home", label="Home")
    third.set_home_workspace("home")
    user = third.ensure_owner_user()
    third.update_user(user.id, did=mint_user_did(third, user.id), display_name="Person C")
    pair.by_url["https://a.test"] = pair.a

    pair.join()
    code_c = peers.create_invite(pair.a, "w1", user.id, advertised_url="https://a.test")["code"]
    peers.join_share(third, code_c, transport=pair.transport)

    write_memory(pair.b, "w1", "notes/from-b.md", "hello from b\n")
    pair.sync()
    peers.sync_once(third, "w1", pair.a_uid, transport=pair.transport)
    assert (third.workspace("w1").memory / "notes/from-b.md").read_text("utf-8") == "hello from b\n"
    assert len(peers.people_overview(pair.a, "w1")["people"]) == 2


def test_mission_who_is_registered_and_shared(pair):
    mission_id = add_task(pair.a, "w1", "owned task")
    with store(pair.a.workspace("w1")) as conn:
        peers.set_mission_who(conn, mission_id, "Person A")
    state = peers.collect_state(pair.a, pair.a.workspace("w1"))
    assert state["tasks"][mission_id]["who"] == "Person A"
    pair.join()
    assert peers.collect_state(pair.b, pair.b.workspace("w1"))["tasks"][mission_id]["who"] == "Person A"


def test_people_routes_are_operator_only_and_join_route_exists(pair, monkeypatch):
    import agents_relay.http_adapter as ha

    from klanker import mgmt

    monkeypatch.setenv("AGENTS_HOST_DIR", str(pair.a.dir))
    monkeypatch.setenv("AGENTS_RELAY_PUBLIC_URL", "https://a.test")
    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)

    class H:
        def __init__(self, path, body=None, ctx=None):
            self.path = path
            self.relay_secret = "sec"
            self._body = body or {}
            self._ctx = ctx or {"kind": "admin"}
            self.error = None
            self.json_body = None

        def _auth_ctx(self):
            return self._ctx

        def _read_json(self):
            return self._body

        def _write_json(self, payload, status):
            self.json_body = (status, payload)

        def send_error(self, code, msg=""):
            self.error = (code, msg)

    h = H(f"/v1/workspaces/w1/people", body={"user_id": pair.b_uid})
    assert mgmt._dispatch(h, "POST") is True
    assert h.error is None
    assert h.json_body[0] == 200
    assert h.json_body[1]["code"].startswith("klanker-share:")

    h = H("/v1/workspaces/w1/people")
    assert mgmt._dispatch(h, "GET") is True
    assert h.json_body[1]["ok"] is True

    h = H("/v1/workspaces/w1/people", ctx={"kind": "device", "role": "member"})
    assert mgmt._dispatch(h, "GET") is True
    assert h.error[0] == 403


def test_base_hash_mismatch_uses_full_exchange_and_nothing_counts_as_deleted(pair):
    write_memory(pair.a, "w1", "notes/common.md", "common\n")
    pair.join()

    path = pair.a.workspace("w1").dir / "peers.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    data["people"][pair.b_uid]["base"] = {"memory": {}, "tasks": {}}
    path.write_text(json.dumps(data), encoding="utf-8")
    delete_memory(pair.b, "w1", "notes/common.md")

    pair.sync()
    sync_frames = [frame for _url, frame_path, frame in pair.seen_frames if frame_path == "/v1/peer/sync"]
    assert len(sync_frames) == 2
    assert sync_frames[0]["full"] is False
    assert sync_frames[1]["full"] is True
    assert read_memory(pair.a, "w1", "notes/common.md") == "common\n"
    assert read_memory(pair.b, "w1", "notes/common.md") == "common\n"


def test_deletion_on_one_side_and_change_on_the_other_keeps_changed_file(pair):
    write_memory(pair.a, "w1", "notes/common.md", "before\n")
    pair.join()
    write_memory(pair.a, "w1", "notes/common.md", "changed\n")
    delete_memory(pair.b, "w1", "notes/common.md")
    pair.sync()
    assert read_memory(pair.a, "w1", "notes/common.md") == "changed\n"
    assert read_memory(pair.b, "w1", "notes/common.md") == "changed\n"


def test_ten_peer_failures_then_rate_limited(pair):
    pair.join()
    addr = "198.51.100.99"
    for _ in range(10):
        status, _payload = peers.handle_peer_request(pair.a, "POST", "/v1/peer/sync", {}, remote_addr=addr)
        assert status == 403
    status, payload = peers.handle_peer_request(pair.a, "POST", "/v1/peer/sync", {}, remote_addr=addr)
    assert status == 429
    assert "too many" in payload["error"]


def test_join_url_rule():
    assert peers.join_url_allowed("https://example.com")
    assert peers.join_url_allowed("http://127.0.0.1:8787")
    assert peers.join_url_allowed("http://192.168.1.20:8787")
    assert peers.join_url_allowed("http://100.64.0.20:8787")
    assert not peers.join_url_allowed("http://example.com")
    assert not peers.join_url_allowed("ftp://example.com")
    assert not peers.join_url_allowed("https://user:pass@example.com")


def test_a_lost_answer_does_not_block_the_invited_person(pair):
    code = pair.invite()

    def lost(url, path, frame):
        pair.transport(url, path, frame)
        raise OSError("connection lost")

    with pytest.raises(peers.PeerError):
        peers.join_share(pair.b, code, transport=lost)
    assert peers.join_share(pair.b, code, transport=pair.transport)["ok"] is True
    pair.sync()


def test_what_is_written_during_an_exchange_is_kept(pair):
    write_memory(pair.a, "w1", "notes/n.md", "one\ntwo\n")
    pair.join()
    write_memory(pair.a, "w1", "notes/n.md", "from a\none\ntwo\n")

    def slow(url, path, frame):
        answer = pair.transport(url, path, frame)
        write_memory(pair.b, "w1", "notes/n.md", "one\ntwo\nfrom b\n")
        write_memory(pair.b, "w1", "notes/new.md", "new\n")
        return answer

    peers.sync_once(pair.b, "w1", pair.a_uid, transport=slow)
    assert read_memory(pair.b, "w1", "notes/n.md") == "from a\none\ntwo\nfrom b\n"
    assert read_memory(pair.b, "w1", "notes/new.md") == "new\n"
    pair.sync()
    assert read_memory(pair.a, "w1", "notes/n.md") == "from a\none\ntwo\nfrom b\n"
    assert read_memory(pair.a, "w1", "notes/new.md") == "new\n"


def test_a_secret_leaves_neither_the_file_nor_the_computer(pair):
    secret = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"
    write_memory(pair.a, "w1", "notes/key.md", f"token {secret}\nline\n")
    pair.join()
    pair.sync()
    assert secret in read_memory(pair.a, "w1", "notes/key.md")
    assert secret not in read_memory(pair.b, "w1", "notes/key.md")
    assert secret not in json.dumps([frame for _url, _path, frame in pair.seen_frames])


def test_links_in_the_memory_folder_are_not_followed(pair, tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "diary.md").write_text("private", encoding="utf-8")
    memory = pair.a.workspace("w1").memory
    memory.mkdir(parents=True, exist_ok=True)
    (memory / "linked").symlink_to(outside, target_is_directory=True)
    pair.join()
    write_memory(pair.b, "w1", "linked/diary.md", "overwritten")
    pair.sync()
    assert (outside / "diary.md").read_text(encoding="utf-8") == "private"
    assert "private" not in json.dumps(peers.collect_state(pair.a, pair.a.workspace("w1")))


@pytest.mark.parametrize("path", [
    "RULES.md", "projects/x/RULES.md", "rules/HARD.md", "a:b.md", "a /b.md", ".git/x.md", "x\n.md", "projection./a.md"])
def test_rules_and_odd_names_are_not_shared(path):
    assert not peers.memory_path_allowed(path)


def test_an_ssh_repository_is_shared_without_a_password():
    assert peers._clean_repo({"name": "a", "url": "ssh://git@host.test/a.git"})
    with pytest.raises(peers.ShareRefused):
        peers._clean_repo({"name": "a", "url": "ssh://git:pw@host.test/a.git"})


def test_strangers_can_not_lock_a_person_out(pair):
    pair.join()
    for _ in range(12):
        peers.handle_peer_request(pair.a, "POST", "/v1/peer/sync", {"ws": "w1", "from": pair.b_uid}, remote_addr="192.0.2.20")
    assert pair.sync() is True


def test_the_workspace_list_says_what_is_shared(pair):
    from klanker import mgmt

    def said(host):
        row = mgmt._annotate_workspace_row(host, {"id": "w1", "sync_policy": "local"})
        return row["shared_externally"], row["shared_member_count"]

    assert said(pair.a) == (False, 0)
    pair.join()
    assert said(pair.a) == said(pair.b) == (True, 2)


def test_agents_are_told_with_whom_a_workspace_is_shared(pair, monkeypatch):
    from klanker import turn

    monkeypatch.setenv("AGENTS_SHARED_WITH", "somebody from the last turn")
    turn.apply_shared_env(pair.a.workspace("w1"))
    assert "AGENTS_SHARED_WITH" not in os.environ
    pair.join()
    turn.apply_shared_env(pair.a.workspace("w1"))
    assert os.environ["AGENTS_SHARED_WITH"] == "Person B"


def test_a_changed_line_next_to_a_new_one_is_not_kept_twice():
    base = "a\nJuly\n"
    assert peers.merge_lines(base, "a\nAugust\n", "a\nJuly\nroom 12\n") == ("a\nAugust\nroom 12\n", False)
    assert peers.merge_lines(base, "a\nJuly\nroom 12\n", "a\nAugust\n") == ("a\nAugust\nroom 12\n", False)
    assert peers.merge_lines(base, "a\nnew\nJuly\n", "a\nAugust\n") == ("a\nnew\nAugust\n", False)


def test_notes_in_every_folder_survive_a_time_apart(pair):
    """After the personal memory moved out, these folders are not in the store."""
    from klanker.migrate import write_user_split_epoch

    with store(pair.a.workspace("w1")) as conn:
        write_user_split_epoch(conn, node(pair.a))
    write_memory(pair.a, "w1", "notes/office.md", "room 12\n")
    pair.join()
    with store(pair.b.workspace("w1")) as conn:
        write_user_split_epoch(conn, node(pair.b))
    write_memory(pair.b, "w1", "plan.md", "one row in the store\n")
    write_memory(pair.b, "w1", "concepts/alone.md", "written alone\n")
    pair.sync()
    assert read_memory(pair.a, "w1", "notes/office.md") == "room 12\n"
    assert read_memory(pair.a, "w1", "concepts/alone.md") == "written alone\n"
    assert read_memory(pair.a, "w1", "plan.md") == "one row in the store\n"
    delete_memory(pair.b, "w1", "notes/office.md")
    delete_memory(pair.b, "w1", "plan.md")
    pair.sync()
    pair.sync()
    for host in (pair.a, pair.b):
        assert sorted(peers.collect_state(host, host.workspace("w1"))["memory"]) == ["concepts/alone.md"]


def test_a_note_of_another_own_device_is_shared_and_not_written_twice(pair):
    ws = pair.a.workspace("w1")
    with store(ws) as conn:
        peers._ingest_datoms(conn, "other-device", [
            ("mem:far", "mem:file", "far.md", True), ("mem:far", "mem:text", "from my laptop\n", True),
            ("mem:far", "mem:host", "other-device", True)])
    pair.join()
    assert read_memory(pair.b, "w1", "far.md") == "from my laptop\n"
    assert not (ws.memory / "far.md").exists()
    delete_memory(pair.b, "w1", "far.md")
    pair.sync()
    pair.sync()
    assert "far.md" not in peers.collect_state(pair.a, ws)["memory"]
    assert not (pair.b.workspace("w1").memory / "far.md").exists()

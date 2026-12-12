"""Operator UX for owner-link repair and user-plane sync host editing.

Card contract (user-sync-operator-ux): legacy unmarked hub links are
visible/nudgeable but NEVER auto-asserted; ``klanker hub mark-owner`` is the
explicit operator assertion; the web sync_hosts editor only admits paired
host-role devices.
"""
import json

import pytest
from agents_workspace import Host

from klanker import mgmt


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    h = Host.from_env()
    h.dir.mkdir(parents=True, exist_ok=True)
    h.clients.mkdir(parents=True, exist_ok=True)
    return h


def _write_hubs(host, rows: dict) -> None:
    host.clients.mkdir(parents=True, exist_ok=True)
    (host.clients / "hubs.json").write_text(
        json.dumps({"hubs": rows}), encoding="utf-8")


def _read_hubs(host) -> dict:
    return json.loads((host.clients / "hubs.json").read_text(encoding="utf-8"))["hubs"]


def _write_devices(host, rows: dict) -> None:
    host.clients.mkdir(parents=True, exist_ok=True)
    norm = {}
    for did, meta in rows.items():
        norm[did] = {
            "label": str(meta.get("label") or did),
            "host_id": str(meta.get("host_id") or f"h-{did}"),
            "role": str(meta.get("role") or "host"),
            "created_at": 1,
            "last_seen": 0,
            "allowlist": list(meta.get("allowlist") or []),
        }
    (host.clients / "devices.json").write_text(
        json.dumps({"devices": norm}), encoding="utf-8")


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


def test_hub_links_surfaces_legacy_owner_link_nudge_without_auto_assert(host, monkeypatch):
    """An unmarked row is operator-visible as ambiguous evidence. Reading the
    serve API must never mutate it into an owner link: it may be a ws_member
    credential, and guessing wrong would offer the owner user plane on a guest
    credential."""
    _write_hubs(host, {
        "hub-legacy": {"hub_url": "https://old:8787", "device_id": "dev-legacy"},
        "hub-guest": {"hub_url": "https://guest:8787", "device_id": "dev-guest",
                      "owner_link": False},
        "hub-owner": {"hub_url": "https://hub:8787", "device_id": "dev-self",
                      "owner_link": True},
    })
    before = (host.clients / "hubs.json").read_text(encoding="utf-8")
    monkeypatch.setattr(mgmt, "_runtime", lambda: None)

    out = mgmt.hub_links()

    assert out["legacy_owner_links"] == ["hub-legacy"]
    assert out["owner_link_nudge"]["needed"] is True
    assert out["owner_link_nudge"]["count"] == 1
    assert out["owner_link_nudge"]["hubs"] == ["hub-legacy"]
    by_id = {row["hub_id"]: row for row in out["links"]}
    assert by_id["hub-legacy"]["owner_link"] is None
    assert by_id["hub-legacy"]["owner_link_state"] == "legacy"
    assert by_id["hub-legacy"]["needs_owner_link_assertion"] is True
    assert by_id["hub-guest"]["owner_link_state"] == "ws_member"
    assert by_id["hub-guest"]["needs_owner_link_assertion"] is False
    assert by_id["hub-owner"]["owner_link_state"] == "owner"
    assert (host.clients / "hubs.json").read_text(encoding="utf-8") == before
    assert "owner_link" not in _read_hubs(host)["hub-legacy"]


def test_mark_owner_cli_writes_marker_then_reconcile_unions_device(host, monkeypatch, capsys):
    """The explicit operator assertion writes exactly the redeem-time marker;
    the existing boot reconcile then treats the link device as owner-fleet."""
    owner = host.ensure_owner_user()
    _write_hubs(host, {
        "hub-legacy": {"hub_url": "https://old:8787", "device_id": "dev-legacy"},
    })
    monkeypatch.setattr("klanker.updates.check_for_updates", lambda *_a, **_k: None)
    from klanker.__main__ import main

    rc = main(["hub", "mark-owner", "hub-legacy"])

    assert rc == 0
    assert "owner_link" in capsys.readouterr().out
    row = _read_hubs(host)["hub-legacy"]
    assert row["owner_link"] is True
    assert row["device_id"] == "dev-legacy"

    from klanker.usersync import reconcile_owner_user_sync

    result = reconcile_owner_user_sync(host)
    assert result["changed"] is True
    assert list(host.user(owner.id).sync_hosts) == ["dev-legacy"]


def test_mark_owner_refuses_known_ws_member_and_unknown_hub(host, monkeypatch, capsys):
    """False is not ambiguity: it is redeem-time proof of a ws_member guest
    credential. The operator command repairs legacy rows only — it must never
    rewrite a known guest credential into owner evidence."""
    _write_hubs(host, {
        "hub-guest": {"hub_url": "https://guest:8787", "device_id": "dev-guest",
                      "owner_link": False},
    })
    monkeypatch.setattr("klanker.updates.check_for_updates", lambda *_a, **_k: None)
    from klanker.__main__ import main

    assert main(["hub", "mark-owner", "hub-guest"]) == 2
    assert _read_hubs(host)["hub-guest"]["owner_link"] is False
    assert main(["hub", "mark-owner", "missing-hub"]) == 2
    err = capsys.readouterr().err
    assert "ws_member" in err or "unknown hub" in err


def test_user_sync_hosts_editor_admits_host_devices_and_refuses_others_fail_closed(host, monkeypatch):
    owner = host.ensure_owner_user()
    _write_devices(host, {
        "dev-host": {"role": "host"},
        "dev-guest": {"role": "ws_member", "allowlist": ["w1"]},
        "dev-client": {"role": "client"},
    })
    monkeypatch.setattr("agents_relay.http_adapter._check_secret", lambda *_a, **_k: True)

    put = _HttpDouble(
        "/v1/klanker/user",
        body={"sync_policy": "synced", "sync_hosts": ["dev-host"]},
    )
    assert mgmt._dispatch(put, "PUT") is True
    assert put.status == 200
    assert put.json_body["user"]["sync_hosts"] == ["dev-host"]
    assert list(host.user(owner.id).sync_hosts) == ["dev-host"]

    for bad in ("dev-guest", "dev-client", "dev-unknown"):
        req = _HttpDouble(
            "/v1/klanker/user",
            body={"sync_policy": "synced", "sync_hosts": [bad]},
        )
        assert mgmt._dispatch(req, "PUT") is True
        assert req.error is not None
        assert req.error[0] == 400
        assert "host" in req.error[1]
    assert list(host.user(owner.id).sync_hosts) == ["dev-host"]

    for role in ("host", "ws_member"):
        device_req = _HttpDouble(
            "/v1/klanker/user",
            ctx={"kind": "device", "role": role, "allowlist": ["w1"]},
            body={"sync_policy": "synced", "sync_hosts": ["dev-host"]},
        )
        assert mgmt._dispatch(device_req, "PUT") is True
        assert device_req.error is not None
        assert device_req.error[0] == 403
    assert list(host.user(owner.id).sync_hosts) == ["dev-host"]

    off = _HttpDouble(
        "/v1/klanker/user",
        body={"sync_policy": "local", "sync_hosts": []},
    )
    assert mgmt._dispatch(off, "PUT") is True
    assert off.status == 200
    assert off.json_body["user"]["sync_policy"] == "local"
    assert off.json_body["user"]["sync_hosts"] == []
    assert list(host.user(owner.id).sync_hosts) == []


def test_user_sync_hosts_editor_admits_owner_marked_link_but_not_legacy(host, monkeypatch):
    """A spoke's own device id often lives only in the remote hub registry.
    The explicit owner_link redeem-time marker is the local proof that this id
    is owner-fleet host evidence; legacy and ws_member rows remain refusals."""
    owner = host.ensure_owner_user()
    _write_hubs(host, {
        "hub-owner": {"hub_url": "https://hub:8787", "device_id": "dev-linked",
                      "owner_link": True},
        "hub-legacy": {"hub_url": "https://old:8787", "device_id": "dev-legacy"},
        "hub-guest": {"hub_url": "https://guest:8787", "device_id": "dev-guest-link",
                      "owner_link": False},
    })
    monkeypatch.setattr("agents_relay.http_adapter._check_secret", lambda *_a, **_k: True)

    put = _HttpDouble(
        "/v1/klanker/user",
        body={"sync_policy": "synced", "sync_hosts": ["dev-linked"]},
    )
    assert mgmt._dispatch(put, "PUT") is True
    assert put.status == 200
    assert put.json_body["user"]["sync_hosts"] == ["dev-linked"]
    assert list(host.user(owner.id).sync_hosts) == ["dev-linked"]

    for bad in ("dev-legacy", "dev-guest-link"):
        req = _HttpDouble(
            "/v1/klanker/user",
            body={"sync_policy": "synced", "sync_hosts": [bad]},
        )
        assert mgmt._dispatch(req, "PUT") is True
        assert req.error is not None
        assert req.error[0] == 400
        assert "host" in req.error[1]
    assert list(host.user(owner.id).sync_hosts) == ["dev-linked"]

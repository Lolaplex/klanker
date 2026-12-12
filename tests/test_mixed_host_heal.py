"""Manual privacy heal for mixed hub+spoke hosts (klanker#286)."""
import json
import sys
from argparse import Namespace

import pytest


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host

    h = Host.from_env()
    h.dir.mkdir(parents=True, exist_ok=True)
    return h


def _register_device(device_id, role="host", *, allowlist=None):
    from agents_relay.devices import mint_device

    kwargs = {"role": role}
    if allowlist is not None:
        kwargs["allowlist"] = allowlist
    mint_device(device_id, **kwargs)


def _write_upstream_links(host, rows):
    clients = host.dir / "clients"
    clients.mkdir(parents=True, exist_ok=True)
    (clients / "hubs.json").write_text(
        json.dumps({"hubs": rows}), encoding="utf-8")


def _legacy_ws(host, ws_id, hosts, owner):
    ws = host.create(ws_id)
    host.update_workspace(
        ws_id,
        sync_policy="synced",
        sync_hosts=list(hosts),
        execution={"owner": owner, "failover": "none"},
    )
    return ws


def _mixed_host_fixture(host):
    """One mixed host: local downstream registry + two upstream links.

    ``upgood`` answers the host-role inventory lookup; ``upbad`` is
    unreachable. Workspaces therefore cover every classification path:
    local guest, upstream guest, upstream owner fleet, unresolved upstream.
    """
    _write_upstream_links(host, {
        "upgood": {
            "device_id": "up-self",
            "hub_url": "http://upgood",
            "role": "host",
        },
        "upbad": {
            "device_id": "bad-self",
            "hub_url": "http://upbad",
            "role": "host",
        },
    })
    _register_device("local-owner", "host")
    _register_device("local-fleet", "host")
    _register_device("local-guest", "ws_member", allowlist=["wlocal"])
    _legacy_ws(host, "wlocal", ["local-owner", "local-guest"], "local-owner")
    _legacy_ws(host, "wup", ["up-self", "up-owner", "up-guest"], "up-owner")
    _legacy_ws(host, "wfleet", ["up-self", "up-owner"], "up-owner")
    # Mixed hub+spoke member sets can carry downstream owner-fleet ids next
    # to upstream owner-fleet ids. The downstream registry row is exact
    # evidence and must not be misread as an upstream guest.
    _legacy_ws(
        host, "wmixedfleet", ["up-self", "up-owner", "local-fleet"],
        "up-owner")
    _legacy_ws(host, "wbad", ["bad-self", "bad-owner", "bad-guest"], "bad-owner")


def _fake_upstream(hub_id, _row):
    if hub_id == "upgood":
        return {"up-self", "up-owner"}, ""
    if hub_id == "upbad":
        return None, "upstream unreachable"
    return None, f"unexpected hub: {hub_id}"


def _patch_upstream(monkeypatch):
    import klanker.wshare as wshare

    monkeypatch.setattr(wshare, "_fetch_upstream_host_ids", _fake_upstream)


def _policy_state(host):
    return {
        ws.id: (
            ws.sync_policy,
            sorted(ws.sync_hosts or ()),
            (ws.dir / "members.json").read_text(encoding="utf-8")
            if (ws.dir / "members.json").is_file() else "",
        )
        for ws in host.list_workspaces()
    }


def test_audit_reports_exact_legacy_set_without_touching_policy(
        host, monkeypatch, capsys):
    _mixed_host_fixture(host)
    _patch_upstream(monkeypatch)
    import klanker.wshare as wshare

    report = wshare.scan_workspace_privacy(host, upstream_lookup=_fake_upstream)
    assert sorted(report["confirmed"]) == ["wlocal", "wup"]
    assert sorted(report["unresolved"]) == ["wbad"]
    assert sorted(report["owner_fleet"]) == ["wfleet", "wmixedfleet"]

    before = _policy_state(host)
    rc = wshare.cmd_ws_privacy_heal(Namespace(audit=True, yes=False))
    assert rc == 0
    out = capsys.readouterr().out
    assert "wlocal" in out
    assert "wup" in out
    assert "wbad" in out
    assert "wfleet" not in out
    assert "local registry role 'ws_member'" in out
    assert "absent from local registry" in out
    assert "upstream hub 'upgood'" in out
    assert "upstream unreachable" in out
    assert _policy_state(host) == before


def test_heal_requires_explicit_confirmation_before_any_write(
        host, monkeypatch, capsys):
    _mixed_host_fixture(host)
    _patch_upstream(monkeypatch)
    import klanker.wshare as wshare

    class NonTty:
        def isatty(self):
            return False

    monkeypatch.setattr(sys, "stdin", NonTty())
    before = _policy_state(host)
    rc = wshare.cmd_ws_privacy_heal(Namespace(audit=False, yes=False))
    assert rc == 2
    err = capsys.readouterr().err
    assert "--yes" in err
    assert _policy_state(host) == before


def test_heal_yes_writes_only_confirmed_and_names_unresolved(
        host, monkeypatch, capsys):
    _mixed_host_fixture(host)
    _patch_upstream(monkeypatch)
    import klanker.wshare as wshare
    from agents_workspace.members import member_role

    rc = wshare.cmd_ws_privacy_heal(Namespace(audit=False, yes=True))
    assert rc == 0
    out = capsys.readouterr().out
    assert "wbad" in out
    assert "unresolved" in out.lower()

    for ws_id, owner, guest in (
            ("wlocal", "local-owner", "local-guest"),
            ("wup", "up-owner", "up-guest")):
        ws = host.workspace(ws_id)
        assert ws.sync_policy == "shared"
        assert ws.is_shared()
        assert member_role(ws, owner) == "owner"
        assert member_role(ws, guest) == "member"

    for fleet_id in ("wfleet", "wmixedfleet"):
        fleet = host.workspace(fleet_id)
        assert fleet.sync_policy == "synced"
        assert not (fleet.dir / "members.json").exists()

    wbad = host.workspace("wbad")
    assert wbad.sync_policy == "synced"
    assert not (wbad.dir / "members.json").exists()


def test_interactive_confirmation_is_explicit(host, monkeypatch):
    _mixed_host_fixture(host)
    _patch_upstream(monkeypatch)
    import klanker.wshare as wshare

    class Tty:
        def isatty(self):
            return True

    prompts = []
    monkeypatch.setattr(sys, "stdin", Tty())
    monkeypatch.setattr(
        "builtins.input", lambda prompt="": prompts.append(prompt) or "y")
    assert wshare.cmd_ws_privacy_heal(Namespace(audit=False, yes=False)) == 0
    assert prompts and "confirmed" in prompts[0]
    assert host.workspace("wlocal").sync_policy == "shared"
    assert host.workspace("wbad").sync_policy == "synced"


def test_one_unresolved_member_vetoes_despite_known_guest(host, monkeypatch):
    """A known guest is not enough: any unresolvable fellow member keeps the
    whole workspace in the named untouched class."""
    _write_upstream_links(host, {
        "upbad": {
            "device_id": "bad-self",
            "hub_url": "http://upbad",
            "role": "host",
        },
    })
    _register_device("local-guest", "ws_member", allowlist=["wveto"])
    _legacy_ws(
        host, "wveto", ["bad-self", "bad-owner", "local-guest"],
        "bad-owner")
    import klanker.wshare as wshare

    monkeypatch.setattr(
        wshare, "_fetch_upstream_host_ids",
        lambda _hub, _row: (None, "upstream unreachable"))
    report = wshare.scan_workspace_privacy(host)
    assert sorted(report["unresolved"]) == ["wveto"]
    assert report["unresolved"]["wveto"]["non_host"] == ["local-guest"]

    before = _policy_state(host)
    assert wshare.cmd_ws_privacy_heal(Namespace(audit=False, yes=True)) == 0
    assert _policy_state(host) == before


def test_mixed_local_absence_is_unresolved_until_hub_authoritative(host):
    """The exact mixed-host trap: a missing local registry row is not guest
    evidence while an upstream namespace exists.  On a pure hub the same
    absence is authoritative non-host evidence (the existing pure-hub rule)."""
    _write_upstream_links(host, {
        "upgood": {
            "device_id": "up-self",
            "hub_url": "http://upgood",
            "role": "host",
        },
    })
    _register_device("down-owner", "host")
    _legacy_ws(host, "wmixed", ["down-owner", "down-missing"], "down-owner")

    import klanker.wshare as wshare

    def no_upstream(_hub_id, _row):
        return None, "offline"

    report = wshare.scan_workspace_privacy(host, upstream_lookup=no_upstream)
    assert sorted(report["unresolved"]) == ["wmixed"]
    member = report["unresolved"]["wmixed"]["members"][-1]
    assert member["device"] == "down-missing"
    assert "absent from local registry" in member["evidence"]

    # With exactly one upstream there is no namespace ambiguity even when
    # the host's own link id is not itself in sync_hosts: the upstream
    # inventory is the only possible foreign source for absent local ids.
    report = wshare.scan_workspace_privacy(
        host, upstream_lookup=lambda _hub, _row: ({"up-owner"}, ""))
    assert sorted(report["confirmed"]) == ["wmixed"]
    assert report["confirmed"]["wmixed"]["non_host"] == ["down-missing"]

    (host.clients / "hubs.json").unlink()
    report = wshare.scan_workspace_privacy(host, upstream_lookup=no_upstream)
    assert sorted(report["confirmed"]) == ["wmixed"]
    assert report["confirmed"]["wmixed"]["non_host"] == ["down-missing"]


def test_redeem_owner_link_marker_resolves_own_credential_offline(host):
    """Legacy redeem-time evidence is exact for THIS host's own credential,
    even when the upstream inventory cannot be queried. It never classifies
    anybody else's membership."""
    _write_upstream_links(host, {
        "upbad": {
            "device_id": "guest-self",
            "hub_url": "http://upbad",
            "owner_link": False,
        },
    })
    _legacy_ws(host, "wselfguest", ["guest-self"], "host-owner")
    import klanker.wshare as wshare

    report = wshare.scan_workspace_privacy(
        host, upstream_lookup=lambda _hub, _row: (None, "offline"))
    assert sorted(report["confirmed"]) == ["wselfguest"]
    member = report["confirmed"]["wselfguest"]["members"][0]
    assert member["classification"] == "non-host"
    assert member["role"] == "ws_member"
    assert "owner_link" in member["evidence"]


def test_corrupt_local_registry_is_not_guest_evidence(host):
    _write_upstream_links(host, {
        "upgood": {
            "device_id": "up-self",
            "hub_url": "http://upgood",
            "role": "host",
        },
    })
    _legacy_ws(host, "wcorrupt", ["up-self", "maybe-host"], "up-self")
    (host.clients / "devices.json").write_text("{not-json", encoding="utf-8")
    import klanker.wshare as wshare

    report = wshare.scan_workspace_privacy(
        host, upstream_lookup=lambda _hub, _row: ({"up-self"}, ""))
    assert sorted(report["unresolved"]) == ["wcorrupt"]
    assert not report["confirmed"]
    assert any("devices.json" in error for error in report["errors"])


def test_workspace_privacy_heal_dispatches_through_main(
        host, monkeypatch, capsys):
    _mixed_host_fixture(host)
    _patch_upstream(monkeypatch)
    import klanker.__main__ as cli
    import klanker.updates as updates

    monkeypatch.setattr(cli, "Nucleus", lambda: object(), raising=False)
    monkeypatch.setattr(updates, "check_for_updates", lambda *a, **k: None)
    rc = cli.main(["workspace", "privacy", "heal", "--audit"])
    assert rc == 0
    out = capsys.readouterr().out
    assert "wlocal" in out
    assert "wbad" in out
    assert host.workspace("wlocal").sync_policy == "synced"


def test_workspace_privacy_heal_parser_shape():
    from klanker.__main__ import parse_cli_args

    args, direct = parse_cli_args(
        ["workspace", "privacy", "heal", "--audit"])
    assert direct == ""
    assert args.command == "workspace"
    assert args.ws_cmd == "privacy"
    assert args.privacy_cmd == "heal"
    assert args.audit is True
    assert args.yes is False


def test_upstream_peer_inventory_parser(monkeypatch):
    """/v1/hub/peers is a host-role inventory: listed rows are owner fleet,
    absent ids are non-host for workspace-privacy purposes."""
    import agents_relay.channel_client as channel_client
    import klanker.mgmt as mgmt
    import klanker.wshare as wshare

    monkeypatch.setattr(channel_client, "hub_token", lambda _hub: "tok")
    calls = []

    def fake_http(url, **kwargs):
        calls.append((url, kwargs))
        return 200, {
            "ok": True,
            "hub": {"device_id": "hub-host", "host_id": "hub-host"},
            "peers": [
                {"device_id": "up-owner", "role": "host"},
                {"device_id": "up-self", "role": "host"},
                {"device_id": "up-fleet-device", "host_id": "up-fleet-host",
                 "role": "host"},
                {"device_id": "guest-hidden-by-contract", "role": "ws_member"},
            ],
        }

    monkeypatch.setattr(mgmt, "_http_json", fake_http)
    ids, error = wshare._fetch_upstream_host_ids(
        "upgood", {"device_id": "up-self", "hub_url": "http://hub"})
    assert error == ""
    assert ids == {"hub-host", "up-owner", "up-self", "up-fleet-device"}
    assert "up-fleet-host" not in ids
    assert calls[0][0] == "http://hub/v1/hub/peers"
    assert calls[0][1]["token"] == "tok"
    assert calls[0][1]["device_id"] == "up-self"

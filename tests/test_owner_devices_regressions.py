"""Regression tests for owner-fleet device management failure semantics."""
from __future__ import annotations

import json
import time

import pytest
from agents_store.db import connect
from agents_workspace import Host

from klanker import mgmt


@pytest.fixture
def host_env(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    host = Host.from_env()
    host.dir.mkdir(parents=True, exist_ok=True)
    host.clients.mkdir(parents=True, exist_ok=True)
    return host


@pytest.fixture
def authed(monkeypatch):
    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "_check_secret", lambda *a, **k: True)


class HttpDouble:
    def __init__(self, path: str, *, body: dict | None = None):
        self.path = path
        self.relay_secret = "sec"
        self._body = body if body is not None else {}
        self.error = None
        self.json_body = None

    def _auth_ctx(self):
        return {"kind": "admin"}

    def _read_json(self):
        return self._body

    def _write_json(self, payload, status):
        self.json_body = (status, payload)

    def send_error(self, code, msg=""):
        self.error = (code, msg)


def call(h, method):
    assert mgmt._dispatch(h, method) is True
    return h


def test_devices_get_sqlite_busy_is_typed_503_with_bounded_latency(host_env, authed):
    from agents_relay.devices import mint_device

    from klanker.ownership import upsert_user_device, user_store_path

    host = host_env
    owner = host.ensure_owner_user()
    mint_device("dev-a", label="Device A", host_id="host-a", role="host")
    mint_device("dev-b", label="Device B", host_id=str(host.host_id()), role="host")
    upsert_user_device(host, owner.id, "dev-a", label="Device A")

    store = user_store_path(host, owner.id)
    locker = connect(store, timeout=0.2)
    locker.execute("BEGIN IMMEDIATE")
    started = time.monotonic()
    try:
        h = call(HttpDouble("/v1/devices"), "GET")
        elapsed = time.monotonic() - started
    finally:
        locker.execute("ROLLBACK")
        locker.close()

    assert h.error is None
    status, payload = h.json_body
    assert status == 503
    assert payload["ok"] is False
    assert payload["error"] == "owner_device_store_busy"
    assert payload["retryable"] is True
    assert elapsed < 3.0


def test_devices_pair_returns_absolute_advertised_url_and_loopback_metadata(
    host_env, authed, monkeypatch
):
    host_env.ensure_owner_user()
    monkeypatch.setenv("AGENTS_RELAY_PUBLIC_URL", "https://relay.example.test")
    monkeypatch.setenv("RELAY_HOST", "127.0.0.1")

    h = call(HttpDouble("/v1/devices/pair", body={"ttl_sec": 30}), "POST")

    assert h.error is None
    status, payload = h.json_body
    assert status == 201
    assert payload["pair_url"].startswith("https://relay.example.test/#kind=remote&pair=")
    assert payload["advertised_url"] == "https://relay.example.test"
    assert payload["bind_host"]
    assert payload["loopback_only"] is True


def test_devices_pair_minimal_embedder_still_mints_absolute_loopback_url(
    host_env, authed, monkeypatch
):
    host_env.ensure_owner_user()
    monkeypatch.delenv("AGENTS_RELAY_PUBLIC_URL", raising=False)
    monkeypatch.delenv("AGENTS_RELAY_URL", raising=False)
    monkeypatch.setenv("RELAY_HOST", "127.0.0.1")

    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "detect_non_loopback_ipv4", lambda: "")
    h = call(HttpDouble("/v1/devices/pair", body={"ttl_sec": 30}), "POST")

    assert h.error is None
    status, payload = h.json_body
    assert status == 201
    assert payload["pair_url"].startswith("http://127.0.0.1:8787/#kind=remote&pair=")
    assert payload["loopback_only"] is True
    assert payload["loopback_warning"] is True


def test_hub_connect_rolls_back_partial_hub_rows_on_total_failure(host_env, monkeypatch):
    hubs_path = host_env.clients / "hubs.json"
    monkeypatch.setattr(mgmt, "_hubs_path", lambda: hubs_path)
    monkeypatch.setattr(mgmt, "_runtime", lambda: None)

    import agents_relay.channel_client as cc

    def fake_connect(url, cred, *, label=""):
        from agents_workspace import write_secret

        mgmt._write_hub_rows({"hub1": {"hub_url": url, "device_id": "dev-me"}})
        write_secret("HUB_HUB1_TOKEN", "partial-token", scope="host")
        raise RuntimeError("vault unavailable")

    monkeypatch.setattr(cc, "connect_hub", fake_connect)
    out = mgmt.hub_connect({"url": "https://hub.example/#pair=ABCD"})

    assert out["ok"] is False
    assert out["status"] == 502
    assert out["rolled_back"] is True
    assert mgmt._hub_rows() == {}
    assert not hubs_path.exists()
    from agents_workspace import resolve_secret

    assert resolve_secret("HUB_HUB1_TOKEN", scope="host") == ""


def test_hub_connect_restores_preexisting_rows_and_tokens(host_env, monkeypatch):
    hubs_path = host_env.clients / "hubs.json"
    monkeypatch.setattr(mgmt, "_hubs_path", lambda: hubs_path)
    monkeypatch.setattr(mgmt, "_runtime", lambda: None)

    from agents_workspace import resolve_secret, write_secret

    before = {"oldhub": {"hub_url": "https://old.example", "device_id": "dev-old"}}
    mgmt._write_hub_rows(before)
    write_secret("HUB_OLDHUB_TOKEN", "old-token", scope="host")

    import agents_relay.channel_client as cc

    def fake_connect(url, cred, *, label=""):
        mgmt._write_hub_rows({"newhub": {"hub_url": url, "device_id": "dev-new"}})
        write_secret("HUB_OLDHUB_TOKEN", "overwritten-token", scope="host")
        write_secret("HUB_NEWHUB_TOKEN", "new-token", scope="host")
        raise RuntimeError("local persistence exploded")

    monkeypatch.setattr(cc, "connect_hub", fake_connect)
    out = mgmt.hub_connect({"url": "https://hub.example/#pair=ABCD"})

    assert out["ok"] is False
    assert out["rolled_back"] is True
    assert mgmt._hub_rows() == before
    assert resolve_secret("HUB_OLDHUB_TOKEN", scope="host") == "old-token"
    assert resolve_secret("HUB_NEWHUB_TOKEN", scope="host") == ""


def test_hub_connect_attach_failure_is_success_with_truthful_attach_error(host_env, monkeypatch):
    hubs_path = host_env.clients / "hubs.json"
    monkeypatch.setattr(mgmt, "_hubs_path", lambda: hubs_path)

    class RuntimeDouble:
        def _attach_new_hubs(self):
            raise RuntimeError("channel attach exploded")

        def client_connected(self, hub_id):
            return False

    monkeypatch.setattr(mgmt, "_runtime", lambda: RuntimeDouble())

    import agents_relay.channel_client as cc

    def fake_connect(url, cred, *, label=""):
        mgmt._write_hub_rows({"hub1": {"hub_url": url, "device_id": "dev-me"}})
        return {"hub_id": "hub1", "device_id": "dev-me", "ws": "", "reused": False}

    monkeypatch.setattr(cc, "connect_hub", fake_connect)
    out = mgmt.hub_connect({"url": "https://hub.example/#pair=ABCD"})

    assert out["ok"] is True
    assert out["connected"] is False
    assert out["attach_error"] == "channel attach exploded"
    rows = json.loads(hubs_path.read_text(encoding="utf-8"))["hubs"]
    assert rows["hub1"]["owner_link"] is True


def test_devices_pair_uses_relay_lan_advertisement_for_loopback_request(
    host_env, authed, monkeypatch
):
    from types import SimpleNamespace

    host_env.ensure_owner_user()
    monkeypatch.delenv("AGENTS_RELAY_PUBLIC_URL", raising=False)
    monkeypatch.delenv("AGENTS_RELAY_URL", raising=False)
    monkeypatch.setenv("RELAY_HOST", "0.0.0.0")

    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "detect_non_loopback_ipv4", lambda: "192.168.1.23")
    h = HttpDouble("/v1/devices/pair", body={"ttl_sec": 30})
    h.headers = {"Host": "127.0.0.1:8787"}
    h.server = SimpleNamespace(
        relay_url="http://127.0.0.1:8787",
        relay_url_explicit=False,
        server_address=("0.0.0.0", 8787),
    )
    h._cfg = lambda: SimpleNamespace(
        relay_url="http://127.0.0.1:8787",
        relay_host="0.0.0.0",
        relay_port=8787,
    )

    h = call(h, "POST")

    assert h.error is None
    status, payload = h.json_body
    assert status == 201
    assert payload["pair_url"].startswith("http://192.168.1.23:8787/#kind=remote&pair=")
    assert payload["advertised_url"] == "http://192.168.1.23:8787"
    assert payload["loopback_substituted"] is True
    assert payload["loopback_only"] is False
    assert payload["bind_host"] == "0.0.0.0"


def test_devices_pair_never_advertises_lan_when_bound_to_loopback(
    host_env, authed, monkeypatch
):
    from types import SimpleNamespace

    host_env.ensure_owner_user()
    monkeypatch.delenv("AGENTS_RELAY_PUBLIC_URL", raising=False)
    monkeypatch.delenv("AGENTS_RELAY_URL", raising=False)
    monkeypatch.setenv("RELAY_HOST", "127.0.0.1")

    import agents_relay.http_adapter as ha

    monkeypatch.setattr(ha, "detect_non_loopback_ipv4", lambda: "192.168.1.23")
    h = HttpDouble("/v1/devices/pair", body={"ttl_sec": 30})
    h.headers = {"Host": "127.0.0.1:8787"}
    h.server = SimpleNamespace(
        relay_url="http://127.0.0.1:8787",
        relay_url_explicit=False,
        server_address=("127.0.0.1", 8787),
    )
    h._cfg = lambda: SimpleNamespace(
        relay_url="http://127.0.0.1:8787",
        relay_host="127.0.0.1",
        relay_port=8787,
    )

    h = call(h, "POST")

    assert h.error is None
    status, payload = h.json_body
    assert status == 201
    assert "192.168.1.23" not in payload["pair_url"]
    assert payload["loopback_warning"] is True
    assert payload["loopback_substituted"] is False
    assert payload["loopback_only"] is True
    assert payload["bind_host"] == "127.0.0.1"


def test_device_reconcile_batches_writes_and_unchanged_read_avoids_bootstrap(
    host_env, monkeypatch
):
    from agents_relay.devices import mint_device

    from klanker import ownership
    from klanker.ownership import reconcile_user_device_directory

    host = host_env
    owner = host.ensure_owner_user()
    for idx in range(4):
        mint_device(f"dev-batch-{idx}", label=f"Device {idx}",
                    host_id=f"host-batch-{idx}", role="host")

    calls = []
    real_connect = ownership.connect

    def counted_connect(*args, **kwargs):
        calls.append(1)
        return real_connect(*args, **kwargs)

    monkeypatch.setattr(ownership, "connect", counted_connect)
    first = reconcile_user_device_directory(host, strict=True)
    assert first["changed"] is True
    assert len(calls) == 1
    assert len(first["rows"]) == 4

    def forbidden_connect(*args, **kwargs):
        raise AssertionError("unchanged reconcile opened a write-bootstrap connection")

    monkeypatch.setattr(ownership, "connect", forbidden_connect)
    second = reconcile_user_device_directory(host, strict=True)
    assert second["changed"] is False
    assert len(second["rows"]) == 4

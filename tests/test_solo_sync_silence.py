"""Solo-device sync silence: with zero hub links, no live hub connection and
a single non-revoked owner device there is no sync peer at all, so sync must
report as completely inactive ("local") — never "offline", "stalled" or
"error" — even when the runtimes carry stale telemetry."""

import pytest

from klanker import mgmt


class StaleWsRuntime:
    """Workspace runtime with stale non-local rows and no hub connection."""

    def workspace_states(self):
        return {
            "ws-a": {"state": "offline", "pending_ops": 2,
                     "last_synced_at": 0.0, "error": "unreachable"},
            "ws-b": {"state": "stalled", "pending_ops": 1,
                     "last_synced_at": 0.0, "error": "no ack"},
        }

    def hub_connected(self):
        return False


class StaleUserRuntime:
    def __init__(self, state="stalled", pending_ops=7):
        self.state = state
        self.pending_ops = pending_ops

    def user_plane_state(self, **_kwargs):
        return {"state": self.state, "pending_ops": self.pending_ops,
                "last_synced_at": 0.0, "error": "stale telemetry"}

    def hub_connected(self):
        return False


@pytest.fixture
def solo_host(tmp_path, monkeypatch):
    """A one-device host: no hubs.json rows, single owner machine."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    from agents_workspace import Host

    host = Host.from_env()
    host.ensure_owner_user()
    return host


def test_solo_host_stale_offline_and_stalled_rows_read_local(solo_host, monkeypatch):
    monkeypatch.setattr(mgmt, "_runtime", lambda: StaleWsRuntime())
    monkeypatch.setattr(mgmt, "_user_runtime", lambda: StaleUserRuntime())

    payload = mgmt._sync_status_payload()

    assert payload["phase"] == "local"
    assert payload["user_plane"]["state"] == "local"
    assert payload["user_plane"]["pending_ops"] == 0
    assert payload["user_plane"]["error"] == ""
    for ws_id, row in payload["workspaces"].items():
        assert row["state"] == "local", f"{ws_id}: {row['state']}"
        assert row["state"] not in {"offline", "stalled", "error"}
        assert row["error"] == ""


def test_solo_host_empty_workspaces_stale_user_plane_reads_local(solo_host, monkeypatch):
    class EmptyWsRuntime:
        def workspace_states(self):
            return {}

        def hub_connected(self):
            return False

    monkeypatch.setattr(mgmt, "_runtime", lambda: EmptyWsRuntime())
    monkeypatch.setattr(mgmt, "_user_runtime",
                        lambda: StaleUserRuntime(state="offline", pending_ops=4))

    payload = mgmt._sync_status_payload()

    assert payload["phase"] == "local"
    assert payload["user_plane"]["state"] == "local"
    assert payload["user_plane"]["pending_ops"] == 0


def test_solo_host_without_owner_user_reads_local(tmp_path, monkeypatch):
    """Even with no owner user at all (no device rows), sync stays silent."""
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setattr(mgmt, "_runtime", lambda: StaleWsRuntime())
    monkeypatch.setattr(mgmt, "_user_runtime",
                        lambda: StaleUserRuntime(state="error", pending_ops=3))

    payload = mgmt._sync_status_payload()

    assert payload["phase"] == "local"
    assert payload["user_plane"]["state"] == "local"
    assert payload["user_plane"]["pending_ops"] == 0
    for row in payload["workspaces"].values():
        assert row["state"] == "local"


def test_connected_hub_runtime_is_not_silenced(solo_host, monkeypatch):
    """Guard: a live hub connection means sync IS configured — stale rows
    must keep their honest non-local phase."""

    class ConnectedWsRuntime(StaleWsRuntime):
        def hub_connected(self):
            return True

    monkeypatch.setattr(mgmt, "_runtime", lambda: ConnectedWsRuntime())
    monkeypatch.setattr(mgmt, "_user_runtime", lambda: StaleUserRuntime())

    payload = mgmt._sync_status_payload()

    assert payload["phase"] == "stalled"


def test_a_workspace_set_to_synced_has_nothing_to_sync_with_on_a_lone_device(
        solo_host, monkeypatch):
    ws = solo_host.create("alone", sync_policy="synced")
    monkeypatch.setattr(mgmt, "_runtime", lambda: None)
    monkeypatch.setattr(mgmt, "_user_runtime", lambda: None)

    payload = mgmt._sync_status_payload()

    assert payload["workspaces"][ws.id]["sync_policy"] == "synced"
    assert payload["workspaces"][ws.id]["state"] == "local"
    assert payload["phase"] == "local"

    monkeypatch.setattr(mgmt, "_hub_rows", lambda: {"hub": {"hub_url": "https://hub.example"}})
    assert mgmt._sync_status_payload()["phase"] == "offline"


def test_a_lone_device_that_offers_a_hub_itself_is_not_connected_to_one(solo_host, monkeypatch):
    ws = solo_host.create("alone", sync_policy="synced")

    class OwnHubRuntime(StaleWsRuntime):
        _hub = object()

        def workspace_states(self):
            return {ws.id: {"state": "offline", "pending_ops": 0, "last_synced_at": 0.0, "error": ""}}

        def hub_connected(self):
            return True

    monkeypatch.setattr(mgmt, "_runtime", lambda: OwnHubRuntime())
    monkeypatch.setattr(mgmt, "_user_runtime", lambda: None)
    assert mgmt._sync_status_payload()["phase"] == "local"
    assert mgmt._sync_status_payload()["workspaces"][ws.id]["state"] == "local"

    # With a guest on that hub a broken sync is worth a sign.
    monkeypatch.setattr(mgmt, "_shares_with_others", lambda _ids: True)
    assert mgmt._sync_status_payload()["phase"] == "offline"

"""Unit tests for klanker.webhook_triggers."""
from __future__ import annotations

import hashlib
import hmac
import json

import pytest

from klanker.webhook_triggers import (
    create_trigger,
    delete_trigger,
    dispatch_webhook,
    get_trigger,
    list_triggers,
    planned_rows,
    verify_webhook_request,
)


@pytest.fixture()
def store(tmp_path):
    return tmp_path / "store"


@pytest.fixture()
def made(store):
    return create_trigger(
        store,
        name="ci finished",
        workspace_id="ws-1",
        session_id="sess-1",
        prompt_template="A webhook fired. Payload: {payload}",
    )


def test_create_returns_trigger_and_secret_once(store, made):
    trigger, secret = made
    assert secret
    assert trigger.id
    assert trigger.enabled is True
    assert trigger.fire_count == 0
    assert trigger.last_fired_at is None
    # The raw secret never lands in the JSON file.
    raw = (store / "webhooks" / f"{trigger.id}.json").read_text()
    assert secret not in raw
    assert json.loads(raw)["secret_hash"] == hashlib.sha256(secret.encode()).hexdigest()


def test_create_requires_name_and_session(store):
    with pytest.raises(ValueError):
        create_trigger(store, name=" ", workspace_id="w", session_id="s", prompt_template="x")
    with pytest.raises(ValueError):
        create_trigger(store, name="n", workspace_id="w", session_id="", prompt_template="x")


def test_list_and_delete(store, made):
    trigger, _secret = made
    assert [t.id for t in list_triggers(store)] == [trigger.id]
    other, _ = create_trigger(store, name="two", workspace_id="ws-1", session_id="s2", prompt_template="x")
    assert len(list_triggers(store)) == 2
    assert delete_trigger(store, other.id) is True
    assert delete_trigger(store, other.id) is False
    assert [t.id for t in list_triggers(store)] == [trigger.id]


def test_list_empty_store(tmp_path):
    assert list_triggers(tmp_path) == []


def test_verify_bearer_token(made):
    trigger, secret = made
    assert verify_webhook_request(trigger, token=secret) is True
    assert verify_webhook_request(trigger, token="wrong") is False
    assert verify_webhook_request(trigger) is False
    assert verify_webhook_request(trigger, token=None) is False


def test_verify_hmac_signature(made):
    trigger, secret = made
    body = b'{"a": 1}'
    sig = "sha256=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
    assert verify_webhook_request(trigger, signature_header=sig, raw_body=body, raw_secret=secret) is True
    bad_body = b'{"a": 2}'
    assert verify_webhook_request(trigger, signature_header=sig, raw_body=bad_body, raw_secret=secret) is False
    # No server-side secret copy: the signature cannot be checked, fail closed.
    assert verify_webhook_request(trigger, signature_header=sig, raw_body=body) is False
    # raw_secret alone never authenticates.
    assert verify_webhook_request(trigger, raw_secret=secret) is False


def test_dispatch_valid_token(store, made):
    trigger, secret = made
    delivered = []
    result = dispatch_webhook(
        store, trigger.id, payload={"status": "green"}, token=secret,
        deliver_fn=lambda sid, msg: delivered.append((sid, msg)),
    )
    assert result["ok"] is True
    assert result["trigger_id"] == trigger.id
    assert result["session_id"] == "sess-1"
    assert result["fire_count"] == 1
    assert delivered and delivered[0][0] == "sess-1"
    assert "green" in delivered[0][1]
    reloaded = get_trigger(store, trigger.id)
    assert reloaded.fire_count == 1
    assert reloaded.last_fired_at is not None


def test_dispatch_wrong_token_refused(store, made):
    trigger, _secret = made
    with pytest.raises(PermissionError):
        dispatch_webhook(store, trigger.id, payload={}, token="nope")
    assert get_trigger(store, trigger.id).fire_count == 0


def test_dispatch_no_token_refused(store, made):
    trigger, _secret = made
    with pytest.raises(PermissionError):
        dispatch_webhook(store, trigger.id, payload={})


def test_dispatch_disabled_refused(store, made):
    trigger, secret = made
    path = store / "webhooks" / f"{trigger.id}.json"
    data = json.loads(path.read_text())
    data["enabled"] = False
    path.write_text(json.dumps(data))
    with pytest.raises(PermissionError):
        dispatch_webhook(store, trigger.id, payload={}, token=secret)


def test_fire_count_increments(store, made):
    trigger, secret = made
    for expected in (1, 2, 3):
        result = dispatch_webhook(store, trigger.id, payload={}, token=secret)
        assert result["fire_count"] == expected


def test_dispatch_hmac(store, made):
    trigger, secret = made
    body = b'{"x": 1}'
    sig = "sha256=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
    result = dispatch_webhook(
        store, trigger.id, payload={"x": 1}, signature_header=sig, raw_body=body, raw_secret=secret
    )
    assert result["ok"] is True


def test_dispatch_without_deliver_fn(store, made):
    trigger, secret = made
    result = dispatch_webhook(store, trigger.id, payload={}, token=secret)
    assert result["ok"] is True


def test_planned_rows_projection(store, made):
    trigger, secret = made
    rows = planned_rows(store)
    assert rows == [{
        "kind": "webhook",
        "id": trigger.id,
        "title": "ci finished",
        "session_id": "sess-1",
        "last_fired_at": None,
    }]
    dispatch_webhook(store, trigger.id, payload={}, token=secret)
    row = planned_rows(store)[0]
    assert row["last_fired_at"] is not None
    # Disabled triggers drop out of the projection.
    path = store / "webhooks" / f"{trigger.id}.json"
    data = json.loads(path.read_text())
    data["enabled"] = False
    path.write_text(json.dumps(data))
    assert planned_rows(store) == []
